#include <windows.h>
#include <stdio.h>
#include <string.h>
#include <stdlib.h>
#include <direct.h>
#include <errno.h>

/* Orca <-> Doubao ACP shim
 *  - answers Orca's "--version" probe (Kimi chats need >= 2.5.0)
 *  - relays stdin/stdout to `doubao.exe acp serve` over its own pipes
 *  - Orca sets permissions through session/set_config_option(configId="mode");
 *    Doubao only implements the standard ACP session/set_mode. For those
 *    requests the shim answers Orca itself (valid configOptions payload) and
 *    forwards the equivalent set_mode to Doubao, swallowing its reply.
 *  - logs both directions to a "logs" folder beside the shim
 *  - resolves the Doubao CLI from %LOCALAPPDATA%\doubao_cli\app\current
 */

static FILE *gLogIn, *gLogOut;
static char gConfigOptions[8192] = "[]";
/* Orca's launch permission mode. Doubao advertises ACP modes, while Orca compares
   its own full-access/auto/ask value against the child's currentModeId. Advertise
   the Orca value so a Kimi chat is not evicted as "outgrown" on its first message. */
static char gMode[32] = "auto";
static char gSessionId[128] = "";
static int gSynthetic = 0;
static volatile LONG gSyntheticConfigReply = 0;
static wchar_t gLogDir[MAX_PATH] = L"";

/* Effort value written by the panel (auto = leave it alone). Re-read before
   every prompt, so a change takes effect on the next turn. */
static char gEffortFile[MAX_PATH] = "";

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

/* 在 prompt 之前把思考强度设成面板选择的值；Auto 模型不支持的档位会退到最高可用档。 */
static void submit(HANDLE child_in, const char *payload);

static void apply_effort(HANDLE child_in) {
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
    submit(child_in, forward);
    /* 等豆包把档位真正切过去再放 prompt，否则会被判 session busy */
    for (int i = 0; i < 200; i++) {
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

typedef struct {
    HANDLE child_in;
    HANDLE child_out;
} Relay;

static void submit(HANDLE child_in, const char *payload) {
    DWORD w;
    WriteFile(child_in, payload, (DWORD)strlen(payload), &w, NULL);
    WriteFile(child_in, "\n", 1, &w, NULL);
}

/* returns 1 when the incoming line was fully handled here */
static int handle_orca_line(HANDLE child_in, char *line) {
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
        json_string(line, "id", id, sizeof(id));
        json_string(line, "value", value, sizeof(value));

        /* Whatever we advertise to Orca as "auto" must really be Doubao's
           bypass_permissions. Advertising auto while leaving Doubao in
           default makes every tool call pop a permission prompt. */
        const char *mode = "bypass_permissions";
        if (strcmp(value, "plan") == 0) {
            mode = "plan";
            snprintf(gMode, sizeof(gMode), "plan");
        } else if (strcmp(value, "default") == 0 || strcmp(value, "ask") == 0) {
            mode = "default";
            snprintf(gMode, sizeof(gMode), "default");
        } else {
            /* Orca's Kimi adapter sends "auto" for full-access (older builds
               sent "full-access"); both mean auto-approve. */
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
        /* Wait for Doubao to acknowledge the switch before answering Orca, so the
           first prompt cannot overtake the mode change inside Doubao. */
        InterlockedExchange(&gSyntheticConfigReply, 0);
        submit(child_in, forward);
        for (int i = 0; i < 200; i++) {
            if (InterlockedCompareExchange(&gSyntheticConfigReply, 1, 1) == 1) break;
            Sleep(10);
        }
        {
            char msg[96];
            snprintf(msg, sizeof(msg), "mode \"%s\" -> doubao %s", value, mode);
            note(msg);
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
        DWORD w;
        WriteFile(GetStdHandle(STD_OUTPUT_HANDLE), reply, (DWORD)strlen(reply), &w, NULL);
        WriteFile(GetStdHandle(STD_OUTPUT_HANDLE), "\n", 1, &w, NULL);
        if (gLogIn) { fprintf(gLogIn, "[shim] %s\n", forward); fprintf(gLogIn, "[shim->orca] %s\n", reply); fflush(gLogIn); }
        return 1;
    }

    if (strstr(line, "\"method\":\"session/prompt\"") && strstr(line, "\"sessionId\":\"")) {
        char sid[128] = "";
        json_string(line, "sessionId", sid, sizeof(sid));
        if (sid[0]) snprintf(gSessionId, sizeof(gSessionId), "%s", sid);
        apply_effort(child_in);
    }
    return 0;
}

static DWORD WINAPI upstream(LPVOID arg) {
    Relay *r = (Relay *)arg;
    char buf[8192], line[16384];
    size_t len = 0;
    DWORD n;
    while (ReadFile(GetStdHandle(STD_INPUT_HANDLE), buf, sizeof(buf), &n, NULL) && n > 0) {
        for (DWORD i = 0; i < n; i++) {
            char c = buf[i];
            if (c == '\n') {
                line[len] = 0;
                if (gLogIn) { fprintf(gLogIn, "%s\n", line); fflush(gLogIn); }
                if (!handle_orca_line(r->child_in, line)) submit(r->child_in, line);
                len = 0;
            } else if (len < sizeof(line) - 1) {
                line[len++] = c;
            }
        }
    }
    if (len > 0) {
        line[len] = 0;
        if (gLogIn) { fprintf(gLogIn, "%s\n", line); fflush(gLogIn); }
        if (!handle_orca_line(r->child_in, line)) submit(r->child_in, line);
    }
    CloseHandle(r->child_in);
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

static DWORD WINAPI downstream(LPVOID arg) {
    Relay *r = (Relay *)arg;
    char buf[8192], line[16384];
    size_t len = 0;
    DWORD n;
    while (ReadFile(r->child_out, buf, sizeof(buf), &n, NULL) && n > 0) {
        for (DWORD i = 0; i < n; i++) {
            char c = buf[i];
            if (c == '\n') {
                line[len] = 0;
                if (strstr(line, "\"id\":99")) {
                    InterlockedExchange(&gSyntheticConfigReply, 1);
                    /* Keep a trace of what Doubao answered to our synthetic
                       set_mode / set_config_option (e.g. an error payload). */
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
                            DWORD w;
                            WriteFile(GetStdHandle(STD_OUTPUT_HANDLE), update, (DWORD)strlen(update), &w, NULL);
                            WriteFile(GetStdHandle(STD_OUTPUT_HANDLE), "\n", 1, &w, NULL);
                            if (gLogOut) { fprintf(gLogOut, "[shim->orca] %s\n", update); fflush(gLogOut); }
                        }
                    }
                    len = 0;
                    continue;
                }
                if (strstr(line, "\"configOptions\":[")) {
                    capture_config_options(line);
                }
                if (gSessionId[0] == 0) json_string(line, "sessionId", gSessionId, sizeof(gSessionId));
                ensure_auto_available(line);
                rewrite_mode(line);
                if (gLogOut) { fprintf(gLogOut, "%s\n", line); fflush(gLogOut); }
                DWORD w;
                WriteFile(GetStdHandle(STD_OUTPUT_HANDLE), line, (DWORD)strlen(line), &w, NULL);
                WriteFile(GetStdHandle(STD_OUTPUT_HANDLE), "\n", 1, &w, NULL);
                len = 0;
            } else if (len < sizeof(line) - 1) {
                line[len++] = c;
            }
        }
    }
    return 0;
}

int main(int argc, char **argv) {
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

    SECURITY_ATTRIBUTES sa;
    ZeroMemory(&sa, sizeof(sa));
    sa.nLength = sizeof(sa);
    sa.bInheritHandle = TRUE;

    HANDLE child_in_r = NULL, child_in_w = NULL, child_out_r = NULL, child_out_w = NULL;
    if (!CreatePipe(&child_in_r, &child_in_w, &sa, 0)) { note("pipe in failed"); return 127; }
    if (!CreatePipe(&child_out_r, &child_out_w, &sa, 0)) { note("pipe out failed"); return 127; }
    SetHandleInformation(child_in_w, HANDLE_FLAG_INHERIT, 0);
    SetHandleInformation(child_out_r, HANDLE_FLAG_INHERIT, 0);

    HANDLE errlog = INVALID_HANDLE_VALUE;
    if (gLogDir[0] != 0) {
        wchar_t errPath[MAX_PATH];
        join_path_w(errPath, MAX_PATH, gLogDir, L"doubao-acp.err.log");
        errlog = CreateFileW(errPath, FILE_APPEND_DATA, FILE_SHARE_READ | FILE_SHARE_WRITE,
                             &sa, OPEN_ALWAYS, FILE_ATTRIBUTE_NORMAL, NULL);
    }

    wchar_t localAppData[MAX_PATH];
    if (GetEnvironmentVariableW(L"LOCALAPPDATA", localAppData, MAX_PATH) == 0) {
        note("LOCALAPPDATA is not set");
        return 127;
    }
    wchar_t cmd[MAX_PATH * 2];
    _snwprintf(cmd, MAX_PATH * 2,
               L"\"%s\\doubao_cli\\app\\current\\doubao.exe\" acp serve", localAppData);

    STARTUPINFOW si;
    PROCESS_INFORMATION pi;
    ZeroMemory(&si, sizeof(si));
    si.dwFlags = STARTF_USESTDHANDLES;
    si.hStdInput = child_in_r;
    si.hStdOutput = child_out_w;
    si.hStdError = (errlog != INVALID_HANDLE_VALUE) ? errlog : GetStdHandle(STD_ERROR_HANDLE);
    ZeroMemory(&pi, sizeof(pi));

    if (!CreateProcessW(NULL, cmd, NULL, NULL, TRUE, 0, NULL, NULL, &si, &pi)) {
        note("CreateProcess failed");
        return 127;
    }
    CloseHandle(child_in_r);
    CloseHandle(child_out_w);
    CloseHandle(pi.hThread);

    Relay r;
    r.child_in = child_in_w;
    r.child_out = child_out_r;
    note("relay started");

    HANDLE threads[2];
    threads[0] = CreateThread(NULL, 0, upstream, &r, 0, NULL);
    threads[1] = CreateThread(NULL, 0, downstream, &r, 0, NULL);
    WaitForSingleObject(pi.hProcess, INFINITE);
    if (threads[0]) WaitForSingleObject(threads[0], 3000);
    if (threads[1]) WaitForSingleObject(threads[1], 3000);

    DWORD code = 1;
    GetExitCodeProcess(pi.hProcess, &code);
    note("child exited");
    CloseHandle(pi.hProcess);
    return (int)code;
}
