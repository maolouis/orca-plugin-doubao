#include <windows.h>
#include <winternl.h>
#include <tlhelp32.h>
#include <stdio.h>
#include <string.h>
#include <stdlib.h>
#include <direct.h>
#include <errno.h>
#include "delete_handler.h"

/* Orca <-> Doubao ACP shim
 *  - answers Orca's "--version" probe (Kimi chats need >= 2.5.0)
 *  - relays stdin/stdout to `doubao.exe acp serve` over its own pipes
 *  - Orca sets permissions through session/set_config_option(configId="mode");
 *    Doubao only implements the standard ACP session/set_mode. For those
 *    requests the shim answers Orca itself (valid configOptions payload) and
 *    forwards the equivalent set_mode to Doubao, swallowing its reply.
 *  - logs both directions to a "logs" folder beside the shim
 *  - resolves the Doubao CLI from %LOCALAPPDATA%\doubao_cli\app\current
 *
 *  Watchdog (this revision): the CLI occasionally stops answering mid-turn and
 *  Orca would then sit on "sending" forever with no error. The shim now
 *    * warns into the chat when a prompt has produced nothing for WARN ms,
 *    * answers the pending request with a JSON-RPC error at ABORT ms, so Orca
 *      paints a real failure instead of hanging, and
 *    * when the child process dies it fails every pending request and respawns
 *      the CLI, so the next turn works without restarting Orca.
 *  Thresholds come from doubao-acp-watchdog.txt beside the shim, or from
 *  DOUBAO_ACP_WARN_MS / DOUBAO_ACP_ABORT_MS / DOUBAO_ACP_REQUEST_MS.
 */

#define LINE_CAP (512 * 1024)
#define QUEUE_CAP 512
#define PENDING_CAP 128
#define RESTART_LIMIT 3
#define FAST_DEATH_LIMIT 3

static FILE *gLogIn, *gLogOut;
static char gConfigOptions[8192] = "[]";
/* Model ids the CLI itself advertised. A bot can carry a model id from another
   agent (a Codex id picked in the model chip lands in a Kimi bot), and Doubao
   answers that with "Invalid params: Unknown model", which Orca shows as
   "Kimi didn't accept this message". Keep the CLI's list to catch it here. */
#define MODEL_ID_CAP 64
#define MODEL_ID_LEN 96
static char gModelIds[MODEL_ID_CAP][MODEL_ID_LEN];
static int gModelCount = 0;
/* Model-setting requests we forwarded to the CLI. If the CLI still answers
   "Unknown model" (an id it advertised but refuses for this account), the
   reply is turned into a success so the turn is not lost. kind: 1 =
   session/set_config_option(model), 2 = session/set_model. */
#define MODEL_REQ_CAP 16
static struct { char id[64]; int kind; } gModelReq[MODEL_REQ_CAP];
/* Orca's launch permission mode. Doubao advertises ACP modes, while Orca compares
   its own full-access/auto/ask value against the child's currentModeId. Advertise
   the Orca value so a Kimi chat is not evicted as "outgrown" on its first message. */
static char gMode[32] = "auto";
static char gSessionId[128] = "";
static char gCwd[512] = "";
/* Transparent prompt recovery: the shared CLI service occasionally disconnects
   and restarts, dropping its in-memory live sessions. The next session/prompt
   then fails -32002 (sessionNotFound) even though the local record survives.
   We stash the last prompt and, on that error, re-load the session and retry the
   prompt under internal ids, rewriting the final reply back to Orca's id. */
static char *gLastPromptLine = NULL;
static char gLastPromptId[64] = "";
static int gRecStage = 0;            /* 0 idle, 1 awaiting reload, 2 awaiting retry */
static char gRecOrcaId[64] = "";
static char gRecSid[128] = "";
static char *gRecPrompt = NULL;
#define REC_LOAD_ID  "9960001"
#define REC_RETRY_ID "9960002"
static int gSynthetic = 0;
static volatile LONG gSyntheticConfigReply = 0;
static wchar_t gLogDir[MAX_PATH] = L"";

/* Effort value written by the panel (auto = leave it alone). Re-read before
   every prompt, so a change takes effect on the next turn. */
static char gEffortFile[MAX_PATH] = "";

static CRITICAL_SECTION gOutLock;   /* serialises writes to Orca's stdout */
static CRITICAL_SECTION gStateLock; /* child handles, pending table, queue */
static HANDLE gChildIn = NULL, gChildOut = NULL, gChildProc = NULL;
static LONG gChildGen = 0;
static volatile ULONGLONG gLastChildTick = 0;
static volatile LONG gExit = 0;
static int gRestarts = 0;
static volatile LONG gFastDeaths = 0;
static volatile LONG gBridgeDown = 0;
static ULONGLONG gSpawnTick = 0;
static const char *gBridgeMsg = "豆包 CLI 无法启动，桥接已暂停自动重启。";
static char gBridgeMsgBuf[640];
static ULONGLONG gBridgeRetryTick = 0;
static volatile LONG gChildInitializing = 0;
static volatile LONG gChildReady = 0;
static volatile LONG gChildHandshaked = 0;
/* Warn only by default: a long-running tool (a build, a test run) is silent on
   stdout too, and the shim cannot tell that apart from a hang, so it must not
   kill the turn on its own. abort=0 disables the kill; set abort=NNN to re-enable. */
static DWORD gWarnMs = 180000, gAbortMs = 0, gReqMs = 30000;
/* Tool calls in flight. While > 0 the CLI is legitimately quiet, so the warn
   threshold is doubled instead of firing at the plain idle time. */
static volatile LONG gToolBusy = 0;
/* Model the CLI is started with. Doubao's own default is GLM 5.4, while the
   Kimi slot is priced and labelled as DeepSeek, so pin it; override with
   doubao-acp-model.txt next to the exe ("-" = leave Doubao's default). */
static char gModel[80] = "person-deepseek-v4-1-flash-261017";

typedef struct {
    char id[64];
    char method[80];
    ULONGLONG start;
    int warned;
    int used;
} Pending;
static Pending gPending[PENDING_CAP];

typedef struct QNode {
    char *line;
    struct QNode *next;
} QNode;
static QNode *gQHead = NULL, *gQTail = NULL;
static int gQCount = 0;
static HANDLE gQEvent = NULL;

static void join_path_w(wchar_t *out, size_t cap, const wchar_t *dir, const wchar_t *name) {
    _snwprintf(out, cap, L"%s\\%s", dir, name);
}

static void init_log_dir(void) {
    wchar_t exe[MAX_PATH];
    DWORD n = GetModuleFileNameW(NULL, exe, MAX_PATH);
    if (n > 0) {
        wchar_t *slash = wcsrchr(exe, L'\\');
        if (slash) {
            *(slash + 1) = 0;
            _snwprintf(gLogDir, MAX_PATH, L"%slogs", exe);
            if (_wmkdir(gLogDir) != 0 && errno != EEXIST) gLogDir[0] = 0;
        }
    }
    if (gLogDir[0] == 0) {
        wchar_t tmp[MAX_PATH];
        DWORD m = GetTempPathW(MAX_PATH, tmp);
        if (m > 0) {
            _snwprintf(gLogDir, MAX_PATH, L"%sdoubao-acp", tmp);
            if (_wmkdir(gLogDir) != 0 && errno != EEXIST) gLogDir[0] = 0;
        }
    }
}

static void note(const char *msg) {
    if (gLogDir[0] == 0) return;
    wchar_t path[MAX_PATH];
    join_path_w(path, MAX_PATH, gLogDir, L"shim.log");
    FILE *f = _wfopen(path, L"ab");
    if (!f) return;
    SYSTEMTIME st; GetLocalTime(&st);
    fprintf(f, "%04d-%02d-%02d %02d:%02d:%02d.%03d  %s\n",
            st.wYear, st.wMonth, st.wDay, st.wHour, st.wMinute, st.wSecond, st.wMilliseconds, msg);
    fclose(f);
}

static int has_flag(int argc, char **argv, const char *flag) {
    for (int i = 1; i < argc; i++) if (strcmp(argv[i], flag) == 0) return 1;
    return 0;
}

static const char *json_string(const char *line, const char *key, char *out, size_t cap) {
    char needle[64];
    snprintf(needle, sizeof(needle), "\"%s\"", key);
    const char *pos = strstr(line, needle);
    if (!pos) return NULL;
    pos += strlen(needle);
    while (*pos == ' ' || *pos == '\t' || *pos == '\r' || *pos == '\n') pos++;
    if (*pos != ':') return NULL;
    pos++;
    while (*pos == ' ' || *pos == '\t' || *pos == '\r' || *pos == '\n') pos++;
    if (*pos != '"') return NULL;
    pos++;
    size_t i = 0;
    while (pos[i] && pos[i] != '"' && i < cap - 1) { out[i] = pos[i]; i++; }
    out[i] = 0;
    return out;
}

/* none / minimal / low / medium / high / xhigh / max */
static int effort_rank(const char *value) {
    if (!value) return -1;
    if (strcmp(value, "none") == 0) return 0;
    if (strcmp(value, "minimal") == 0) return 1;
    if (strcmp(value, "low") == 0) return 2;
    if (strcmp(value, "medium") == 0) return 3;
    if (strcmp(value, "high") == 0) return 4;
    if (strcmp(value, "xhigh") == 0) return 5;
    if (strcmp(value, "max") == 0) return 6;
    return -1;
}

static void init_effort_file(void) {
    char exe[MAX_PATH];
    DWORD n = GetModuleFileNameA(NULL, exe, sizeof(exe));
    if (n == 0) return;
    char *slash = strrchr(exe, '\\');
    if (!slash) return;
    *(slash + 1) = 0;
    snprintf(gEffortFile, sizeof(gEffortFile), "%sdoubao-acp-effort.txt", exe);
}

static void read_effort_file(char *out, size_t cap) {
    out[0] = 0;
    if (gEffortFile[0] == 0) return;
    FILE *f = fopen(gEffortFile, "rb");
    if (!f) return;
    size_t n = fread(out, 1, cap - 1, f);
    fclose(f);
    out[n] = 0;
    size_t start = 0;
    while (out[start] == ' ' || out[start] == '\t' || out[start] == '\r' || out[start] == '\n') start++;
    size_t end = strlen(out);
    while (end > start && (out[end - 1] == ' ' || out[end - 1] == '\t' || out[end - 1] == '\r' || out[end - 1] == '\n')) end--;
    memmove(out, out + start, end - start);
    out[end - start] = 0;
    for (size_t i = 0; out[i]; i++) {
        if (out[i] >= 'A' && out[i] <= 'Z') out[i] += 32;
    }
}

/* Remember the effort Orca's native model picker sent, so the next prompt
   reuses that level instead of a stale panel value. */
static void write_effort_file(const char *value) {
    if (gEffortFile[0] == 0 || !value || !value[0]) return;
    FILE *f = fopen(gEffortFile, "wb");
    if (!f) return;
    fputs(value, f);
    fputc('\n', f);
    fclose(f);
}

/* 从当前 configOptions 的 effort 项里选一个模型支持、且尽量贴近期望的档位。 */
static int pick_effort(const char *desired, char *out, size_t cap) {
    const char *eff = strstr(gConfigOptions, "\"id\":\"effort\"");
    if (!eff) return 0;
    const char *opts = strstr(eff, "\"options\":[");
    if (!opts) return 0;
    const char *end = strchr(opts, ']');
    if (!end) return 0;
    int want = effort_rank(desired);
    if (want < 0) return 0;
    int best = -1, lowest = 99;
    char bestv[32] = "", lowv[32] = "";
    const char *p = opts;
    while (p < end) {
        const char *q = strstr(p, "\"value\":\"");
        if (!q || q >= end) break;
        q += 9; /* strlen("\"value\":\"") */
        char v[32];
        int i = 0;
        while (q + i < end && q[i] != '"' && i < 31) { v[i] = q[i]; i++; }
        v[i] = 0;
        p = q + i;
        int r = effort_rank(v);
        if (r < 0) continue;
        if (r < lowest) { lowest = r; snprintf(lowv, sizeof(lowv), "%s", v); }
        if (r <= want && r > best) { best = r; snprintf(bestv, sizeof(bestv), "%s", v); }
    }
    if (best < 0) {
        if (lowest == 99) return 0;
        snprintf(bestv, sizeof(bestv), "%s", lowv);
    }
    snprintf(out, cap, "%s", bestv);
    return 1;
}

static void enqueue_line(const char *payload);

/* 在 prompt 之前把思考强度设成面板选择的值；Auto 模型不支持的档位会退到最高可用档。 */
static void apply_effort(void) {
    char desired[32], target[32], current[32] = "";
    read_effort_file(desired, sizeof(desired));
    if (desired[0] == 0 || strcmp(desired, "auto") == 0) return;
    if (!pick_effort(desired, target, sizeof(target))) return;
    const char *eff = strstr(gConfigOptions, "\"id\":\"effort\"");
    if (eff && json_string(eff, "currentValue", current, sizeof(current)) && strcmp(current, target) == 0) return;
    if (gSessionId[0] == 0) return;

    gSynthetic++;
    char forward[512];
    snprintf(forward, sizeof(forward),
             "{\"jsonrpc\":\"2.0\",\"id\":99%05d,\"method\":\"session/set_config_option\","
             "\"params\":{\"configId\":\"effort\",\"sessionId\":\"%s\",\"value\":\"%s\"}}",
             gSynthetic, gSessionId, target);
    InterlockedExchange(&gSyntheticConfigReply, 0);
    enqueue_line(forward);
    /* 等豆包把档位真正切过去再放 prompt，否则会被判 session busy */
    for (int i = 0; i < 150; i++) {
        if (InterlockedCompareExchange(&gSyntheticConfigReply, 1, 1) == 1) break;
        Sleep(10);
    }
    char msg[64];
    snprintf(msg, sizeof(msg), "effort -> %s", target);
    note(msg);
}

/* copy a balanced [...] starting at the '[' that follows "configOptions": */
static void capture_config_options(const char *line) {
    const char *p = strstr(line, "\"configOptions\":[");
    if (!p) return;
    p += strlen("\"configOptions\":");
    int depth = 0;
    size_t i = 0;
    for (; p[i] && i < sizeof(gConfigOptions) - 1; i++) {
        gConfigOptions[i] = p[i];
        if (p[i] == '[') depth++;
        else if (p[i] == ']') { depth--; if (depth == 0) { i++; break; } }
    }
    gConfigOptions[i] = 0;
}

/* Remember the model ids the CLI advertises in session/new or session/load. */
static void capture_models(const char *line) {
    const char *p = strstr(line, "\"availableModels\":[");
    if (!p) return;
    p += strlen("\"availableModels\":");
    int depth = 0, in_str = 0, esc = 0, n = 0;
    for (const char *q = p; *q; q++) {
        char c = *q;
        if (in_str) {
            if (esc) esc = 0;
            else if (c == '\\') esc = 1;
            else if (c == '"') in_str = 0;
            continue;
        }
        if (c == '"') {
            if (strncmp(q, "\"modelId\":\"", 11) == 0) {
                const char *v = q + 11;
                size_t k = 0;
                while (v[k] && v[k] != '"' && k < MODEL_ID_LEN - 1) k++;
                if (k && n < MODEL_ID_CAP) {
                    memcpy(gModelIds[n], v, k);
                    gModelIds[n][k] = 0;
                    n++;
                }
                q = v + k;
                continue;
            }
            in_str = 1;
            continue;
        }
        if (c == '[') depth++;
        else if (c == ']') { if (--depth == 0) break; }
    }
    if (n) gModelCount = n;
}

static int model_known(const char *id) {
    for (int i = 0; i < gModelCount; i++)
        if (strcmp(gModelIds[i], id) == 0) return 1;
    return 0;
}

static void model_req_add(const char *id, int kind) {
    if (!id || !id[0]) return;
    EnterCriticalSection(&gStateLock);
    for (int i = 0; i < MODEL_REQ_CAP; i++) {
        if (!gModelReq[i].id[0]) {
            snprintf(gModelReq[i].id, sizeof(gModelReq[i].id), "%s", id);
            gModelReq[i].kind = kind;
            break;
        }
    }
    LeaveCriticalSection(&gStateLock);
}

static int model_req_take(const char *id) {
    int kind = 0;
    if (!id || !id[0]) return 0;
    EnterCriticalSection(&gStateLock);
    for (int i = 0; i < MODEL_REQ_CAP; i++) {
        if (gModelReq[i].id[0] && strcmp(gModelReq[i].id, id) == 0) {
            kind = gModelReq[i].kind;
            gModelReq[i].id[0] = 0;
            break;
        }
    }
    LeaveCriticalSection(&gStateLock);
    return kind;
}

/* ---------- writes to Orca ---------- */

static void json_escape(const char *in, char *out, size_t cap) {
    size_t o = 0;
    for (size_t i = 0; in[i] && o + 8 < cap; i++) {
        unsigned char c = (unsigned char)in[i];
        if (c == '"' || c == '\\') { out[o++] = '\\'; out[o++] = (char)c; }
        else if (c == '\n') { out[o++] = '\\'; out[o++] = 'n'; }
        else if (c == '\r') { out[o++] = '\\'; out[o++] = 'r'; }
        else if (c < 0x20) { o += (size_t)snprintf(out + o, cap - o, "\\u%04x", c); }
        else out[o++] = (char)c;
    }
    out[o] = 0;
}

static void out_line(const char *line) {
    EnterCriticalSection(&gOutLock);
    DWORD w = 0;
    BOOL ok = WriteFile(GetStdHandle(STD_OUTPUT_HANDLE), line, (DWORD)strlen(line), &w, NULL);
    if (ok) ok = WriteFile(GetStdHandle(STD_OUTPUT_HANDLE), "\n", 1, &w, NULL);
    LeaveCriticalSection(&gOutLock);
    if (!ok) {
        /* Orca closed the pipe: nothing left to serve. */
        if (InterlockedExchange(&gExit, 1) == 0) note("WATCHDOG orca pipe closed, exiting");
    }
}

static void send_error(const char *id, const char *message) {
    char esc[1024], line[1600];
    json_escape(message, esc, sizeof(esc));
    /* -32603 (internal error), never -32000: ACP reserves -32000 for
       "authentication required", and Orca turns that into "Kimi isn't signed
       in" with Sign in buttons even when the real cause is a timeout. */
    snprintf(line, sizeof(line),
             "{\"jsonrpc\":\"2.0\",\"id\":%s,\"error\":{\"code\":-32603,\"message\":\"%s\"}}",
             id, esc);
    out_line(line);
    if (gLogOut) { fprintf(gLogOut, "[shim->orca] %s\n", line); fflush(gLogOut); }
}

static void send_notice(const char *text) {
    if (gSessionId[0] == 0) return;
    char esc[1024], line[1600];
    json_escape(text, esc, sizeof(esc));
    snprintf(line, sizeof(line),
             "{\"jsonrpc\":\"2.0\",\"method\":\"session/update\",\"params\":{\"sessionId\":\"%s\","
             "\"update\":{\"sessionUpdate\":\"agent_message_chunk\",\"content\":{\"type\":\"text\",\"text\":\"%s\"}}}}",
             gSessionId, esc);
    out_line(line);
}

/* ---------- pending requests ---------- */

static void pending_add(const char *id, const char *method) {
    EnterCriticalSection(&gStateLock);
    int slot = -1;
    for (int i = 0; i < PENDING_CAP; i++) {
        if (!gPending[i].used) { slot = i; break; }
    }
    if (slot < 0) slot = 0; /* full: recycle oldest slot */
    gPending[slot].used = 1;
    gPending[slot].warned = 0;
    gPending[slot].start = GetTickCount64();
    snprintf(gPending[slot].id, sizeof(gPending[slot].id), "%s", id);
    snprintf(gPending[slot].method, sizeof(gPending[slot].method), "%s", method ? method : "");
    LeaveCriticalSection(&gStateLock);
}

static void pending_done(const char *id) {
    if (!id || !id[0]) return;
    EnterCriticalSection(&gStateLock);
    for (int i = 0; i < PENDING_CAP; i++) {
        if (gPending[i].used && strcmp(gPending[i].id, id) == 0) { gPending[i].used = 0; break; }
    }
    LeaveCriticalSection(&gStateLock);
}

/* Last meaningful line the CLI wrote to its own stderr, so the error we hand
   back to Orca can say *why* it died (auth_unavailable, etc.) instead of only that it did. */
static void cli_err_tail(char *out, size_t cap) {
    out[0] = 0;
    if (gLogDir[0] == 0) return;
    wchar_t path[MAX_PATH];
    join_path_w(path, MAX_PATH, gLogDir, L"doubao-acp.err.log");
    FILE *f = _wfopen(path, L"rb");
    if (!f) return;
    if (_fseeki64(f, 0, SEEK_END) != 0) { fclose(f); return; }
    long long size = _ftelli64(f);
    long long from = size > 1200 ? size - 1200 : 0;
    _fseeki64(f, from, SEEK_SET);
    char buf[1300];
    size_t got = fread(buf, 1, sizeof(buf) - 1, f);
    fclose(f);
    buf[got] = 0;
    /* take the last non-empty line and flatten it */
    char *best = NULL;
    for (char *s = buf; s && *s; ) {
        char *nl = strchr(s, '\n');
        if (nl) *nl = 0;
        char *p = s;
        while (*p == ' ' || *p == '\t' || *p == '\r') p++;
        if (*p) best = p;
        if (!nl) break;
        s = nl + 1;
    }
    if (!best) return;
    size_t i = 0;
    for (char *p = best; *p && i < cap - 1 && i < 180; p++) {
        unsigned char ch = (unsigned char)*p;
        if (ch == '\r' || ch == '\n') continue;
        /* keep it valid UTF-8-ish: drop stray control bytes */
        if (ch < 0x20) { out[i++] = ' '; continue; }
        out[i++] = (char)ch;
    }
    out[i] = 0;
}

static void fail_all_pending(const char *message) {
    InterlockedExchange(&gToolBusy, 0);
    char ids[PENDING_CAP][64];
    int n = 0;
    EnterCriticalSection(&gStateLock);
    for (int i = 0; i < PENDING_CAP; i++) {
        if (gPending[i].used) {
            snprintf(ids[n], sizeof(ids[n]), "%s", gPending[i].id);
            n++;
            gPending[i].used = 0;
        }
    }
    LeaveCriticalSection(&gStateLock);
    for (int i = 0; i < n; i++) send_error(ids[i], message);
    if (n > 0) {
        char msg[128];
        snprintf(msg, sizeof(msg), "WATCHDOG failed %d pending request(s)", n);
        note(msg);
    }
}

/* Pull the "id" of an outgoing request. Handles numbers and strings. */
static int request_id(const char *line, char *out, size_t cap) {
    const char *p = strstr(line, "\"id\":");
    if (!p) return 0;
    p += 5;
    while (*p == ' ') p++;
    int quoted = (*p == '"');
    if (quoted) p++;
    size_t i = 0;
    while (p[i] && ((quoted && p[i] != '"') || (!quoted && p[i] != ',' && p[i] != '}')) && i < cap - 1) {
        out[i] = p[i];
        i++;
    }
    out[i] = 0;
    return i > 0;
}

/* ---------- writes to the child ---------- */

static void queue_push(const char *payload) {
    char *copy = (char *)malloc(strlen(payload) + 2);
    if (!copy) return;
    sprintf(copy, "%s\n", payload);
    QNode *node = (QNode *)calloc(1, sizeof(QNode));
    if (!node) { free(copy); return; }
    node->line = copy;
    EnterCriticalSection(&gStateLock);
    if (gQCount >= QUEUE_CAP) {
        /* Nothing is draining: the CLI is wedged. Drop the oldest and say so. */
        QNode *old = gQHead;
        if (old) {
            gQHead = old->next;
            if (!gQHead) gQTail = NULL;
            free(old->line);
            free(old);
            gQCount--;
        }
        note("WATCHDOG queue overflow, dropped oldest request");
    }
    if (gQTail) gQTail->next = node; else gQHead = node;
    gQTail = node;
    gQCount++;
    LeaveCriticalSection(&gStateLock);
    if (gQEvent) SetEvent(gQEvent);
}

static void enqueue_line(const char *payload) {
    if (InterlockedCompareExchange(&gBridgeDown, 1, 1) == 1) {
        char id[64];
        if (request_id(payload, id, sizeof(id))) {
            /* The child cannot be brought up (it exits right after start), so answer
               instead of queueing into a void: an explicit error beats a silent hang. */
            pending_done(id);
            send_error(id, gBridgeMsg);
            return;
        }
    }
    queue_push(payload);
}

/* returns 1 when the incoming line was fully handled here */
static int handle_orca_line(char *line) {
    if (gModelCount > 0 && strstr(line, "session/set_config_option") &&
        strstr(line, "\"configId\":\"model\"")) {
        char id[64] = "", value[128] = "";
        request_id(line, id, sizeof(id));
        json_string(line, "value", value, sizeof(value));
        if (value[0] && !model_known(value)) {
            char reply[9000], log[220];
            snprintf(reply, sizeof(reply),
                     "{\"jsonrpc\":\"2.0\",\"id\":%s,\"result\":{\"configOptions\":%s}}",
                     id[0] ? id : "1", gConfigOptions);
            out_line(reply);
            if (gLogOut) { fprintf(gLogOut, "[shim->orca] %s\n", reply); fflush(gLogOut); }
            if (id[0]) pending_done(id);
            snprintf(log, sizeof(log), "model '%.80s' is not a Doubao model, kept the current one", value);
            note(log);
            return 1;
        }
        model_req_add(id, 1);
        return 0;
    }
    if (gModelCount > 0 && strstr(line, "\"method\":\"session/set_model\"")) {
        char id[64] = "", mid[128] = "";
        request_id(line, id, sizeof(id));
        json_string(line, "modelId", mid, sizeof(mid));
        if (mid[0] && !model_known(mid)) {
            char reply[128], log[220];
            snprintf(reply, sizeof(reply), "{\"jsonrpc\":\"2.0\",\"id\":%s,\"result\":{}}",
                     id[0] ? id : "1");
            out_line(reply);
            if (gLogOut) { fprintf(gLogOut, "[shim->orca] %s\n", reply); fflush(gLogOut); }
            if (id[0]) pending_done(id);
            snprintf(log, sizeof(log), "model '%.80s' is not a Doubao model, kept the current one", mid);
            note(log);
            return 1;
        }
        model_req_add(id, 2);
        return 0;
    }
    if (strstr(line, "\"method\":\"session/delete\"")) {
        /* Forward to the CLI. A patched CLI implements session/delete for real
           (drops the cloud conversation + local acp:* keys). An unpatched CLI
           answers -32601; handle_child_line then falls back to {} so Orca's
           model-catalog probe still works. Either way we advertise delete in
           initialize. */
        char id[64] = "", sid[128] = "";
        request_id(line, id, sizeof(id));
        json_string(line, "sessionId", sid, sizeof(sid));
        if (sid[0] && strcmp(sid, gSessionId) == 0) gSessionId[0] = 0;
        if (id[0]) model_req_add(id, 3);
        note("session/delete forwarded to CLI");
        return 0;
    }
    if (strstr(line, "session/set_config_option")) {
        char config[64] = "", value[32] = "";
        json_string(line, "configId", config, sizeof(config));
        json_string(line, "value", value, sizeof(value));
        if (strcmp(config, "effort") == 0 && effort_rank(value) >= 0) {
            write_effort_file(value);
            char msg[64];
            snprintf(msg, sizeof(msg), "native effort -> %s", value);
            note(msg);
            return 0;
        }
    }

    if (strstr(line, "session/set_config_option") && strstr(line, "\"configId\":\"mode\"")) {
        char sid[128] = "", id[64] = "", value[64] = "";
        json_string(line, "sessionId", sid, sizeof(sid));
        /* Orca numbers its requests ("id":3); json_string only reads quoted
           strings, so this reply used to leave the request pending and the
           watchdog kept timing it after the turn ended. */
        request_id(line, id, sizeof(id));
        json_string(line, "value", value, sizeof(value));

        const char *mode = "default";
        if (strcmp(value, "full-access") == 0) {
            mode = "bypass_permissions";
            snprintf(gMode, sizeof(gMode), "auto");
        } else if (strcmp(value, "plan") == 0) {
            mode = "plan";
            snprintf(gMode, sizeof(gMode), "plan");
        } else if (strcmp(value, "default") == 0 || strcmp(value, "ask") == 0) {
            mode = "default";
            snprintf(gMode, sizeof(gMode), "default");
        } else {
            /* Orca's Kimi adapter maps full-access to the ACP value "auto". Doubao
               has no "auto": it must run as bypass_permissions, otherwise the CLI
               asks session/request_permission for every single command. */
            mode = "bypass_permissions";
            snprintf(gMode, sizeof(gMode), "auto");
        }
        /* Orca normally launches Kimi chats in full-access and its Kimi adapter
           maps that to the ACP mode "auto"; keep that value consistent. */

        gSynthetic++;
        char forward[512];
        snprintf(forward, sizeof(forward),
                 "{\"jsonrpc\":\"2.0\",\"id\":99%05d,\"method\":\"session/set_mode\","
                 "\"params\":{\"sessionId\":\"%s\",\"modeId\":\"%s\"}}",
                 gSynthetic, sid, mode);
        InterlockedExchange(&gSyntheticConfigReply, 0);
        enqueue_line(forward);
        /* Answer Orca only after Doubao really switched the mode; replying first
           makes the very next prompt land as "session busy". */
        for (int i = 0; i < 200; i++) {
            if (InterlockedCompareExchange(&gSyntheticConfigReply, 1, 1) == 1) break;
            Sleep(10);
        }

        char replyConfig[9000];
        char modeEntry[512];
        snprintf(modeEntry, sizeof(modeEntry),
                 "{\"type\":\"select\",\"id\":\"mode\",\"name\":\"Mode\",\"description\":\"Permission mode\","
                 "\"category\":\"mode\",\"currentValue\":\"%s\","
                 "\"options\":[{\"value\":\"%s\",\"name\":\"%s\",\"description\":\"\"}]}",
                 gMode, gMode, gMode);
        if (!(gConfigOptions[0] == '[') || strcmp(gConfigOptions, "[]") == 0) {
            snprintf(replyConfig, sizeof(replyConfig), "[%s]", modeEntry);
        } else {
            char body[8192];
            size_t len = strlen(gConfigOptions);
            snprintf(body, sizeof(body), "%s", gConfigOptions);
            if (len > 0 && body[len - 1] == ']') body[len - 1] = 0;
            snprintf(replyConfig, sizeof(replyConfig), "%s,%s]", body, modeEntry);
        }

        char reply[9000];
        snprintf(reply, sizeof(reply),
                 "{\"jsonrpc\":\"2.0\",\"id\":%s,\"result\":{\"configOptions\":%s}}",
                 id[0] ? id : "3", replyConfig);
        out_line(reply);
        if (gLogIn) fprintf(gLogIn, "[shim] %s\n", forward);
        if (gLogOut) { fprintf(gLogOut, "[shim->orca] %s\n", reply); fflush(gLogOut); }
        /* Answered by the shim, not the CLI: drop the watchdog entry. */
        if (id[0]) pending_done(id);
        return 1;
    }

    if (strstr(line, "\"method\":\"session/new\"") || strstr(line, "\"method\":\"session/load\"")) {
        char cwd[512] = "";
        json_string(line, "cwd", cwd, sizeof(cwd));
        if (cwd[0]) snprintf(gCwd, sizeof(gCwd), "%s", cwd);
    }
    if (strstr(line, "\"method\":\"session/prompt\"") && strstr(line, "\"sessionId\":\"")) {
        char sid[128] = "";
        json_string(line, "sessionId", sid, sizeof(sid));
        if (sid[0]) snprintf(gSessionId, sizeof(gSessionId), "%s", sid);
        /* Stash for transparent recovery if the live session was dropped. */
        char pid[64] = "";
        request_id(line, pid, sizeof(pid));
        if (pid[0]) {
            snprintf(gLastPromptId, sizeof(gLastPromptId), "%s", pid);
            char *copy = (char *)malloc(strlen(line) + 1);
            if (copy) { strcpy(copy, line); free(gLastPromptLine); gLastPromptLine = copy; }
        }
        apply_effort();
    }
    return 0;
}

/* ---------- child process ---------- */

/* Caller-identity isolation (mirrors Orca's agent-session-caller-env.js).
   Orca injects one chat's identity into every shim it launches. The first
   doubao.exe acp child starts the shared `doubao.exe --type=service`, which
   outlives every session; if the child inherits these variables the shared
   service pins the FIRST launcher's identity forever, and later sessions'
   command executions run as that chat/bot (wrong ORCA_AGENT_SESSION_ID,
   terminal handle and tool tokens). Doubao's CLI has no per-command identity
   re-injection, so the plugin-side fix is to strip the single-session names
   before spawning: the shared service then carries no chat's identity at all.
   Host-routing variables (ORCA_USER_DATA_PATH, ORCA_CLI_COMMAND, ...) are
   host-level, not per-chat, and stay. */
static const wchar_t *kStripEnv[] = {
    L"ORCA_AGENT_SESSION_ID",
    L"ORCA_TERMINAL_HANDLE",
    L"ORCA_BOT_TOOLS_TOKEN",
    L"ORCA_MCP_TOKEN",
    L"ORCA_AGENT_SESSION_SPAWN_TOKEN",
    L"ORCA_AGENT_SESSION_TOOL_TOKEN",
};

/* Copy of this process's environment with the names above removed.
   Returns a double-null-terminated wide block; free() after CreateProcess.
   NULL on failure (caller falls back to plain inheritance). */
static wchar_t *build_child_env(void) {
    wchar_t *env = GetEnvironmentStringsW();
    if (!env) return NULL;
    size_t cap = 0;
    for (wchar_t *p = env; *p; p += wcslen(p) + 1) cap += wcslen(p) + 1;
    wchar_t *out = (wchar_t *)malloc((cap + 2) * sizeof(wchar_t));
    if (!out) { FreeEnvironmentStringsW(env); return NULL; }
    size_t used = 0;
    int stripped = 0;
    for (wchar_t *p = env; *p; p += wcslen(p) + 1) {
        int drop = 0;
        for (size_t k = 0; k < sizeof(kStripEnv) / sizeof(kStripEnv[0]); k++) {
            size_t n = wcslen(kStripEnv[k]);
            if (_wcsnicmp(p, kStripEnv[k], n) == 0 && p[n] == L'=') { drop = 1; break; }
        }
        if (drop) { stripped++; continue; }
        size_t len = wcslen(p) + 1;
        memcpy(out + used, p, len * sizeof(wchar_t));
        used += len;
    }
    out[used] = 0;
    FreeEnvironmentStringsW(env);
    if (stripped) {
        char msg[96];
        snprintf(msg, sizeof(msg), "WATCHDOG stripped %d caller-identity env vars", stripped);
        note(msg);
    }
    return out;
}

/* ---------- shared service identity hygiene ---------- */
/* Tool execution runs inside the shared `doubao.exe --type=service`, a per-user
   singleton spawned on demand by the first acp serve child that needs it. It
   outlives every session and inherits its spawner's environment, so if the first
   launcher carried Orca's per-session identity, EVERY later session's commands
   run as that chat/bot. Stripping the child env (above) keeps future spawns clean;
   this replaces a service that was already started polluted, so it respawns from
   a clean child. Coordinated across shim processes with a named mutex. */

static HANDLE proc_open_params(DWORD pid, void **paramsOut) {
    *paramsOut = NULL;
    HANDLE h = OpenProcess(PROCESS_QUERY_INFORMATION | PROCESS_VM_READ, FALSE, pid);
    if (!h) return NULL;
    PROCESS_BASIC_INFORMATION pbi;
    ULONG ret = 0;
    if (NtQueryInformationProcess(h, ProcessBasicInformation, &pbi, sizeof(pbi), &ret) == 0) {
        PEB peb;
        SIZE_T got = 0;
        if (ReadProcessMemory(h, pbi.PebBaseAddress, &peb, sizeof(peb), &got))
            *paramsOut = peb.ProcessParameters;
    }
    return h;
}

/* x64 RTL_USER_PROCESS_PARAMETERS: CommandLine UNICODE_STRING at 0x70,
   Environment pointer at 0x80. */
static DWORD find_service_pid(void) {
    HANDLE snap = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
    if (snap == INVALID_HANDLE_VALUE) return 0;
    PROCESSENTRY32W pe;
    pe.dwSize = sizeof(pe);
    DWORD found = 0;
    if (Process32FirstW(snap, &pe)) {
        do {
            if (_wcsicmp(pe.szExeFile, L"doubao.exe") != 0) continue;
            void *params = NULL;
            HANDLE h = proc_open_params(pe.th32ProcessID, &params);
            if (!h) continue;
            wchar_t cmd[600] = L"";
            if (params) {
                struct { USHORT Len; USHORT Max; PVOID Buf; } us;
                SIZE_T got = 0;
                ZeroMemory(&us, sizeof(us));
                if (ReadProcessMemory(h, (BYTE *)params + 0x70, &us, sizeof(us), &got)
                    && us.Buf && us.Len >= 2 && us.Len < sizeof(cmd) - 2) {
                    if (ReadProcessMemory(h, us.Buf, cmd, us.Len, &got))
                        cmd[got / sizeof(wchar_t)] = 0;
                }
            }
            CloseHandle(h);
            if (wcsstr(cmd, L"--type=service")) { found = pe.th32ProcessID; break; }
        } while (Process32NextW(snap, &pe));
    }
    CloseHandle(snap);
    return found;
}

static int service_polluted(DWORD pid) {
    void *params = NULL;
    HANDLE h = proc_open_params(pid, &params);
    if (!h) return 0;
    int polluted = 0;
    void *envPtr = NULL;
    SIZE_T got = 0;
    if (params && ReadProcessMemory(h, (BYTE *)params + 0x80, &envPtr, sizeof(envPtr), &got) && envPtr) {
        static wchar_t buf[256 * 1024];
        SIZE_T total = 0;
        int done = 0;
        for (SIZE_T off = 0; off < sizeof(buf) - 4096 && !done; off += 4096) {
            if (!ReadProcessMemory(h, (BYTE *)envPtr + off, (BYTE *)buf + off, 4096, &got)) break;
            total += got;
            for (SIZE_T i = (off > 0 ? off / sizeof(wchar_t) - 1 : 0); i + 1 < total / sizeof(wchar_t); i++)
                if (buf[i] == 0 && buf[i + 1] == 0) { done = 1; break; }
            if (got < 4096) break;
        }
        if (total >= 2) {
            buf[total / sizeof(wchar_t)] = 0;
            buf[total / sizeof(wchar_t) + 1] = 0;
            for (wchar_t *p = buf; *p; p += wcslen(p) + 1) {
                for (size_t k = 0; k < sizeof(kStripEnv) / sizeof(kStripEnv[0]); k++) {
                    size_t n = wcslen(kStripEnv[k]);
                    if (_wcsnicmp(p, kStripEnv[k], n) == 0 && p[n] == L'=') { polluted = 1; break; }
                }
                if (polluted) break;
            }
        }
    }
    CloseHandle(h);
    return polluted;
}

/* Idempotently patch the vendor CLI's entry-cli-router so session/delete is
   real (cloud delete + local tombstones). Returns 1 only when this call changed
   the file, meaning a running service must reload it. Survives CLI self-update:
   each shim start re-checks and re-applies. Single source: tools/delete-handler.txt. */
static int patch_cli_js(void) {
    if (getenv("DOUBAO_ACP_SVC_DRYRUN")) return 0;
    wchar_t localAppData[MAX_PATH];
    if (GetEnvironmentVariableW(L"LOCALAPPDATA", localAppData, MAX_PATH) == 0) return 0;
    wchar_t path[MAX_PATH * 2];
    _snwprintf(path, MAX_PATH * 2,
        L"%s\\doubao_cli\\app\\current\\resources\\js_app\\entry-cli-router\\main.js", localAppData);
    FILE *f = _wfopen(path, L"rb");
    if (!f) return 0;
    fseek(f, 0, SEEK_END); long n = ftell(f); fseek(f, 0, SEEK_SET);
    if (n <= 0 || n > 8 * 1024 * 1024) { fclose(f); return 0; }
    char *buf = (char *)malloc((size_t)n + 1);
    if (!buf) { fclose(f); return 0; }
    size_t rd = fread(buf, 1, (size_t)n, f); fclose(f);
    buf[rd] = 0;
    if (strstr(buf, ".onRequest(\"session/delete\"")) { free(buf); return 0; }
    const char *anchor = ".onRequest(\"session/prompt\"";
    char *at = strstr(buf, anchor);
    if (!at) { free(buf); note("JS patch: anchor not found, skipped"); return 0; }
    size_t hlen = strlen(kDeleteHandler);
    size_t pre = (size_t)(at - buf);
    size_t newlen = rd + hlen;
    char *out = (char *)malloc(newlen + 1);
    if (!out) { free(buf); return 0; }
    memcpy(out, buf, pre);
    memcpy(out + pre, kDeleteHandler, hlen);
    memcpy(out + pre + hlen, at, rd - pre);
    out[newlen] = 0;
    free(buf);
    const char *capFrom = "sessionCapabilities:{list:{}}";
    const char *capTo = "sessionCapabilities:{list:{},delete:{}}";
    char *cp = strstr(out, capFrom);
    if (cp) {
        size_t flen = strlen(capFrom), tlen = strlen(capTo), cpre = (size_t)(cp - out);
        size_t nlen = newlen - flen + tlen;
        char *o2 = (char *)malloc(nlen + 1);
        if (o2) {
            memcpy(o2, out, cpre);
            memcpy(o2 + cpre, capTo, tlen);
            memcpy(o2 + cpre + tlen, cp + flen, newlen - cpre - flen);
            o2[nlen] = 0;
            free(out); out = o2; newlen = nlen;
        }
    }
    wchar_t tmp[MAX_PATH * 2];
    _snwprintf(tmp, MAX_PATH * 2, L"%s.patch-tmp", path);
    FILE *w = _wfopen(tmp, L"wb");
    int ok = 0;
    if (w) { if (fwrite(out, 1, newlen, w) == newlen) ok = 1; fclose(w); }
    free(out);
    if (ok && MoveFileExW(tmp, path, MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH)) {
        note("JS patch: session/delete installed into CLI");
        return 1;
    }
    DeleteFileW(tmp);
    note("JS patch: write failed");
    return 0;
}

static void ensure_clean_service(void) {
    HANDLE mtx = CreateMutexW(NULL, FALSE, L"Local\\doubao-acp-svc-clean");
    if (!mtx) return;
    DWORD w = WaitForSingleObject(mtx, 15000);
    if (w != WAIT_OBJECT_0 && w != WAIT_ABANDONED) { CloseHandle(mtx); return; }

    int jsChanged = patch_cli_js();
    DWORD pid = find_service_pid();
    if (pid) {
        int pol = service_polluted(pid);
        char msg[112];
        snprintf(msg, sizeof(msg), "SERVICE check pid=%lu polluted=%d jsChanged=%d", (unsigned long)pid, pol, jsChanged);
        note(msg);
        if ((pol || jsChanged) && getenv("DOUBAO_ACP_SVC_DRYRUN") == NULL) {
            HANDLE h = OpenProcess(PROCESS_TERMINATE | SYNCHRONIZE, FALSE, pid);
            if (h) {
                TerminateProcess(h, 0);
                WaitForSingleObject(h, 5000);
                CloseHandle(h);
                snprintf(msg, sizeof(msg), "SERVICE replaced shared service pid=%lu (polluted=%d jsChanged=%d)", (unsigned long)pid, pol, jsChanged);
                note(msg);
            }
        }
    }
    ReleaseMutex(mtx);
    CloseHandle(mtx);
}

static int spawn_child(int handshake) {
    SECURITY_ATTRIBUTES sa;
    ZeroMemory(&sa, sizeof(sa));
    sa.nLength = sizeof(sa);
    sa.bInheritHandle = TRUE;

    HANDLE in_r = NULL, in_w = NULL, out_r = NULL, out_w = NULL;
    if (!CreatePipe(&in_r, &in_w, &sa, 0)) { note("WATCHDOG pipe in failed"); return 0; }
    if (!CreatePipe(&out_r, &out_w, &sa, 0)) { note("WATCHDOG pipe out failed"); return 0; }
    SetHandleInformation(in_w, HANDLE_FLAG_INHERIT, 0);
    SetHandleInformation(out_r, HANDLE_FLAG_INHERIT, 0);

    HANDLE errlog = INVALID_HANDLE_VALUE;
    if (gLogDir[0] != 0) {
        wchar_t errPath[MAX_PATH];
        join_path_w(errPath, MAX_PATH, gLogDir, L"doubao-acp.err.log");
        errlog = CreateFileW(errPath, FILE_APPEND_DATA, FILE_SHARE_READ | FILE_SHARE_WRITE,
                             &sa, OPEN_ALWAYS, FILE_ATTRIBUTE_NORMAL, NULL);
    }

    wchar_t localAppData[MAX_PATH];
    if (GetEnvironmentVariableW(L"LOCALAPPDATA", localAppData, MAX_PATH) == 0) {
        note("WATCHDOG LOCALAPPDATA is not set");
        return 0;
    }
    /* Test hook: point at a patched CLI copy without touching the install. */
    wchar_t exePath[MAX_PATH];
    if (GetEnvironmentVariableW(L"DOUBAO_ACP_CLI_EXE", exePath, MAX_PATH) == 0)
        _snwprintf(exePath, MAX_PATH, L"%s\\doubao_cli\\app\\current\\doubao.exe", localAppData);
    wchar_t cmd[MAX_PATH * 2];
    if (gModel[0] && strcmp(gModel, "-") != 0) {
        wchar_t model[80];
        MultiByteToWideChar(CP_UTF8, 0, gModel, -1, model, 80);
        _snwprintf(cmd, MAX_PATH * 2, L"\"%s\" acp serve --model \"%s\"", exePath, model);
    } else {
        _snwprintf(cmd, MAX_PATH * 2, L"\"%s\" acp serve", exePath);
    }

    STARTUPINFOW si;
    PROCESS_INFORMATION pi;
    ZeroMemory(&si, sizeof(si));
    si.dwFlags = STARTF_USESTDHANDLES;
    si.hStdInput = in_r;
    si.hStdOutput = out_w;
    si.hStdError = (errlog != INVALID_HANDLE_VALUE) ? errlog : GetStdHandle(STD_ERROR_HANDLE);
    ZeroMemory(&pi, sizeof(pi));

    wchar_t *childEnv = build_child_env();
    if (!CreateProcessW(NULL, cmd, NULL, NULL, TRUE, CREATE_UNICODE_ENVIRONMENT,
                        childEnv, NULL, &si, &pi)) {
        note("WATCHDOG CreateProcess failed");
        if (childEnv) free(childEnv);
        return 0;
    }
    if (childEnv) free(childEnv);
    CloseHandle(in_r);
    CloseHandle(out_w);
    if (errlog != INVALID_HANDLE_VALUE) CloseHandle(errlog);
    CloseHandle(pi.hThread);

    EnterCriticalSection(&gStateLock);
    /* Old handles stay open on purpose: a restarted child keeps its predecessor's
       handles valid, so a racing write fails cleanly instead of hitting a reused handle. */
    gChildIn = in_w;
    gChildOut = out_r;
    gChildProc = pi.hProcess;
    gChildReady = 0;
    InterlockedExchange(&gChildHandshaked, handshake ? 0 : 1);
    InterlockedIncrement(&gChildGen);
    LeaveCriticalSection(&gStateLock);

    if (handshake) {
        /* A restarted child has no session and no handshake. Initialize it here,
           before anything else can be written, so Orca's next session/new works.
           The reply is swallowed (id 9980001). */
        gSessionId[0] = 0;
        InterlockedExchange(&gChildInitializing, 1);
        static const char *init =
            "{\"jsonrpc\":\"2.0\",\"id\":9980001,\"method\":\"initialize\",\"params\":"
            "{\"protocolVersion\":1,\"clientCapabilities\":{\"fs\":{\"readTextFile\":false,"
            "\"writeTextFile\":false},\"terminal\":false},\"clientInfo\":{\"name\":\"doubao-acp-shim\","
            "\"version\":\"1\"}}}\n";
        DWORD w = 0;
        if (!WriteFile(in_w, init, (DWORD)strlen(init), &w, NULL)) note("WATCHDOG initialize write failed");
    }
    InterlockedExchange(&gChildReady, 1);
    /* gChildHandshaked stays 0 for a restarted child until its initialize reply
       lands; the writer waits on that, not on the handle being published. */

    gLastChildTick = GetTickCount64();
    gSpawnTick = gLastChildTick;
    /* Requests that were in flight in the old child will never be answered;
       keep their ids from colliding with this child's replies. */
    EnterCriticalSection(&gStateLock);
    memset(gModelReq, 0, sizeof(gModelReq));
    LeaveCriticalSection(&gStateLock);
    InterlockedExchange(&gBridgeDown, 0);
    char msg[96];
    snprintf(msg, sizeof(msg), "WATCHDOG child started pid=%lu", (unsigned long)pi.dwProcessId);
    note(msg);
    return 1;
}

static int restart_child(void) {
    LONG n = InterlockedIncrement(&gFastDeaths);
    DWORD backoff = 1000;
    for (int i = 1; i < n && backoff < 16000; i++) backoff *= 2;
    if (backoff > 16000) backoff = 16000;
    char m[96];
    snprintf(m, sizeof(m), "WATCHDOG restart backoff %lums (fast exits=%ld)", (unsigned long)backoff, (long)n);
    note(m);
    for (int attempt = 1; attempt <= RESTART_LIMIT; attempt++) {
        Sleep(backoff);
        if (InterlockedCompareExchange(&gExit, 1, 1) == 1) return 0;
        if (spawn_child(1)) {
            gRestarts++;
            note("WATCHDOG child restarted");
            return 1;
        }
        note("WATCHDOG child restart attempt failed");
    }
    note("WATCHDOG child restart gave up");
    return 0;
}

/* ---------- threads ---------- */

static DWORD WINAPI writer_thread(LPVOID arg) {
    (void)arg;
    QNode *held = NULL;
    ULONGLONG heldSince = 0;
    for (;;) {
        if (InterlockedCompareExchange(&gExit, 1, 1) == 1) break;
        if (!held) {
            WaitForSingleObject(gQEvent, 300);
            EnterCriticalSection(&gStateLock);
            if (gQHead) {
                held = gQHead;
                gQHead = held->next;
                if (!gQHead) gQTail = NULL;
                gQCount--;
            }
            LeaveCriticalSection(&gStateLock);
            if (!held) continue;
            heldSince = GetTickCount64();
        }

        HANDLE h, proc;
        EnterCriticalSection(&gStateLock); h = gChildIn; proc = gChildProc; LeaveCriticalSection(&gStateLock);
        int alive = proc && WaitForSingleObject(proc, 0) != WAIT_OBJECT_0;
        if (!h || !alive || InterlockedCompareExchange(&gChildReady, 1, 1) != 1 ||
            InterlockedCompareExchange(&gChildHandshaked, 1, 1) != 1) {
            /* The child is down or still handshaking after a restart. Hold this
               request (do not rotate the queue: that would reorder requests)
               and retry once the fresh child is ready for traffic. */
            if (heldSince && GetTickCount64() - heldSince > 15000) {
                char rid[64], msg[160];
                if (request_id(held->line, rid, sizeof(rid))) {
                    snprintf(msg, sizeof(msg),
                             "豆包 CLI 重启后 15 秒内没有完成握手，本回合已中止；请重新打开该对话。");
                    note("WATCHDOG give up waiting for restarted child handshake");
                    send_error(rid, msg);
                }
                free(held->line);
                free(held);
                held = NULL;
                heldSince = 0;
                continue;
            }
            Sleep(100);
            continue;
        }

        DWORD w = 0;
        BOOL ok = WriteFile(h, held->line, (DWORD)strlen(held->line), &w, NULL);
        if (!ok) {
            DWORD err = GetLastError();
            if (proc && WaitForSingleObject(proc, 0) == WAIT_OBJECT_0) {
                /* Died mid-write: hold it and retry on the restarted child. */
                Sleep(200);
                continue;
            }
            char msg[128];
            snprintf(msg, sizeof(msg), "WATCHDOG write to CLI failed (err=%lu), dropped", (unsigned long)err);
            note(msg);
        }
        free(held->line);
        free(held);
        held = NULL;
    }
    if (held) { free(held->line); free(held); }
    return 0;
}

static DWORD WINAPI upstream(LPVOID arg) {
    (void)arg;
    char *buf = (char *)malloc(65536);
    char *line = (char *)malloc(LINE_CAP);
    if (!buf || !line) return 0;
    size_t len = 0;
    int overflow = 0;
    DWORD n = 0;
    while (ReadFile(GetStdHandle(STD_INPUT_HANDLE), buf, 65536, &n, NULL) && n > 0) {
        for (DWORD i = 0; i < n; i++) {
            char c = buf[i];
            if (c == '\n') {
                line[len] = 0;
                if (overflow) {
                    char msg[96];
                    snprintf(msg, sizeof(msg), "WATCHDOG dropped oversized line (%lu bytes)", (unsigned long)len);
                    note(msg);
                    overflow = 0;
                    len = 0;
                    continue;
                }
                if (gLogIn) { fprintf(gLogIn, "%s\n", line); fflush(gLogIn); }
                char id[64];
                if (request_id(line, id, sizeof(id))) {
                    char method[80] = "";
                    json_string(line, "method", method, sizeof(method));
                    pending_add(id, method);
                }
                if (!handle_orca_line(line)) queue_push(line);
                len = 0;
            } else if (len < LINE_CAP - 1) {
                line[len++] = c;
            } else {
                overflow = 1;
            }
        }
    }
    if (len > 0 && !overflow) {
        line[len] = 0;
        if (gLogIn) { fprintf(gLogIn, "%s\n", line); fflush(gLogIn); }
        char id[64];
        if (request_id(line, id, sizeof(id))) {
            char method[80] = "";
            json_string(line, "method", method, sizeof(method));
            pending_add(id, method);
        }
        if (!handle_orca_line(line)) queue_push(line);
    }
    note("WATCHDOG orca stdin closed");
    fail_all_pending("Orca 已断开豆包桥接连接，本回合已中止；请重新发送。");
    InterlockedExchange(&gExit, 1);
    free(buf);
    free(line);
    return 0;
}

/* Orca's Kimi adapter maps full-access to the ACP mode "auto". Doubao's
   session/new offers default/plan/bypass_permissions only, so add auto to
   availableModes; otherwise Orca refuses to confirm the permission mode. */
static void ensure_auto_available(char *line) {
    const char *key = "\"availableModes\":[";
    char *p = strstr(line, key);
    if (!p || strstr(p, "\"id\":\"auto\"")) return;
    char *end = strchr(p, ']');
    if (!end) return;
    char *q = end - 1;
    while (q > p && (*q == ' ' || *q == '\t')) q--;
    int need_comma = *q != '[';
    const char *entry = "{\"id\":\"auto\",\"name\":\"Auto\"}";
    size_t add = strlen(entry) + (need_comma ? 1 : 0);
    memmove(end + add, end, strlen(end) + 1);
    char *w = end;
    if (need_comma) *w++ = ',';
    memcpy(w, entry, strlen(entry));
}

/* Return the matching closing bracket for a JSON array/object starting at p. */
static char *json_match(char *p) {
    int depth = 0, in_str = 0, esc = 0;
    for (char *q = p; *q; q++) {
        if (in_str) {
            if (esc) esc = 0;
            else if (*q == '\\') esc = 1;
            else if (*q == '"') in_str = 0;
            continue;
        }
        if (*q == '"') { in_str = 1; continue; }
        if (*q == '[' || *q == '{') depth++;
        else if (*q == ']' || *q == '}') {
            depth--;
            if (depth == 0) return q;
        }
    }
    return NULL;
}

/* Insert a "mode" config option when Doubao does not advertise one. Orca's
   Kimi adapter reads this option to decide whether the child's permission
   mode matches the launch mode; without it the child is evicted as
   outgrown before the first prompt. */
static void ensure_mode_entry(char *line) {
    const char *key = "\"configOptions\":[";
    char *p = strstr(line, key);
    if (!p) return;
    if (strstr(p, "\"id\":\"mode\"")) return;
    char *end = json_match(p + strlen(key) - 1);
    if (!end) return;
    char entry[420];
    snprintf(entry, sizeof(entry),
             "{\"type\":\"select\",\"id\":\"mode\",\"name\":\"Mode\","
             "\"description\":\"Permission mode\",\"category\":\"mode\","
             "\"currentValue\":\"%s\",\"options\":["
             "{\"value\":\"default\",\"name\":\"Default\",\"description\":\"\"},"
             "{\"value\":\"plan\",\"name\":\"Plan\",\"description\":\"\"},"
             "{\"value\":\"auto\",\"name\":\"Auto\",\"description\":\"\"},"
             "{\"value\":\"bypass_permissions\",\"name\":\"Bypass permissions\",\"description\":\"\"}"
             "]}", gMode);
    char *q = end - 1;
    while (q > p && (*q == ' ' || *q == '\t')) q--;
    int need_comma = *q != '[';
    size_t add = strlen(entry) + (need_comma ? 1 : 0);
    memmove(end + add, end, strlen(end) + 1);
    char *w = end;
    if (need_comma) *w++ = ',';
    memcpy(w, entry, strlen(entry));
}

/* Orca compares the child's advertised permission mode against the mode it
   launched with; doubao only knows default/plan/bypass_permissions, so we
   advertise Orca's requested mode to avoid a needless child restart. */
static void rewrite_mode(char *line) {
    const char *key = "\"currentModeId\":\"";
    size_t klen = strlen(key);
    char *p = line;
    while ((p = strstr(p, key)) != NULL) {
        char *val = p + klen;
        char *end = strchr(val, '"');
        if (!end) break;
        size_t oldlen = (size_t)(end - val);
        size_t newlen = strlen(gMode);
        if (newlen != oldlen) {
            memmove(val + newlen, val + oldlen, strlen(end) + 1);
        }
        memcpy(val, gMode, newlen);
        p = val + newlen;
    }
    ensure_mode_entry(line);
}

/* optionId of the permission option with the given kind (or the first option
   when kind is NULL). Returns NULL when there is no such option. */
static const char *permission_option(const char *line, const char *kind, char *out, size_t cap) {
    const char *from = line;
    if (kind) {
        char needle[64];
        snprintf(needle, sizeof(needle), "\"kind\":\"%s\"", kind);
        const char *k = strstr(line, needle);
        if (!k) return NULL;
        /* walk back to the optionId that belongs to this option object */
        const char *oid = NULL;
        for (const char *p = k; p >= line; p--) {
            if (p[0] == '{' && p[1] == '"') { oid = strstr(p, "\"optionId\":\""); break; }
        }
        if (!oid || oid > k) return NULL;
        from = oid;
    }
    const char *oid = strstr(from, "\"optionId\":\"");
    if (!oid) return NULL;
    const char *s = oid + 12;
    size_t i = 0;
    while (s[i] && s[i] != '"' && i < cap - 1) { out[i] = s[i]; i++; }
    out[i] = 0;
    return i ? out : NULL;
}

/* Replace the top-level "id":<token> value in a JSON-RPC line (in place). */
static void recover_set_id(char *line, const char *newId) {
    char *p = strstr(line, "\"id\":");
    if (!p) return;
    char *v = p + 5;
    while (*v == ' ' || *v == '\t') v++;
    char *e = v;
    if (*e == '"') { e++; while (*e && *e != '"') { if (*e == '\\' && e[1]) e++; e++; } if (*e) e++; }
    else { while (*e && *e != ',' && *e != '}' && *e != ' ' && *e != '\t') e++; }
    size_t tail = strlen(e);
    memmove(v + strlen(newId), e, tail + 1);
    memcpy(v, newId, strlen(newId));
}

static void recover_reset(void) {
    free(gRecPrompt); gRecPrompt = NULL;
    gRecStage = 0; gRecOrcaId[0] = 0; gRecSid[0] = 0;
}

static void handle_child_line(char *line) {
    gLastChildTick = GetTickCount64();
    char id[64];
    if (request_id(line, id, sizeof(id))) pending_done(id);
    /* Consume the tracked request kind once per reply (1/2 = model, 3 = delete). */
    int reqKind = id[0] ? model_req_take(id) : 0;

    /* ---- transparent prompt recovery (see globals) ---- */
    if (gRecStage == 1 && strcmp(id, REC_LOAD_ID) == 0) {
        if (strstr(line, "\"error\"")) {
            char err[256];
            snprintf(err, sizeof(err),
                     "{\"jsonrpc\":\"2.0\",\"id\":%s,\"error\":{\"code\":-32002,\"message\":\"Resource not found\",\"data\":{\"sessionId\":\"%s\"}}}",
                     gRecOrcaId, gRecSid);
            out_line(err);
            if (gLogOut) { fprintf(gLogOut, "[shim->orca] %s\n", err); fflush(gLogOut); }
            note("RECOVER reload failed; forwarded sessionNotFound");
            recover_reset();
            return;
        }
        gRecStage = 2;
        recover_set_id(gRecPrompt, REC_RETRY_ID);
        queue_push(gRecPrompt);
        note("RECOVER session reloaded; retrying prompt");
        return;
    }
    if (gRecStage == 2 && strcmp(id, REC_RETRY_ID) == 0) {
        recover_set_id(line, gRecOrcaId);
        snprintf(id, sizeof(id), "%s", gRecOrcaId);
        note("RECOVER retry reply -> Orca");
        recover_reset();
        /* fall through: forward the (re-id'd) reply normally */
    }
    if (gRecStage == 0 && strstr(line, "\"error\"") && strstr(line, "-32002") &&
        id[0] && gLastPromptLine && strcmp(id, gLastPromptId) == 0) {
        char sid[128] = "";
        json_string(line, "sessionId", sid, sizeof(sid));
        if (!sid[0]) snprintf(sid, sizeof(sid), "%s", gSessionId);
        if (sid[0] && gCwd[0]) {
            gRecStage = 1;
            snprintf(gRecOrcaId, sizeof(gRecOrcaId), "%s", id);
            snprintf(gRecSid, sizeof(gRecSid), "%s", sid);
            gRecPrompt = gLastPromptLine; gLastPromptLine = NULL; gLastPromptId[0] = 0;
            /* gCwd came from json_string, i.e. it is still JSON-escaped (\\ for
               each backslash); insert it raw so the CLI parses the real path. */
            char load[2048];
            snprintf(load, sizeof(load),
                     "{\"jsonrpc\":\"2.0\",\"id\":%s,\"method\":\"session/load\",\"params\":{\"sessionId\":\"%s\",\"cwd\":\"%s\",\"mcpServers\":[]}}",
                     REC_LOAD_ID, sid, gCwd);
            queue_push(load);
            note("RECOVER prompt sessionNotFound; reloading session");
            return;
        }
    }

    /* Unpatched CLI has no session/delete: answer {} so Orca's probe works. */
    if (reqKind == 3 && strstr(line, "\"error\"") && strstr(line, "-32601")) {
        char reply[128];
        snprintf(reply, sizeof(reply), "{\"jsonrpc\":\"2.0\",\"id\":%s,\"result\":{}}", id);
        out_line(reply);
        if (gLogOut) { fprintf(gLogOut, "[shim->orca] %s\n", reply); fflush(gLogOut); }
        note("CLI has no session/delete; shim answered {}");
        return;
    }
    /* The CLI advertised the id but still refuses it for this account: keep the
       current model instead of failing the whole turn. */
    if (strstr(line, "\"error\"") && strstr(line, "Unknown model") && id[0] &&
        (reqKind == 1 || reqKind == 2)) {
        int kind = reqKind;
        if (kind) {
            char reply[9000];
            if (kind == 1)
                snprintf(reply, sizeof(reply),
                         "{\"jsonrpc\":\"2.0\",\"id\":%s,\"result\":{\"configOptions\":%s}}",
                         id, gConfigOptions);
            else
                snprintf(reply, sizeof(reply), "{\"jsonrpc\":\"2.0\",\"id\":%s,\"result\":{}}", id);
            out_line(reply);
            if (gLogOut) { fprintf(gLogOut, "[shim->orca] %s\n", reply); fflush(gLogOut); }
            note("CLI rejected the model (Unknown model), kept the current one");
            return;
        }
    }
    /* Track tools in flight so a long command is not mistaken for a hang. */
    if (strstr(line, "\"sessionUpdate\":\"tool_call\"")) {
        InterlockedIncrement(&gToolBusy);
    } else if (strstr(line, "\"sessionUpdate\":\"tool_call_update\"") &&
               (strstr(line, "\"status\":\"completed\"") || strstr(line, "\"status\":\"failed\"") ||
                strstr(line, "\"status\":\"cancelled\""))) {
        if (InterlockedDecrement(&gToolBusy) < 0) InterlockedExchange(&gToolBusy, 0);
    }
    if (strstr(line, "\"stopReason\"")) InterlockedExchange(&gToolBusy, 0);
    if (strstr(line, "\"protocolVersion\":") && strstr(line, "\"agentCapabilities\"")) {
        /* Advertise session/delete: see handle_orca_line. */
        char *sc = strstr(line, "\"sessionCapabilities\":{");
        if (sc && !strstr(sc, "\"delete\"")) {
            /* ACP capability flags are empty objects in Orca's schema
               (z.object({_meta?})), so a boolean here makes Orca reject the
               whole initialize reply as "Invalid ACP response: initialize". */
            static const char *ins = "\"delete\":{},";
            size_t at = (size_t)(sc - line) + strlen("\"sessionCapabilities\":{");
            size_t len = strlen(line), n = strlen(ins);
            if (len + n < LINE_CAP - 1) {
                memmove(line + at + n, line + at, len - at + 1);
                memcpy(line + at, ins, n);
            }
        }
    }

    if (strstr(line, "\"id\":998")) {
        if (InterlockedExchange(&gChildInitializing, 0) == 1) {
            char msg[160];
            snprintf(msg, sizeof(msg), "WATCHDOG restarted child initialized: %.120s", line);
            note(msg);
        }
        /* Only now is the connection really initialized: the CLI answers
           initialize from its own task, so a write ordered right after ours
           can still be read first. Let requests through on the reply, not on
           our write. */
        InterlockedExchange(&gChildHandshaked, 1);
        InterlockedExchange(&gChildReady, 1);
        return;
    }
    if (strstr(line, "\"id\":99")) {
        InterlockedExchange(&gSyntheticConfigReply, 1);
        { char msg[256]; snprintf(msg, sizeof(msg), "doubao reply: %.200s", line); note(msg); }
        /* Mode changes have no configOptions and must not publish a
           stale update: doing so would erase the mode entry the
           synthetic reply just returned. Effort changes do. */
        if (strstr(line, "\"configOptions\":[")) {
            capture_config_options(line);
            if (gSessionId[0] != 0) {
                char update[9000];
                snprintf(update, sizeof(update),
                         "{\"jsonrpc\":\"2.0\",\"method\":\"session/update\",\"params\":{\"sessionId\":\"%s\","
                         "\"update\":{\"sessionUpdate\":\"config_option_update\",\"configOptions\":%s}}}",
                         gSessionId, gConfigOptions);
                out_line(update);
                if (gLogOut) { fprintf(gLogOut, "[shim->orca] %s\n", update); fflush(gLogOut); }
            }
        }
        return;
    }
    if (strstr(line, "\"method\":\"session/request_permission\"")) {
        /* Orca runs these chats in full-access, so a permission question from the
           CLI has no user behind it who wants to be asked. In auto mode answer it
           here (prefer allow_always, else allow_once) and never forward it; in
           plan/default mode it still goes to Orca. */
        if (strcmp(gMode, "auto") == 0) {
            char rid[64] = "";
            request_id(line, rid, sizeof(rid));
            static char optBuf[64];
            const char *opt = permission_option(line, "allow_always", optBuf, sizeof(optBuf));
            if (!opt) opt = permission_option(line, "allow_once", optBuf, sizeof(optBuf));
            if (!opt) opt = permission_option(line, NULL, optBuf, sizeof(optBuf));
            if (rid[0] && opt) {
                char reply[192];
                snprintf(reply, sizeof(reply),
                         "{\"jsonrpc\":\"2.0\",\"id\":%s,\"result\":{\"outcome\":{\"outcome\":\"selected\",\"optionId\":\"%s\"}}}",
                         rid, opt);
                enqueue_line(reply);
                if (gLogOut) { fprintf(gLogOut, "[shim auto-allowed] %s\n", reply); fflush(gLogOut); }
                note("WATCHDOG auto-allowed permission request");
                return;
            }
        }
    }
    if (strstr(line, "\"configOptions\":[")) {
        capture_config_options(line);
    }
    capture_models(line);
    if (gSessionId[0] == 0) json_string(line, "sessionId", gSessionId, sizeof(gSessionId));
    ensure_auto_available(line);
    rewrite_mode(line);
    if (gLogOut) { fprintf(gLogOut, "%s\n", line); fflush(gLogOut); }
    out_line(line);
}

static void pump_child(HANDLE h) {
    char *buf = (char *)malloc(65536);
    char *line = (char *)malloc(LINE_CAP);
    if (!buf || !line) return;
    size_t len = 0;
    int overflow = 0;
    DWORD n = 0;
    while (ReadFile(h, buf, 65536, &n, NULL) && n > 0) {
        gLastChildTick = GetTickCount64();
        for (DWORD i = 0; i < n; i++) {
            char c = buf[i];
            if (c == '\n') {
                line[len] = 0;
                if (overflow) {
                    note("WATCHDOG dropped oversized CLI line");
                    overflow = 0;
                    len = 0;
                    continue;
                }
                handle_child_line(line);
                len = 0;
            } else if (len < LINE_CAP - 1) {
                line[len++] = c;
            } else {
                overflow = 1;
            }
        }
    }
    free(buf);
    free(line);
}

static DWORD WINAPI downstream(LPVOID arg) {
    (void)arg;
    for (;;) {
        if (InterlockedCompareExchange(&gExit, 1, 1) == 1) break;
        HANDLE h;
        LONG gen;
        EnterCriticalSection(&gStateLock); h = gChildOut; gen = gChildGen; LeaveCriticalSection(&gStateLock);
        if (!h) { Sleep(200); continue; }
        pump_child(h);
        Sleep(300);
        LONG nowGen;
        EnterCriticalSection(&gStateLock); nowGen = gChildGen; LeaveCriticalSection(&gStateLock);
        if (nowGen == gen) {
            /* The watchdog is about to restart it; don't spin on a dead pipe. */
            Sleep(500);
        }
    }
    return 0;
}

static DWORD WINAPI watchdog(LPVOID arg) {
    (void)arg;
    for (;;) {
        Sleep(500);
        if (InterlockedCompareExchange(&gExit, 1, 1) == 1) return 0;

        HANDLE proc;
        EnterCriticalSection(&gStateLock); proc = gChildProc; LeaveCriticalSection(&gStateLock);
        if (proc && WaitForSingleObject(proc, 0) == WAIT_OBJECT_0) {
            DWORD code = 0;
            GetExitCodeProcess(proc, &code);
            ULONGLONG now0 = GetTickCount64();
            ULONGLONG life = now0 > gSpawnTick ? now0 - gSpawnTick : 0;
            char m[160];
            snprintf(m, sizeof(m), "WATCHDOG child exited code=%lu after %llums", (unsigned long)code,
                     (unsigned long long)life);
            note(m);
            if (life > 20000) InterlockedExchange(&gFastDeaths, 0);

            if (InterlockedCompareExchange(&gFastDeaths, 1, 1) >= FAST_DEATH_LIMIT) {
                /* It dies within seconds every time: restarting in a loop would only
                   spin the CLI and leave Orca waiting. Report it and stop trying. */
                char why[256], msg[640];
                cli_err_tail(why, sizeof(why));
                if (why[0])
                    snprintf(msg, sizeof(msg),
                             "豆包 CLI 启动后立即退出（code=%lu）。原因：%s。请先运行 `doubao login` 检查登录，"
                             "再重新打开该对话；桥接已暂停自动重启，60 秒后自动重试。",
                             (unsigned long)code, why);
                else
                    snprintf(msg, sizeof(msg),
                             "豆包 CLI 启动后立即退出（code=%lu），桥接已暂停自动重启，60 秒后自动重试。",
                             (unsigned long)code);
                snprintf(gBridgeMsgBuf, sizeof(gBridgeMsgBuf), "%s", msg);
                gBridgeMsg = gBridgeMsgBuf;
                note("WATCHDOG bridge down (cli keeps dying on start)");
                fail_all_pending(msg);
                InterlockedExchange(&gBridgeDown, 1);
                gBridgeRetryTick = now0;
                continue;
            }

            fail_all_pending("豆包 CLI 进程已退出（桥接正在自动重启），本回合已中止，请重新发送。");
            if (!restart_child()) {
                InterlockedExchange(&gExit, 1);
                return 0;
            }
            continue;
        }

        if (InterlockedCompareExchange(&gBridgeDown, 1, 1) == 1) {
            ULONGLONG now1 = GetTickCount64();
            if (now1 - gBridgeRetryTick > 60000) {
                gBridgeRetryTick = now1;
                note("WATCHDOG bridge-down retry");
                InterlockedExchange(&gFastDeaths, 0);
                if (spawn_child(1)) {
                    note("WATCHDOG bridge recovered");
                }
            }
            continue;
        }

        ULONGLONG now = GetTickCount64();
        char warnIds[PENDING_CAP][64];
        char abortIds[PENDING_CAP][64];
        int warnN = 0, abortN = 0;
        unsigned long warnSec = gWarnMs / 1000;
        EnterCriticalSection(&gStateLock);
        for (int i = 0; i < PENDING_CAP; i++) {
            if (!gPending[i].used) continue;
            ULONGLONG since = gPending[i].start > gLastChildTick ? gPending[i].start : gLastChildTick;
            ULONGLONG idle = now > since ? now - since : 0;
            int isPrompt = strcmp(gPending[i].method, "session/prompt") == 0;
            /* A tool in flight explains the silence: give it twice the time. */
            int toolBusy = isPrompt && InterlockedCompareExchange(&gToolBusy, 0, 0) > 0;
            DWORD warnAt = isPrompt ? gWarnMs : gReqMs;
            if (toolBusy) warnAt *= 2;
            DWORD abortAt = isPrompt ? gAbortMs : (gReqMs * 2);
            if (!gPending[i].warned && idle >= warnAt) {
                snprintf(warnIds[warnN], sizeof(warnIds[warnN]), "%s", gPending[i].id);
                warnN++;
                gPending[i].warned = 1;
                warnSec = warnAt / 1000;
            }
            if (abortAt && idle >= abortAt) {
                snprintf(abortIds[abortN], sizeof(abortIds[abortN]), "%s", gPending[i].id);
                abortN++;
                gPending[i].used = 0;
            }
        }
        LeaveCriticalSection(&gStateLock);

        for (int i = 0; i < warnN; i++) {
            char msg[256];
            if (gAbortMs)
                snprintf(msg, sizeof(msg),
                         "⚠️ 桥接提示：豆包 CLI 已 %lu 秒没有新输出（若正在跑长命令属正常）；到 %lu 秒会自动中止本回合。",
                         (unsigned long)warnSec, (unsigned long)(gAbortMs / 1000));
            else
                snprintf(msg, sizeof(msg),
                         "⚠️ 桥接提示：豆包 CLI 已 %lu 秒没有新输出。若它正在执行长命令这是正常的；若确认已卡死，请直接停止本回合或重新打开对话。",
                         (unsigned long)warnSec);
            send_notice(msg);
            char log[128];
            snprintf(log, sizeof(log), "WATCHDOG no output for %lus on id=%s", warnSec, warnIds[i]);
            note(log);
        }
        for (int i = 0; i < abortN; i++) {
            send_error(abortIds[i], "豆包 CLI 无响应（超时），本回合已中止；请重试，或重新打开该对话。");
            char msg[128];
            snprintf(msg, sizeof(msg), "WATCHDOG aborted stalled request id=%s", abortIds[i]);
            note(msg);
        }
    }
}

static void load_watchdog_config(void) {
    char dir[MAX_PATH] = "";
    char exe[MAX_PATH];
    DWORD n = GetModuleFileNameA(NULL, exe, sizeof(exe));
    if (n > 0) {
        char *slash = strrchr(exe, '\\');
        if (slash) { *slash = 0; snprintf(dir, sizeof(dir), "%s\\", exe); *slash = '\\'; }
    }
    char path[MAX_PATH];
    if (dir[0]) {
        snprintf(path, sizeof(path), "%sdoubao-acp-watchdog.txt", dir);
        FILE *f = fopen(path, "rb");
        if (f) {
            char line[128];
            while (fgets(line, sizeof(line), f)) {
                unsigned long v = 0;
                if (sscanf(line, "warn=%lu", &v) == 1 && v >= 5000) gWarnMs = (DWORD)v;
                else if (sscanf(line, "abort=%lu", &v) == 1 && (v == 0 || v >= 10000)) gAbortMs = (DWORD)v;
                else if (sscanf(line, "request=%lu", &v) == 1 && v >= 5000) gReqMs = (DWORD)v;
            }
            fclose(f);
        }
        snprintf(path, sizeof(path), "%sdoubao-acp-model.txt", dir);
        FILE *m = fopen(path, "rb");
        if (m) {
            char line[128];
            if (fgets(line, sizeof(line), m)) {
                size_t i = strlen(line);
                while (i > 0 && (line[i - 1] == '\n' || line[i - 1] == '\r' || line[i - 1] == ' ')) line[--i] = 0;
                if (i > 0 && i < sizeof(gModel)) snprintf(gModel, sizeof(gModel), "%s", line);
            }
            fclose(m);
        }
    }
    char *env;
    if ((env = getenv("DOUBAO_ACP_WARN_MS")) != NULL) { unsigned long v = strtoul(env, NULL, 10); if (v >= 5000) gWarnMs = (DWORD)v; }
    if ((env = getenv("DOUBAO_ACP_ABORT_MS")) != NULL) { unsigned long v = strtoul(env, NULL, 10); if (v == 0 || v >= 10000) gAbortMs = (DWORD)v; }
    if ((env = getenv("DOUBAO_ACP_REQUEST_MS")) != NULL) { unsigned long v = strtoul(env, NULL, 10); if (v >= 5000) gReqMs = (DWORD)v; }
    if ((env = getenv("DOUBAO_ACP_MODEL")) != NULL && env[0] && strlen(env) < sizeof(gModel)) snprintf(gModel, sizeof(gModel), "%s", env);
    if (gAbortMs && gAbortMs < gWarnMs) gAbortMs = gWarnMs * 2;
}

int main(int argc, char **argv) {
    InitializeCriticalSection(&gOutLock);
    InitializeCriticalSection(&gStateLock);
    init_log_dir();
    init_effort_file();
    note(GetCommandLineA());
    if (gLogDir[0] != 0) {
        wchar_t inPath[MAX_PATH], outPath[MAX_PATH];
        join_path_w(inPath, MAX_PATH, gLogDir, L"acp-in.log");
        join_path_w(outPath, MAX_PATH, gLogDir, L"acp-out.log");
        gLogIn = _wfopen(inPath, L"ab");
        gLogOut = _wfopen(outPath, L"ab");
    }

    if (has_flag(argc, argv, "--version") || has_flag(argc, argv, "-v")) {
        printf("kimi, version 2.5.1\n");
        return 0;
    }
    if (has_flag(argc, argv, "--help") || has_flag(argc, argv, "-h")) {
        printf("usage: kimi [acp]\n");
        return 0;
    }

    load_watchdog_config();
    {
        char msg[128];
        snprintf(msg, sizeof(msg), "WATCHDOG armed warn=%lums abort=%lums request=%lums",
                 (unsigned long)gWarnMs, (unsigned long)gAbortMs, (unsigned long)gReqMs);
        note(msg);
    }

    gQEvent = CreateEventW(NULL, FALSE, FALSE, NULL);
    ensure_clean_service();
    if (!spawn_child(0)) {
        note("WATCHDOG first spawn failed");
        return 127;
    }
    note("relay started");

    HANDLE threads[3];
    threads[0] = CreateThread(NULL, 0, upstream, NULL, 0, NULL);
    threads[1] = CreateThread(NULL, 0, downstream, NULL, 0, NULL);
    threads[2] = CreateThread(NULL, 0, writer_thread, NULL, 0, NULL);
    HANDLE wd = CreateThread(NULL, 0, watchdog, NULL, 0, NULL);

    while (InterlockedCompareExchange(&gExit, 1, 1) == 0) Sleep(200);

    /* Give a dying child a moment to flush, then leave. */
    Sleep(200);
    note("relay stopping");
    /* Orca's stdin closed: it is done with us, so fail whatever is still pending
       with a real message instead of letting the chat sit on "正在发送…". */
    fail_all_pending("Orca 已断开豆包桥接连接，本回合已中止；请重新发送。");
    for (int i = 0; i < 3; i++) if (threads[i]) WaitForSingleObject(threads[i], 1000);
    if (wd) WaitForSingleObject(wd, 1000);

    HANDLE proc;
    EnterCriticalSection(&gStateLock); proc = gChildProc; LeaveCriticalSection(&gStateLock);
    if (proc) TerminateProcess(proc, 0);
    return 0;
}
