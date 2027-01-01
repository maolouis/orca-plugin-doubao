// Doubao ACP Bridge worker: diagnose, install/repair, rollback, deactivate.
// Runs in Orca's trusted-worker (a plain Node process). It manages only files
// the plugin owns; Orca's profile-state.db is opened READ-ONLY for status, and
// the agentCmdOverrides.kimi wiring is applied by the person in Orca's Settings
// UI (directory policy forbids plugins writing Orca's private databases).
import type { OrcaWorkerApi } from 'orca/worker'
import type { DoubaoAction, DoubaoLoginState, DoubaoStatus, DoubaoUsage } from './protocol'
import { existsSync, readFileSync, statSync, mkdirSync, copyFileSync, readdirSync, renameSync, writeFileSync, rmSync, chmodSync, realpathSync } from 'node:fs'
import { execFile, spawn, type ChildProcessByStdio } from 'node:child_process'
import type { Readable } from 'node:stream'
import { createHash } from 'node:crypto'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { homedir, tmpdir } from 'node:os'
import { StringDecoder } from 'node:string_decoder'

const IS_WIN = process.platform === 'win32'
const IS_MAC = process.platform === 'darwin'
const HOME = process.env.HOME ?? homedir()
const LOCALAPPDATA = process.env.LOCALAPPDATA ?? join(process.env.USERPROFILE ?? '', 'AppData', 'Local')
const APPDATA = process.env.APPDATA ?? join(process.env.USERPROFILE ?? '', 'AppData', 'Roaming')

/** Orca's data root: %APPDATA%\orca or ~/Library/Application Support/orca. */
const ORCA_DATA_DIR = IS_WIN ? join(APPDATA, 'orca') : join(HOME, 'Library', 'Application Support', 'orca')
const DOUBAO_HOME = IS_WIN
  ? join(LOCALAPPDATA, 'doubao_cli', 'app', 'current')
  : join(HOME, 'Library', 'Application Support', 'doubao_cli', 'app', 'current')
/** Native Doubao CLI executable. The npm wrapper hangs without a TTY, so never use it. */
const DOUBAO_EXE = process.env.DOUBAO_ACP_CLI_EXE || join(DOUBAO_HOME, IS_WIN ? 'doubao.exe' : 'doubao')
/** Where the shim is installed unless the person points `shimDir` somewhere else. */
const DEFAULT_SHIM_DIR = IS_WIN ? join(LOCALAPPDATA, 'doubao-acp', 'bin') : join(HOME, '.doubao-acp', 'bin')
const SHIM_NAME = IS_WIN ? 'doubao-acp-shim.exe' : 'doubao-acp-shim'
const SHIM_ASSET = join('assets', SHIM_NAME)
/** Orca's directory rejects executables inside the tagged commit, so marketplace installs fetch a pinned release asset. */
type ShimRelease = { url: string; sha256: string }
const SHIM_RELEASES: Record<string, ShimRelease | undefined> = {
  'win32-x64': {
    url: 'https://github.com/maolouis/orca-plugin-doubao/releases/download/v0.4.9/doubao-acp-shim.exe',
    sha256: 'f47afd7d26c01abe8792d226dfefa02f554e753a593ca1f5d488ffdb5bce0400'
  },
  'darwin-arm64': {
    url: 'https://github.com/maolouis/orca-plugin-doubao/releases/download/v0.4.9/doubao-acp-shim',
    sha256: '1204714d85c8ffbcabfb445ee0473061acee7450dfaf7ce603d18cf063c26d2c'
  }
}
const EFFORT_NAME = 'doubao-acp-effort.txt'
const ACCOUNT_MODELS_NAME = 'doubao-acp-account-models.json'
const EFFORT_VALUES = ['auto', 'none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const
const EFFORT_LABELS: Record<string, string> = {
  auto: '自动（不覆盖）',
  none: '无',
  minimal: '最小',
  low: '低',
  medium: '中',
  high: '高',
  xhigh: '极高',
  max: '最高'
}
const BACKUP_ROOT = IS_WIN ? join(LOCALAPPDATA, 'doubao-acp', 'backups') : join(HOME, '.doubao-acp', 'backups')
/** Doubao CLI's ShellAPIStorage caps db_storage.json at 4 MiB. Once full every
 *  db.set fails (storage_error=5) and session/new answers -32603 "invalid
 *  argument", so new Kimi chats fail while session/load keeps working. */
const CLI_STORAGE_LIMIT = 4 * 1024 * 1024
const CLI_STORAGE_WARN = 3 * 1024 * 1024
const CLI_STORAGE_FULL_MARGIN = 64 * 1024
const CLI_STORAGE_REPAIR_TARGET = 2 * 1024 * 1024
/** Orca keeps its state under %APPDATA%\orca (a junction on machines that moved it). */
const DB = join(ORCA_DATA_DIR, 'profiles', 'local-default', 'profile-state.db')
/** Cookie header copied from the signed-in Doubao desktop profile. */
const USAGE_COOKIE = IS_WIN ? join(LOCALAPPDATA, 'doubao-acp', 'doubao-cookie.txt') : join(HOME, '.doubao-acp', 'doubao-cookie.txt')
/** Non-secret binding for the legacy plugin-owned authorization. It prevents a
 *  Cookie that succeeded for account A from being replayed after CLI switches
 *  to B. The Cookie itself is never copied into this file. */
const USAGE_BINDING = IS_WIN ? join(LOCALAPPDATA, 'doubao-acp', 'doubao-usage-binding.json') : join(HOME, '.doubao-acp', 'doubao-usage-binding.json')
function usageVaultDir(): string {
  // Per-account archive of cookies the owner explicitly pasted AND that passed
  // passport user_id verification for that exact account. Lets A->B->A restore
  // each account's own quota without replaying account A's cookie on B.
  return join(dirname(USAGE_COOKIE), 'usage-accounts')
}

function usageVaultPath(userId: string): string | null {
  if (!/^\d{1,32}$/.test(userId)) return null
  return join(usageVaultDir(), `${userId}.json`)
}

function readVaultCookieForUser(userId: string): string | null {
  const path = usageVaultPath(userId)
  if (!path) return null
  try {
    const value = JSON.parse(readFileSync(path, 'utf8')) as { userId?: unknown; cookie?: unknown }
    if (value.userId !== userId || typeof value.cookie !== 'string') return null
    const cookie = value.cookie.trim()
    return cookie.length > 10 ? cookie : null
  } catch {
    return null
  }
}

function archiveUsageCookieForUser(userId: string, cookie: string): void {
  const path = usageVaultPath(userId)
  const clean = cookie.trim()
  if (!path || clean.length < 10) return
  try {
    if (readVaultCookieForUser(userId) === clean) return
    mkdirSync(usageVaultDir(), { recursive: true })
    const tmp = `${path}.tmp-${process.pid}-${Date.now()}`
    writeFileSync(tmp, `${JSON.stringify({ userId, cookie: clean, savedAt: Date.now() })}\n`, { encoding: 'utf8', mode: 0o600 })
    renameSync(tmp, path)
  } catch { /* best effort; primary doubao-cookie.txt flow still works */ }
}

const USAGE_BASE = 'https://www.doubao.com'
const USAGE_OFFICIAL_URL = 'https://www.doubao.com/chat/'
const USAGE_OFFICIAL_PATH = '豆包网页或客户端：设置 → 订阅豆包专业版 → 订阅与额度管理'
const USAGE_QUERY =
  '?version_code=20800&language=zh&device_platform=web&doubao_device_platform=web&aid=497858&os=&real_aid=497858&pkg_type=release_version&pc_version=0.1.0&doubao_pc_version=0.1.0&region=&sys_region=&samantha_web=1&web_platform=desktop&use-olympus-account=1'
const TOKEN_NOTE =
  '豆包 ACP 不向 Orca 透出原始 token 数，公开配额接口也只返回“按 token 折算”的点数。面板显示的是点数；要精确 token，需要 CLI/ACP 先暴露 ext.context_window_usage。'

let api: OrcaWorkerApi | null = null
let statusCache: { at: number; status: DoubaoStatus } | null = null
let usageCache: { at: number; userId: string | null; usage: DoubaoUsage } | null = null
let lastAuthUserId: string | null = null
let usageGeneration = 0
let accountChangeObserved = false
let observedAuthUserId: string | null | undefined
let authProbeStarted = 0
let authProbeApplied = 0
let usagePresentationTicket = 0
let usagePresentationQueue: Promise<void> = Promise.resolve()
let identityMonitorBusy = false
let switchSourceUserId: string | null = null
let switchInProgress = false
// Tracks whether the current/last login attempt belongs to the switch-account
// flow so manual "refresh QR" keeps switch semantics instead of degrading to a
// plain login that would immediately report the old account as signed in.
let lastFlowAfterSwitch = false
let loginProcess: ChildProcessByStdio<null, Readable, Readable> | null = null
// Tracks an in-flight login flow inherited from a previous worker instance
// (worker reload / restart while `doubao login` or post-scan settle was running).
type OrphanLoginTrack = {
  kind: 'qr' | 'starting'
  startedAt: number
  issuedAt: number | null
  loginPid: number | null
  observedSince: number
  deadPidStrikes: number
}
let orphanTrack: OrphanLoginTrack | null = null
// Set when restore found a leftover interrupted/switch idle record: the identity
// probe reconciles it against the REAL verified account instead of leaving a
// stale "后台重启中断" banner forever after login already succeeded.
let interruptedRestorePending = false
// Timestamp of the last failed/expired publish, used to heal late-settling creds.
let lastTerminalLoginAt: number | null = null
// Bounded automatic resumption budget for starting flows whose child died.
let autoResumedStartingCount = 0
let loginTimer: ReturnType<typeof setTimeout> | null = null
const loginTimers = new Set<ReturnType<typeof setTimeout>>()
let loginRunId = 0
let loginSequence = 0
let lastPublishedQrName: string | null = null
let lastQrIssuedAt: number | null = null
let authStatusInFlight: Promise<DoubaoStatus['auth']> | null = null
let authVerifyInFlight: Promise<DoubaoStatus['auth']> | null = null

function envMs(name: string, fallback: number, min = 10): number {
  const raw = Number(process.env[name])
  return Number.isFinite(raw) && raw >= min ? Math.floor(raw) : fallback
}

function loginActive(): boolean {
  return switchInProgress || (loginProcess !== null && loginProcess.exitCode === null &&
    (loginState.state === 'starting' || loginState.state === 'qr'))
}

function clearLoginTimers(): void {
  for (const timer of loginTimers) clearTimeout(timer)
  loginTimers.clear()
  if (loginTimer) { clearTimeout(loginTimer); loginTimer = null }
}

function loginTimeout(ms: number, fn: () => void): ReturnType<typeof setTimeout> {
  const timer = setTimeout(() => {
    loginTimers.delete(timer)
    fn()
  }, ms)
  loginTimers.add(timer)
  timer.unref?.()
  return timer
}

function sleepMs(ms: number): Promise<void> {
  return new Promise((resolveWait) => setTimeout(resolveWait, ms))
}
let modelRefreshGeneration = 0
let pendingModelPreference: ModelPreference | null = null
let loginState: DoubaoLoginState = { state: 'idle', message: '尚未开始登录', qrAsset: null, startedAt: null }
/** Timers/handles to release when Orca unloads the worker (deactivate). */
const disposers: Array<() => void> = []

function tail(path: string, lines: number): string[] {
  try {
    const text = readFileSync(path, 'utf8')
    return text.trimEnd().split(/\r?\n/).slice(-lines)
  } catch {
    return []
  }
}

/** Read the end of a possibly huge log without pulling megabytes into memory. */
function tailText(path: string, maxBytes = 128 * 1024): string {
  try {
    const text = readFileSync(path, 'utf8')
    return text.length > maxBytes ? text.slice(-maxBytes) : text
  } catch {
    return ''
  }
}

type Health = DoubaoStatus['health']

/**
 * Turn the bridge's own log into a verdict, so a stall shows up in Orca as a
 * warning/error card instead of a chat that silently sits on "正在发送…".
 */
function bridgeHealth(logPath: string): Health {
  const empty: Health = { state: 'ok', summary: '近 24 小时没有卡顿记录', stalls: 0, timeouts: 0, restarts: 0, last: '' }
  const text = tailText(logPath)
  if (!text.trim()) return empty
  const cutoff = Date.now() - 24 * 3600 * 1000
  let stalls = 0
  let timeouts = 0
  let restarts = 0
  let down = false
  let last = ''
  let lastAt = 0
  for (const line of text.split(/\r?\n/)) {
    if (!line.includes('WATCHDOG')) continue
    // "2026-12-02 13:46:33.908  ..."
    const stamp = /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2}):(\d{2})\.(\d{3})/.exec(line)
    if (!stamp) continue
    const at = new Date(
      Number(stamp[1]), Number(stamp[2]) - 1, Number(stamp[3]),
      Number(stamp[4]), Number(stamp[5]), Number(stamp[6]), Number(stamp[7])
    ).getTime()
    if (!Number.isFinite(at) || at < cutoff) continue
    const event = line.slice(24).trim()
    if (event.includes('no output for')) stalls++
    else if (event.includes('aborted stalled request')) timeouts++
    else if (event.includes('child exited') || event.includes('child restarted')) restarts++
    else if (event.includes('bridge down (cli keeps dying')) down = true
    else if (event.includes('bridge recovered')) down = false
    else continue
    if (at >= lastAt) {
      lastAt = at
      last = event
    }
  }
  const recent = lastAt > 0 && lastAt > Date.now() - 30 * 60 * 1000
  if (down) {
    return {
      state: 'error',
      summary: '豆包 CLI 反复启动失败，桥接已暂停自动重启；新消息会直接报错而不是一直等待。',
      stalls, timeouts, restarts, last
    }
  }
  if (timeouts > 0 && recent) {
    return {
      state: 'error',
      summary: `近 30 分钟有 ${timeouts} 次回合因无响应被中止（最近 24 小时 ${timeouts} 次）。`,
      stalls, timeouts, restarts, last
    }
  }
  if (stalls > 0 || restarts > 0) {
    return {
      state: 'warn',
      summary: `近 24 小时：卡顿告警 ${stalls} 次、超时中止 ${timeouts} 次、CLI 重启 ${restarts} 次。卡住时会先弹告警，超时自动中止本回合。`,
      stalls, timeouts, restarts, last
    }
  }
  return { ...empty, state: 'ok', summary: '近 24 小时没有卡顿记录（看门狗在正常监控）' }
}

/** Reasoning effort the panel wrote; the shim re-reads it before every prompt. */
function readEffort(path: string): { current: string; note: string } {
  let raw = ''
  try {
    raw = readFileSync(path, 'utf8').trim().toLowerCase()
  } catch {
    raw = ''
  }
  const current = (EFFORT_VALUES as readonly string[]).includes(raw) ? raw : 'auto'
  return {
    current,
    note: raw && current !== raw ? `文件里是 ${raw}，不是有效档位；已按自动处理` : current === 'auto' ? '不覆盖；新会话使用模型默认档位' : `下一轮将切换到 ${EFFORT_LABELS[current] ?? current}`
  }
}

/** Write the selected effort; the shim applies it before the next prompt without restarting Orca. */
function writeEffort(path: string, effort: string): DoubaoAction {
  const value = String(effort ?? '').trim().toLowerCase()
  if (!(EFFORT_VALUES as readonly string[]).includes(value)) {
    return { ok: false, steps: [`不是有效的思考强度档位：${effort}`] }
  }
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, `${value}\n`, 'utf8')
  return {
    ok: true,
    steps: [
      `思考强度已设为 ${EFFORT_LABELS[value] ?? value}`,
      value === 'auto' ? '不覆盖；使用模型默认档位' : '下一轮对话生效；模型不支持该档位时会退到它支持的最高档'
    ]
  }
}

/** A plugin root is ours only when its manifest says so. */
function isOwnPluginDir(dir: string): boolean {
  try {
    const manifest = JSON.parse(readFileSync(join(dir, 'orca-plugin.json'), 'utf8')) as { id?: string }
    return manifest.id === 'doubao-acp'
  } catch {
    return false
  }
}

/** The plugin's own folder: dirname of this worker file (src/worker.ts), or an installed copy. */
function pluginDir(): string {
  const candidates: string[] = []
  try {
    candidates.push(dirname(dirname(fileURLToPath(import.meta.url))))
  } catch {
    // import.meta is unavailable outside an ES module; fall through.
  }
  candidates.push(process.cwd())
  // Installed plugins live at <orca>/plugins/<key>/<content-hash> with `current`
  // as either a text pointer or a symlink.
  try {
    for (const name of readdirSync(join(ORCA_DATA_DIR, 'plugins'))) {
      const root = join(ORCA_DATA_DIR, 'plugins', name)
      let pointer = ''
      try {
        pointer = readFileSync(join(root, 'current'), 'utf8').trim()
      } catch {
        // `current` is a symlink (or missing); realpath handles the symlink case.
      }
      if (pointer) candidates.push(isAbsolute(pointer) ? pointer : join(root, pointer))
      try {
        candidates.push(realpathSync(join(root, 'current')))
      } catch {
        // No `current` entry.
      }
      candidates.push(root)
    }
  } catch {
    // No plugins folder yet.
  }
  for (const dir of candidates) {
    if (isOwnPluginDir(dir)) return dir
  }
  return candidates[0] ?? ''
}

function pluginVersion(dir = pluginDir()): string {
  try {
    const manifest = JSON.parse(readFileSync(join(dir, 'orca-plugin.json'), 'utf8')) as { version?: string }
    return typeof manifest.version === 'string' ? manifest.version : 'unknown'
  } catch {
    return 'unknown'
  }
}

/** Read-only diagnosis for the official launcher's nlink === 1 invariant.
 *  Hard-link mirrors make its updater report a misleading "runtime invalid".
 *  Inspect only regular files directly in the official runtime root. */
function runtimeHealth(root = DOUBAO_HOME): DoubaoStatus['runtime'] {
  const files = new Set([IS_WIN ? 'doubao.exe' : 'doubao', IS_WIN ? 'update.exe' : 'update'])
  try {
    for (const entry of readdirSync(root, { withFileTypes: true }).slice(0, 512)) {
      if (entry.isFile()) files.add(entry.name)
    }
  } catch {
    // The main CLI status already reports a missing runtime.
  }
  const linked: Array<{ path: string; links: number }> = []
  for (const name of files) {
    const path = join(root, name)
    try {
      const links = statSync(path).nlink
      if (links > 1) linked.push({ path, links })
    } catch {
      // A missing updater is reported by the official launcher; do not invent a
      // second diagnosis here when this plugin cannot repair vendor files.
    }
  }
  return {
    root,
    state: linked.length ? 'hardlinked' : 'ok',
    linked,
    note: linked.length
      ? '官方运行时文件存在额外硬链接；官方更新器会把它判为“运行时程序缺失或无效”。请关闭使用这些链接的会话，只删除你创建的镜像/临时链接目录，再重试官方 CLI；来源不明时请用官方安装器修复，插件不会删除外部文件。'
      : '未在官方 CLI 运行时顶层文件中发现额外硬链接。'
  }
}

async function shimDir(): Promise<string> {
  const configured = api ? ((await api.settings.get('shimDir')) ?? '') : ''
  const dir = String(configured).trim()
  if (dir.length === 0) return DEFAULT_SHIM_DIR
  if (!IS_WIN && (dir === '~' || dir.startsWith('~/'))) return join(HOME, dir.slice(2))
  return dir
}

function shimRelease(): ShimRelease | null {
  const exact = SHIM_RELEASES[`${process.platform}-${process.arch}`]
  if (exact) return exact
  // Any other win32 arch still gets the x64 build (the only Windows asset).
  return IS_WIN ? (SHIM_RELEASES['win32-x64'] ?? null) : null
}

function stripQuotes(value: string): string {
  const trimmed = value.trim()
  return /^".*"$/.test(trimmed) ? trimmed.slice(1, -1) : trimmed
}

/** Compare an override against a shim path: exact after normalisation, or same file name. */
function sameBridgePath(a: string, b: string): boolean {
  const key = (value: string): string => {
    const clean = stripQuotes(value)
    if (IS_WIN) return clean.toLowerCase()
    let normalized = resolve(clean)
    try {
      if (existsSync(normalized)) normalized = realpathSync(normalized)
    } catch {
      // Keep the resolved path.
    }
    return normalized
  }
  if (key(a) === key(b)) return true
  const nameA = basename(stripQuotes(a))
  const nameB = basename(stripQuotes(b))
  return nameA === nameB && nameA.toLowerCase() === SHIM_NAME.toLowerCase()
}

function run(file: string, args: string[], timeoutMs: number): Promise<{ ok: boolean; text: string; stdout: string }> {
  return new Promise((resolve) => {
    execFile(file, args, { encoding: 'utf8', timeout: timeoutMs, windowsHide: true }, (err, stdout, stderr) => {
      const text = `${stdout ?? ''}${stderr ?? ''}`.trim()
      resolve({ ok: !err, text, stdout: stdout ?? '' })
    })
  })
}

type AccountModel = { id: string; name: string; isDefault: boolean }
type ModelPreference = { id: string; name: string }
type AccountModelState = {
  schemaVersion: 1
  userId: string
  fingerprint: string
  selectedModelId: string
  selectedModelName: string
  models: AccountModel[]
  acpModels: {
    currentModelId: string
    availableModels: Array<{ modelId: string; name: string }>
  }
}

function accountModelsPath(dir: string): string {
  return join(dir, ACCOUNT_MODELS_NAME)
}

function readLastModelPreference(dir: string): ModelPreference | null {
  try {
    const [id = '', name = ''] = readFileSync(join(dir, 'doubao-acp-last-model.txt'), 'utf8').trim().split('\t', 2)
    return id ? { id, name: name || id } : null
  } catch {
    return null
  }
}

function readAccountModelState(dir: string): AccountModelState | null {
  try {
    const value = JSON.parse(readFileSync(accountModelsPath(dir), 'utf8')) as Partial<AccountModelState>
    if (value.schemaVersion !== 1 || !value.userId || !value.selectedModelId || !value.fingerprint || !Array.isArray(value.models)) return null
    const models = value.models.filter((item): item is AccountModel => Boolean(item && typeof item.id === 'string' && typeof item.name === 'string'))
    if (!models.some((item) => item.id === value.selectedModelId)) return null
    const selected = models.find((item) => item.id === value.selectedModelId)!
    return {
      schemaVersion: 1,
      userId: value.userId,
      fingerprint: value.fingerprint,
      selectedModelId: value.selectedModelId,
      selectedModelName: value.selectedModelName || selected.name,
      models,
      acpModels: {
        currentModelId: value.selectedModelId,
        availableModels: models.map((item) => ({ modelId: item.id, name: item.name }))
      }
    }
  } catch {
    return null
  }
}

function modelPreference(state: AccountModelState | null): ModelPreference | null {
  return state ? { id: state.selectedModelId, name: state.selectedModelName } : null
}

function writeLastModelPreference(dir: string, pref: ModelPreference): void {
  try {
    mkdirSync(dir, { recursive: true })
    const target = join(dir, 'doubao-acp-last-model.txt')
    const temporary = `${target}.tmp-${process.pid}-${Date.now()}`
    writeFileSync(temporary, `${pref.id}\t${pref.name}\n`, { encoding: 'utf8', mode: 0o600 })
    renameSync(temporary, target)
  } catch { /* best effort */ }
}

function clearAccountModelState(dir: string): void {
  try { rmSync(accountModelsPath(dir), { force: true }) } catch { /* best effort */ }
}

function modelString(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const text = value.trim()
  return text && text.length < 96 && !/[\x00-\x1f"'\\]/.test(text) ? text : null
}

function parseAccountModels(text: string): { models: AccountModel[]; currentId: string | null } {
  // The official CLI writes progress logs to stderr and prints one JSON
  // envelope on stdout: { type: "result", is_error: false, result: { type: "model_list", models: [...] } }.
  // Accept both that envelope and the older flat { models: [...] } shape.
  const trimmed = text.trim()
  const start = trimmed.indexOf('{')
  const lines = trimmed.split(/\r?\n/).map((line) => line.trim()).filter((line) => line.startsWith('{')).reverse()
  const candidatesText = [...lines, trimmed, start > 0 ? trimmed.slice(start) : ''].filter(Boolean)
  let root: Record<string, unknown> | null = null
  for (const candidate of candidatesText) {
    try {
      const parsed: unknown = JSON.parse(candidate)
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) { root = parsed as Record<string, unknown>; break }
    } catch { /* try the next slice */ }
  }
  if (!root) throw new Error('official CLI model list was not valid JSON')
  if (root.is_error === true) throw new Error('official CLI model list failed')
  const result = root.result && typeof root.result === 'object' && !Array.isArray(root.result) ? root.result as Record<string, unknown> : {}
  const data = root.data && typeof root.data === 'object' && !Array.isArray(root.data) ? root.data as Record<string, unknown> : {}
  const candidates = [result.models, root.models, data.models, data.list, root.model_list, root.data]
  const list = candidates.find(Array.isArray)
  if (!Array.isArray(list)) throw new Error('official CLI model list did not contain an array')
  const seen = new Set<string>()
  const models: AccountModel[] = []
  for (const raw of list) {
    if (!raw || typeof raw !== 'object') continue
    const item = raw as Record<string, unknown>
    const id = modelString(item.id ?? item.model_id ?? item.modelId ?? item.value)
    if (!id || seen.has(id)) continue
    const name = modelString(item.name ?? item.display_name ?? item.displayName ?? item.label ?? item.title) ?? id
    seen.add(id)
    models.push({ id, name, isDefault: item.is_default === true || item.isDefault === true || item.default === true || item.current === true })
  }
  if (!models.length) throw new Error('official CLI returned no usable models')
  const currentId = modelString(
    result.current_model_id ?? result.currentModelId ?? result.default_model_id ?? result.defaultModelId ??
    root.current_model_id ?? root.currentModelId ?? root.default_model_id ?? root.defaultModelId ??
    data.current_model_id ?? data.currentModelId ?? data.default_model_id ?? data.defaultModelId
  )
  return { models, currentId }
}

function chooseAccountModel(models: AccountModel[], currentId: string | null, preferred: ModelPreference | null): AccountModel {
  const exact = preferred && models.find((item) => item.id === preferred.id)
  if (exact) return exact
  const byName = preferred?.name ? models.find((item) => item.name.localeCompare(preferred.name, undefined, { sensitivity: 'accent' }) === 0) : undefined
  return byName ?? models.find((item) => item.id === currentId) ?? models.find((item) => item.isDefault) ??
    models.find((item) => /^(auto|automatic|\u81ea\u52a8)$/i.test(item.name)) ?? models[0]
}

function writeAccountModelState(dir: string, userId: string, parsed: ReturnType<typeof parseAccountModels>, preferred: ModelPreference | null): AccountModelState {
  const selected = chooseAccountModel(parsed.models, parsed.currentId, preferred)
  const fingerprint = createHash('sha256')
    .update(JSON.stringify({ userId, selected: selected.id, models: parsed.models.map(({ id, name }) => [id, name]) }))
    .digest('hex')
  const state: AccountModelState = {
    schemaVersion: 1,
    userId,
    fingerprint,
    selectedModelId: selected.id,
    selectedModelName: selected.name,
    models: parsed.models,
    acpModels: {
      currentModelId: selected.id,
      availableModels: parsed.models.map((item) => ({ modelId: item.id, name: item.name }))
    }
  }
  mkdirSync(dir, { recursive: true })
  const target = accountModelsPath(dir)
  const temporary = `${target}.tmp-${process.pid}-${Date.now()}`
  writeFileSync(temporary, `${JSON.stringify(state)}\n`, { encoding: 'utf8', mode: 0o600 })
  renameSync(temporary, target)
  // Keep the shim's remembered marker rebased to THIS account's real model ID
  // instead of leaving the previous account's raw model ID on disk.
  writeLastModelPreference(dir, { id: selected.id, name: selected.name })
  return state
}

async function refreshAccountModels(userId: string, generation: number, preferred = pendingModelPreference): Promise<AccountModelState | null> {
  const dir = await shimDir()
  if (!userId) {
    if (generation === modelRefreshGeneration) clearAccountModelState(dir)
    return null
  }
  const prior = readAccountModelState(dir)
  const lastPref = readLastModelPreference(dir)
  // Never leave a previous account's snapshot on disk while model list runs:
  // shims starting in this window must not serve account A's catalog to B.
  if (prior && prior.userId !== userId) clearAccountModelState(dir)
  const result = await run(DOUBAO_EXE, ['model', 'list', '--json'], 60000)
  if (generation !== modelRefreshGeneration) return null
  const auth = await readAuth(false)
  if (generation !== modelRefreshGeneration) return null
  if (auth.state !== 'ok' || auth.userId !== userId || !result.ok) {
    clearAccountModelState(dir)
    return null
  }
  try {
    const state = writeAccountModelState(
      dir,
      userId,
      parseAccountModels(result.stdout.trim() || result.text),
      preferred ?? lastPref ?? modelPreference(readAccountModelState(dir))
    )
    pendingModelPreference = null
    return state
  } catch {
    clearAccountModelState(dir)
    return null
  }
}

async function refreshModelsForObservation(observation: AuthObservation): Promise<void> {
  if (!observation.transitioned) return
  const dir = await shimDir()
  const previous = readAccountModelState(dir)
  pendingModelPreference = readLastModelPreference(dir) ?? modelPreference(previous)
  const generation = ++modelRefreshGeneration
  if (observation.verifiedUserId) await refreshAccountModels(observation.verifiedUserId, generation)
  else clearAccountModelState(dir)
}

function readAuth(verify = false): Promise<DoubaoStatus['auth']> {
  if (verify) {
    if (!authVerifyInFlight) {
      authVerifyInFlight = readAuthOnce(true).finally(() => { authVerifyInFlight = null })
    }
    return authVerifyInFlight
  }
  if (!authStatusInFlight) {
    authStatusInFlight = readAuthOnce(false).finally(() => { authStatusInFlight = null })
  }
  return authStatusInFlight
}

async function readAuthOnce(verify: boolean): Promise<DoubaoStatus['auth']> {
  if (!existsSync(DOUBAO_EXE)) return { state: 'failed', detail: `未找到 ${basename(DOUBAO_EXE)}`, userId: null }
  // Official ServiceIPC discovery budget is 30 s; a shorter exec timeout kills
  // clients mid-discovery and causes more backend respawns.
  const result = await run(DOUBAO_EXE, verify ? ['auth', 'status', '--verify'] : ['auth', 'status'], envMs('DOUBAO_ACP_AUTH_TIMEOUT_MS', 35000, 100))
  const text = result.text.replace(/\s+/g, ' ').slice(0, 600)
  const denied = /未登录|尚未登录|已退出登录|退出登录|登录凭据.*已失效|登录信息.*已失效|未找到通过验证的账号会话|登录已过期|登录状态已失效|not\s+logged\s+in|logged\s+out|expired/i.test(result.text)
  const transient = /conflict|复核|无法确认登录状态|稍后重试|服务正在停止|连接共享服务超时|共享服务|登录服务暂时不可用|设备注册服务|身份验证服务|无法连接登录服务|正被其他|进程使用|等待该进程退出|登录会话服务|登录会话初始化失败|无法建立登录会话|超时|timeout/i.test(result.text)
  const ok = result.ok && !denied && /登录成功|已通过验证|logged\s+in/i.test(result.text)
  const userId = /(?:用户\s*ID|User\s*ID)\s*[：:]\s*([0-9]+)/i.exec(result.text)?.[1] ?? null
  return {
    state: ok ? 'ok' : (!denied && transient ? 'unknown' : 'failed'),
    detail: text || (result.ok ? '无输出' : '命令执行失败'),
    userId: ok ? userId : null
  }
}

type AuthObservation = {
  verifiedUserId: string | null
  transitioned: boolean
}

function observeAuth(auth: DoubaoStatus['auth']): AuthObservation {
  // `unknown` is a transient probe failure (conflict/timeout while the shared
  // service restarts), NOT proof of logout or an account switch. Keep the last
  // known identity so transient errors never trigger quota/model churn.
  if (auth.state === 'unknown') {
    return { verifiedUserId: observedAuthUserId ?? null, transitioned: false }
  }
  const verifiedUserId = auth.state === 'ok' && auth.userId ? auth.userId : null
  const previous = observedAuthUserId
  const accountChanged = Boolean(lastAuthUserId && verifiedUserId && lastAuthUserId !== verifiedUserId)
  const transitioned = previous === undefined ? verifiedUserId === null : previous !== verifiedUserId

  if (transitioned) {
    statusCache = null
    usageCache = null
    usageGeneration++
  }
  if (accountChanged) accountChangeObserved = true
  observedAuthUserId = verifiedUserId
  if (verifiedUserId) lastAuthUserId = verifiedUserId

  if (transitioned) {
    void withdrawUsageDisplay(auth)
  }
  return { verifiedUserId, transitioned }
}

async function currentActiveAuth(verify = false) {
  // A slow CLI process may finish after a later probe observed a switch.
  for (;;) {
    const sequence = ++authProbeStarted
    const auth = await readAuth(verify)
    if (sequence < authProbeApplied) continue
    authProbeApplied = sequence
    const observation = observeAuth(auth)
    return { auth, observation, generation: usageGeneration }
  }
}

async function readBridge(shimPath: string, dbPath: string = DB): Promise<DoubaoStatus['bridge']> {
  const dir = dirname(shimPath)
  const modelState = readAccountModelState(dir)
  const pref = readLastModelPreference(dir)
  const matched = pref ? modelState?.models.find((m) => m.id === pref.id || (pref.name !== '' && m.name === pref.name)) : undefined
  const targetModelId = matched?.id ?? modelState?.selectedModelId ?? null
  const targetModelName = matched?.name ?? (modelState?.models.find((m) => m.id === targetModelId)?.name ?? null)
  const base = {
    dbPath,
    dbExists: existsSync(dbPath),
    override: null as string | null,
    active: false,
    note: '',
    targetModelId: targetModelId ?? null,
    targetModelName: targetModelName ?? null
  }
  if (!base.dbExists) return { ...base, note: '未找到 Orca 的 profile-state.db' }
  try {
    const { DatabaseSync } = await import('node:sqlite')
    const db = new DatabaseSync(dbPath, { readOnly: true })
    try {
      const row = db.prepare("select payload from profile_state_documents where domain='settings'").get() as
        | { payload: string }
        | undefined
      if (!row) return { ...base, note: 'Orca 设置记录缺失' }
      const settings = JSON.parse(row.payload) as { agentCmdOverrides?: Record<string, string> }
      const override = settings.agentCmdOverrides?.kimi ?? null
      const active = override !== null && sameBridgePath(override, shimPath)
      return {
        ...base,
        override,
        active,
        note: override === null ? 'Kimi 槽位尚未接管' : active ? '已接管 Kimi 启动位' : `Kimi 槽位指向别处：${override}`
      }
    } finally {
      db.close()
    }
  } catch (error) {
    return { ...base, note: `Could not read Orca settings: ${error instanceof Error ? error.message : String(error)}` }
  }
}

/** CLI per-account profile root: `<doubao_cli>/doubao-cli-pc-login/<uid>/db_storage.json`. */
function cliProfileRoot(): string {
  return join(dirname(dirname(DOUBAO_HOME)), 'doubao-cli-pc-login')
}

function findCliStoragePath(userId: string | null): string | null {
  const root = cliProfileRoot()
  if (userId && /^[0-9]{1,32}$/.test(userId)) return join(root, userId, 'db_storage.json')
  try {
    let best: { path: string; mtime: number } | null = null
    for (const entry of readdirSync(root, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue
      const candidate = join(root, entry.name, 'db_storage.json')
      try {
        const stat = statSync(candidate)
        if (!stat.isFile()) continue
        if (!best || stat.mtimeMs > best.mtime) best = { path: candidate, mtime: stat.mtimeMs }
      } catch { /* profile has no storage file */ }
    }
    return best?.path ?? null
  } catch {
    return null
  }
}

type CliStorageDoc = { doc: Record<string, unknown>; values: Record<string, unknown> }

function parseCliStorage(path: string): CliStorageDoc | null {
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as unknown
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
    const doc = parsed as Record<string, unknown>
    const raw = doc.values
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
    return { doc, values: raw as Record<string, unknown> }
  } catch {
    return null
  }
}

function cliStorageSessionIds(values: Record<string, unknown>): Set<string> {
  const ids = new Set<string>()
  for (const key of Object.keys(values)) {
    if (key.startsWith('acp:session:')) ids.add(key.slice('acp:session:'.length))
  }
  return ids
}

function cliStorageOrphanChoiceKeys(values: Record<string, unknown>, sessions: Set<string>): string[] {
  return Object.keys(values).filter(
    (key) => key.startsWith('acp:choices:') && !sessions.has(key.slice('acp:choices:'.length))
  )
}

/** Latest receipt timestamp (ms) stored in an `acp:mutation-turn:*` value, which
 *  the CLI double-encodes as JSON strings. Returns 0 for empty receipts. */
function cliTurnTimestamp(value: unknown): number {
  let current: unknown = value
  for (let round = 0; round < 4 && typeof current === 'string'; round++) {
    try {
      current = JSON.parse(current)
    } catch {
      return 0
    }
  }
  if (!current || typeof current !== 'object') return 0
  const receipts = (current as { receipts?: unknown }).receipts
  if (!Array.isArray(receipts)) return 0
  let latest = 0
  for (const receipt of receipts) {
    if (!receipt || typeof receipt !== 'object') continue
    const at = (receipt as { at?: unknown }).at
    if (typeof at === 'number' && Number.isFinite(at) && at > latest) latest = at
  }
  return latest
}

/** The CLI writes db_storage.json with Go's encoding/json, which also escapes
 *  `<`, `>` and `&`; count those bytes so the 4 MiB cap estimate matches. */
function goEncodedBytes(text: string): number {
  return Buffer.byteLength(
    text.replace(/&/g, '\\u0026').replace(/</g, '\\u003c').replace(/>/g, '\\u003e')
  )
}

function analyzeCliStorage(path: string | null): DoubaoStatus['storage'] {
  const base = {
    path: path ?? '',
    exists: false,
    bytes: 0,
    limitBytes: CLI_STORAGE_LIMIT,
    state: 'ok' as const,
    keys: 0,
    orphanChoices: 0,
    turnRecords: 0
  }
  if (!path || !existsSync(path)) return { ...base, note: path ? '未找到 CLI 本地存储文件' : '未找到 CLI 账号存储目录' }
  let bytes = 0
  try {
    bytes = statSync(path).size
  } catch {
    return { ...base, note: '无法读取 CLI 本地存储信息' }
  }
  const parsed = parseCliStorage(path)
  const values = parsed?.values ?? {}
  const sessions = cliStorageSessionIds(values)
  const keys = parsed ? Object.keys(values).length : 0
  const orphanChoices = parsed ? cliStorageOrphanChoiceKeys(values, sessions).length : 0
  const turnRecords = parsed ? Object.keys(values).filter((key) => key.startsWith('acp:mutation-turn:')).length : 0
  const state: 'ok' | 'warn' | 'full' =
    bytes >= CLI_STORAGE_LIMIT - CLI_STORAGE_FULL_MARGIN ? 'full' : bytes >= CLI_STORAGE_WARN ? 'warn' : 'ok'
  const percent = Math.round((bytes / CLI_STORAGE_LIMIT) * 100)
  const note = !parsed
    ? 'CLI 本地存储无法解析，暂不能评估空间占用'
    : state === 'full'
      ? `CLI 本地存储接近或已达 4 MB 上限（${percent}%），新建 Kimi 会话会报 invalid argument；请立即清理旧存储记录。`
      : state === 'warn'
        ? `CLI 本地存储已用 ${percent}%，接近 4 MB 上限；建议清理旧存储记录。`
        : `CLI 本地存储已用 ${percent}%。`
  return { path, exists: true, bytes, limitBytes: CLI_STORAGE_LIMIT, state, keys, orphanChoices, turnRecords, note }
}

function backupStamp(now = new Date()): string {
  const pad = (value: number) => String(value).padStart(2, '0')
  return `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`
}

/** Back up db_storage.json and prune orphan acp:choices:* plus the oldest
 *  acp:mutation-turn:* receipts until the file fits the repair target. Only
 *  replay receipts for old turns are dropped; session metadata is kept. */
function repairCliStorage(path: string, targetBytes: number = CLI_STORAGE_REPAIR_TARGET): DoubaoAction {
  if (!existsSync(path)) return { ok: false, steps: [`未找到 CLI 本地存储：${path}`] }
  const parsed = parseCliStorage(path)
  if (!parsed) return { ok: false, steps: [`CLI 本地存储无法解析，未做修改：${path}`] }
  let before = 0
  let mode = 0o600
  try {
    const stat = statSync(path)
    before = stat.size
    mode = stat.mode & 0o777
  } catch (error) {
    return { ok: false, steps: [`无法读取 CLI 本地存储信息：${error instanceof Error ? error.message : String(error)}`] }
  }
  const sessions = cliStorageSessionIds(parsed.values)
  const orphanChoices = cliStorageOrphanChoiceKeys(parsed.values, sessions)
  const next: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(parsed.values)) next[key] = value
  for (const key of orphanChoices) delete next[key]
  const droppedChoices = orphanChoices.length
  const serialize = () => JSON.stringify({ ...parsed.doc, values: next })
  if (before <= CLI_STORAGE_WARN && droppedChoices === 0) {
    return {
      ok: true,
      steps: [`CLI 本地存储状态正常（${before} 字节），无需清理。`],
      data: { path, backup: null, bytesBefore: before, bytesAfter: before, droppedChoices: 0, droppedTurns: 0 }
    }
  }
  const turnKeys = Object.keys(next)
    .filter((key) => key.startsWith('acp:mutation-turn:'))
    .map((key) => ({ key, at: cliTurnTimestamp(next[key]) }))
    .sort((a, b) => a.at - b.at)
  let droppedTurns = 0
  let estimated = goEncodedBytes(serialize())
  for (const item of turnKeys) {
    if (estimated <= targetBytes) break
    const entry = `${JSON.stringify(item.key)}:${JSON.stringify(next[item.key])},`
    estimated -= goEncodedBytes(entry)
    delete next[item.key]
    droppedTurns++
  }
  // Dropping all turn receipts may not be enough on its own; never loop further.
  const stamp = backupStamp()
  let backup = `${path}.bak-agent-${stamp}`
  for (let n = 1; existsSync(backup); n++) backup = `${path}.bak-agent-${stamp}-${n}`
  try {
    copyFileSync(path, backup)
  } catch (error) {
    return { ok: false, steps: [`备份 CLI 本地存储失败，未做修改：${error instanceof Error ? error.message : String(error)}`] }
  }
  const text = serialize()
  const tmp = `${path}.tmp-agent-${process.pid}-${Date.now()}`
  try {
    writeFileSync(tmp, text, { encoding: 'utf8', mode })
    renameSync(tmp, path)
  } catch (error) {
    try { rmSync(tmp, { force: true }) } catch { /* best effort */ }
    return { ok: false, steps: [`已备份到 ${backup}`, `写入清理结果失败：${error instanceof Error ? error.message : String(error)}`] }
  }
  let after = Buffer.byteLength(text)
  try { after = statSync(path).size } catch { /* keep serialized size */ }
  const steps = [
    `已备份 CLI 本地存储：${backup}（${before} 字节）`,
    `清理孤立 choices ${droppedChoices} 条、最旧会话轮次回执 ${droppedTurns} 条`,
    `存储大小 ${before} → ${after} 字节（上限 ${CLI_STORAGE_LIMIT}）`,
    '如 Kimi 会话仍报 invalid argument，请重启 Orca 后再试。'
  ]
  return {
    ok: true,
    steps,
    data: { path, backup, bytesBefore: before, bytesAfter: after, droppedChoices, droppedTurns }
  }
}

async function buildStatus(force = false): Promise<DoubaoStatus> {
  if (!force && statusCache && Date.now() - statusCache.at < 30000) return statusCache.status
  const dir = pluginDir()
  const shim = join(await shimDir(), SHIM_NAME)
  const shimLog = join(dirname(shim), 'logs', 'shim.log')
  const effortPath = join(dirname(shim), EFFORT_NAME)

  const cliExists = existsSync(DOUBAO_EXE)
  // Local check, not --verify: the online verify call occasionally answers
  // `conflict` when another process checks at the same time.
  const authProbe = await currentActiveAuth(false)
  const auth = authProbe.auth
  if (loginActive()) {
    // Never run model list / extra probes against the CLI mid-login: the
    // official login flow owns the service during account switching.
  } else if (authProbe.observation.transitioned) {
    await refreshModelsForObservation(authProbe.observation)
  } else if (authProbe.observation.verifiedUserId) {
    const saved = readAccountModelState(await shimDir())
    if (force || saved?.userId !== authProbe.observation.verifiedUserId) {
      const generation = ++modelRefreshGeneration
      await refreshAccountModels(authProbe.observation.verifiedUserId, generation)
    }
  }
  if (authProbe.observation.transitioned && authProbe.observation.verifiedUserId && !loginActive()) {
    void pushUsageStatus(true).catch(() => undefined)
  }

  const shimExists = existsSync(shim)
  let bytes = 0
  if (shimExists) {
    try {
      bytes = statSync(shim).size
    } catch {
      bytes = 0
    }
  }
  const effort = readEffort(effortPath)

  const built: DoubaoStatus = {
    checkedAt: Date.now(),
    env: {
      cwd: process.cwd(),
      node: process.version,
      platform: process.platform,
      arch: process.arch,
      pluginVersion: pluginVersion(dir),
      pluginDir: dir,
      shimDir: dirname(shim)
    },
    cli: { path: DOUBAO_EXE, exists: cliExists },
    runtime: runtimeHealth(),
    auth,
    shim: { path: shim, exists: shimExists, bytes, bundled: existsSync(join(dir, SHIM_ASSET)) },
    bridge: await readBridge(shim),
    effort: { current: effort.current, path: effortPath, note: effort.note },
    shimLog: { path: shimLog, exists: existsSync(shimLog), tail: tail(shimLog, 6) },
    health: bridgeHealth(shimLog),
    storage: analyzeCliStorage(findCliStoragePath(auth.userId ?? observedAuthUserId ?? null))
  }
  statusCache = { at: Date.now(), status: built }
  return built
}

function amount(value: unknown): number {
  const n = Number(String(value ?? '').replace(/[^0-9.-]/g, ''))
  return Number.isFinite(n) ? n : 0
}

/** Local calendar date, so the chart's day boundaries match the person's clock. */
function dayKey(at: number): string {
  const d = new Date(at)
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}

function compact(value: number): string {
  if (value >= 10000) return `${(value / 10000).toFixed(1)}w`
  if (value >= 1000) return `${(value / 1000).toFixed(1)}k`
  return String(Math.round(value * 10) / 10)
}

function emptyUsage(error: string, state: DoubaoUsage['state'] = 'failed'): DoubaoUsage {
  return {
    checkedAt: Date.now(),
    ok: false,
    state,
    error,
    officialUrl: USAGE_OFFICIAL_URL,
    officialPath: USAGE_OFFICIAL_PATH,
    quota: {
      remaining: 0,
      packageRemaining: 0,
      giftRemaining: 0,
      packageTotal: 0,
      packageUsed: 0,
      packageUsedPercent: 0,
      plan: '',
      resetAt: null,
      buckets: []
    },
    spend: { points: 0, entries: 0, from: null, to: null, hasMore: false, today: 0, todayByModel: [], daily: [], peak: 0, recent: [], byModel: [], bySource: [] },
    tokenNote: TOKEN_NOTE
  }
}

async function postUsage(path: string, body: unknown, cookie: string): Promise<any> {
  const response = await fetch(`${USAGE_BASE}${path}${USAGE_QUERY}`, {
    method: 'POST',
    headers: { cookie, 'content-type': 'application/json', 'user-agent': 'Mozilla/5.0' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(15000)
  })
  if (!response.ok) throw new Error(`HTTP ${response.status} from ${path}`)
  const json = (await response.json()) as { code?: number; message?: string; msg?: string; data?: any }
  if (json.code !== 0) {
    const text = `${json.message || json.msg || ''}`
    if (/login invalid|not login|未登录|登录.*(失效|过期)|code 8\b/i.test(`${text} ${json.code}`)) {
      let written = '未知'
      try {
        written = statSync(USAGE_COOKIE).mtime.toLocaleString('zh-CN')
      } catch {
        written = '未知'
      }
      throw new Error(`usage_auth_expired: 豆包网页授权已失效（${text || `code ${json.code}`}；本地文件写于 ${written}）`)
    }
    throw new Error(`code ${json.code ?? '?'}: ${text || '请求失败'}`)
  }
  return json.data
}

type UsageBinding = { schema: 1; cliUserId: string; cookieSha256: string }

function readUsageBinding(): UsageBinding | null {
  try {
    const value = JSON.parse(readFileSync(USAGE_BINDING, 'utf8')) as Partial<UsageBinding>
    if (value.schema !== 1 || !/^\d+$/.test(value.cliUserId ?? '') || !/^[0-9a-f]{64}$/.test(value.cookieSha256 ?? '')) return null
    return value as UsageBinding
  } catch {
    return null
  }
}

function writeUsageBinding(cliUserId: string, cookieSha256: string): void {
  const tmp = `${USAGE_BINDING}.tmp-${process.pid}`
  mkdirSync(dirname(USAGE_BINDING), { recursive: true })
  writeFileSync(tmp, `${JSON.stringify({ schema: 1, cliUserId, cookieSha256 })}\n`, 'utf8')
  renameSync(tmp, USAGE_BINDING)
}

function overviewUserId(overview: any): string | null {
  const candidates = [
    overview?.user_id,
    overview?.user?.user_id,
    overview?.account?.user_id,
    overview?.current_user?.user_id
  ]
  for (const value of candidates) {
    const text = String(value ?? '')
    if (/^\d+$/.test(text)) return text
  }
  return null
}

const ACCOUNT_INFO_URL =
  'https://accounts.doubao.com/passport/account/info/v2/?aid=497858&device_platform=web&account_sdk_source=web&language=zh'

/**
 * The quota overview/timeline payloads do NOT contain the account's user_id.
 * Verify cookie ownership against Doubao's official account-info endpoint and
 * read ONLY `user_id` — never log, store or return any other profile field.
 */
async function cookieAccountId(cookie: string): Promise<{ userId: string | null; error?: string; expired?: boolean }> {
  try {
    const response = await fetch(ACCOUNT_INFO_URL, {
      method: 'GET',
      headers: {
        cookie,
        'user-agent': 'Mozilla/5.0',
        referer: 'https://www.doubao.com/',
        origin: 'https://www.doubao.com'
      },
      signal: AbortSignal.timeout(15000)
    })
    if (!response.ok) return { userId: null, error: `账号身份接口返回 HTTP ${response.status}` }
    const json = (await response.json()) as {
      message?: string
      error_code?: number
      data?: { user_id?: unknown; user_id_str?: unknown } | null
    }
    const raw = json?.data?.user_id_str ?? json?.data?.user_id
    const userId = raw === undefined || raw === null ? '' : String(raw).trim()
    if (/^\d+$/.test(userId)) return { userId }
    if (json?.message === 'success' && !json?.error_code) {
      return { userId: null, error: '账号身份接口未返回可核对的用户 ID', expired: true }
    }
    return { userId: null, error: `Cookie 未处于已登录状态（${json?.message || `code ${json?.error_code ?? '?'}`}）`, expired: true }
  } catch (error) {
    return { userId: null, error: `账号身份核对失败：${error instanceof Error ? error.message : String(error)}` }
  }
}

function normalizeCookieInput(raw: string): string {
  let text = raw.trim()
  if (/[\r\n]/.test(text)) {
    const line = text.split(/\r?\n/).map((item) => item.trim()).find((item) => /^cookie\s*:/i.test(item))
    if (line) text = line.replace(/^cookie\s*:/i, '').trim()
  }
  if (/^cookie\s*:/i.test(text)) text = text.replace(/^cookie\s*:/i, '').trim()
  return text.replace(/^"|"$/g, '').trim()
}

/** Explicit user action: bind a pasted web Cookie to the current CLI account. */
async function setUsageCookie(rawCookie: string): Promise<DoubaoUsage> {
  const cookie = normalizeCookieInput(typeof rawCookie === 'string' ? rawCookie : '')
  if (!cookie || cookie.length > 32768 || /[\r\n]/.test(cookie) || !cookie.includes('=')) {
    return emptyUsage('请输入有效的 Cookie 字符串（形如 sessionid=...，不要包含换行或其他请求头）。Cookie 未写入。', 'unavailable')
  }
  const { auth } = await currentActiveAuth(false)
  if (auth.state !== 'ok' || !auth.userId) {
    return emptyUsage(
      auth.state === 'failed'
        ? '豆包 CLI 尚未登录，请先登录 CLI 后再绑定网页额度 Cookie；Cookie 未写入。'
        : `暂时无法确认 CLI 当前账号（${auth.detail}），为避免绑定错账号未写入 Cookie。请稍后重试。`,
      auth.state === 'failed' ? 'unauthorized' : 'unavailable'
    )
  }
  const check = await cookieAccountId(cookie)
  if (!check.userId || check.userId !== auth.userId) {
    return emptyUsage(
      check.userId
        ? `该 Cookie 属于账号 ${check.userId}，与当前 CLI 用户 ${auth.userId} 不一致，已拒绝保存以避免跨号串显。请在浏览器登录与当前 CLI 相同的豆包账号后复制 Cookie。`
        : `该 Cookie 未能通过豆包官方账号核对（${check.error ?? '已失效'}），未保存。请确认浏览器已登录豆包网页后重新复制完整 Cookie。`,
      'unavailable'
    )
  }
  const cookieSha256 = createHash('sha256').update(cookie).digest('hex')
  mkdirSync(dirname(USAGE_COOKIE), { recursive: true })
  const tmp = `${USAGE_COOKIE}.tmp-${process.pid}-${Date.now()}`
  writeFileSync(tmp, `${cookie}\n`, { encoding: 'utf8', mode: 0o600 })
  renameSync(tmp, USAGE_COOKIE)
  writeUsageBinding(auth.userId, cookieSha256)
  archiveUsageCookieForUser(auth.userId, cookie)
  usageCache = null
  accountChangeObserved = false
  usageGeneration++
  return pushUsageStatus(true)
}

function staleUsage(): DoubaoUsage {
  return emptyUsage(
    `额度查询期间 CLI 账号发生了变化，已丢弃旧请求结果；旧账号数据没有写入缓存。请在新账号登录稳定后点“重试”。${USAGE_OFFICIAL_PATH}。`,
    'unavailable'
  )
}

function unavailableForAuth(auth: DoubaoStatus['auth'], reason?: string): DoubaoUsage {
  if (reason) return emptyUsage(reason, 'unavailable')
  if (auth.state === 'ok' && auth.userId) {
    return emptyUsage('CLI 账号已变化，旧账号额度已撤下，正在核对额度授权。', 'unavailable')
  }
  if (auth.state === 'ok' && !auth.userId) {
    return emptyUsage(
      `官方 CLI 表示已登录，但没有返回可核对的用户 ID；为避免跨号显示，旧账号额度已撤下。请刷新身份后重试，或使用官方入口：${USAGE_OFFICIAL_PATH}。`,
      'unavailable'
    )
  }
  if (auth.state === 'failed') {
    return emptyUsage(`豆包 CLI 尚未登录，旧账号额度已撤下。请先完成登录；${USAGE_OFFICIAL_PATH}。`, 'unauthorized')
  }
  return emptyUsage(`暂时无法确认豆包 CLI 登录身份，旧账号额度已撤下：${auth.detail}`, 'unavailable')
}

function queueUsagePresentation(usage: DoubaoUsage, ticket: number): Promise<void> {
  usagePresentationQueue = usagePresentationQueue
    .catch(() => undefined)
    .then(async () => {
      if (!api || ticket !== usagePresentationTicket) return
      const text = usage.ok ? `豆包 ${compact(usage.quota.remaining)}` : '豆包 —'
      const tone = usage.ok ? (usage.quota.packageUsedPercent >= 95 ? 'danger' : usage.quota.packageUsedPercent >= 80 ? 'warning' : 'success') : 'neutral'
      const tooltip = usage.ok
        ? `豆包额度：剩余 ${usage.quota.remaining.toLocaleString()}（${usage.quota.plan}）；套餐 ${usage.quota.packageUsed.toLocaleString()}/${usage.quota.packageTotal.toLocaleString()}（已用 ${Math.round(usage.quota.packageUsedPercent)}%）；赠送剩余 ${usage.quota.giftRemaining.toLocaleString()}；今日 ${usage.spend.today.toFixed(2)} 点`
        : `豆包额度不可用：${usage.error ?? '未知错误'}`
      await api.host.call('statusBar.update', { id: 'doubao-quota', text, tone, tooltip }).catch(() => undefined)
      if (!api || ticket !== usagePresentationTicket) return
      try {
        api.panels.post('doubao.usageChanged', usage)
      } catch {
        // The panel may be closed; the status bar update is still useful.
      }
    })
  return usagePresentationQueue
}

async function withdrawUsageDisplay(auth: DoubaoStatus['auth'], reason?: string): Promise<DoubaoUsage> {
  usageCache = null
  const usage = unavailableForAuth(auth, reason)
  const ticket = ++usagePresentationTicket
  await queueUsagePresentation(usage, ticket)
  return usage
}

/** Read the quota pool and recent point-consuming entries. */
async function buildUsage(force = false, probe?: Awaited<ReturnType<typeof currentActiveAuth>>): Promise<DoubaoUsage> {
  const initialAuth = probe ?? await currentActiveAuth(false)
  const auth = initialAuth.auth
  if (auth.state !== 'ok') {
    const state: DoubaoUsage['state'] = auth.state === 'failed' ? 'unauthorized' : 'failed'
    return emptyUsage(
      auth.state === 'failed'
        ? `豆包 CLI 尚未登录。请先使用面板里的“登录 CLI”；${USAGE_OFFICIAL_PATH}。`
        : `暂时无法确认豆包 CLI 登录状态：${auth.detail}`,
      state
    )
  }
  if (!auth.userId) {
    return emptyUsage(
      `官方 CLI 表示已登录，但没有返回可核对的用户 ID；为避免跨号显示，插件不会调用旧网页授权。请先点“刷新”重试 CLI 校验；仍无 ID 时请使用官方入口：${USAGE_OFFICIAL_PATH}。`,
      'unavailable'
    )
  }
  let cookie = ''
  try {
    cookie = readFileSync(USAGE_COOKIE, 'utf8').trim()
  } catch {
    cookie = ''
  }
  const binding = readUsageBinding()
  let fromVault = false
  if (!cookie && !binding) {
    const vaultCookie = readVaultCookieForUser(auth.userId)
    if (vaultCookie) {
      cookie = vaultCookie
      fromVault = true
    }
  }
  if (!cookie) {
    const usage = emptyUsage(
      '官方 CLI 暂未开放免 Cookie 的额度接口，但不配置 Cookie 也可以直接看额度：点击下方「在官方页面查看额度」即可在已登录的豆包网页或客户端中查看当前账号额度（打开后请核对网页账号与上方当前用户 ID 一致），无需复制或验证 Cookie。如需面板内直接显示额度数字，可展开下方「可选：面板内自动显示额度」按需配置一次。',
      'unavailable'
    )
    usageCache = null
    return usage
  }

  if (!fromVault && binding && binding.cliUserId !== auth.userId) {
    // Cross-account switch: try THIS account's own previously verified cookie slot.
    const vaultCookie = readVaultCookieForUser(auth.userId)
    if (vaultCookie) {
      cookie = vaultCookie
      fromVault = true
    } else {
      usageCache = null
      return emptyUsage(
        '当前 CLI 已切换到另一个已验证 CLI 账号，旧账号的面板额度绑定不会跨号套用。无需粘贴或验证 Cookie：直接点击下方「在官方页面查看额度」即可查看当前账号额度（请核对网页账号与上方当前用户 ID 一致）。若当前账号之前已配置过面板额度，会自动恢复显示。',
        'unavailable'
      )
    }
  }
  const effectiveSha = createHash('sha256').update(cookie).digest('hex')
  if (!fromVault && binding && binding.cookieSha256 !== effectiveSha) {
    usageCache = null
    return emptyUsage(
      '面板内旧额度授权文件指纹已变化，为避免串号不会跨号复用，已停止套用旧额度。无需重新验证 Cookie：直接点击下方「在官方页面查看额度」即可查看当前账号额度。',
      'unavailable'
    )
  }
  if (!binding && accountChangeObserved) {
    // The cookie is unbound, so verify its owner via passport below instead of
    // relying on an in-memory heuristic that blocks recovery after a switch.
  }

  if (!force && binding && usageCache && usageCache.userId === auth.userId &&
      Date.now() - usageCache.at < 5 * 60 * 1000) return usageCache.usage
  // A newer refresh supersedes even a same-user response still in flight.
  usageCache = null
  const requestGeneration = ++usageGeneration
  const requestUserId = auth.userId

  try {
    const cookieCheck = await cookieAccountId(cookie)
    if (requestGeneration !== usageGeneration) return staleUsage()
    if (!cookieCheck.userId) {
      usageCache = null
      return emptyUsage(
        `面板内旧授权已失效或暂时无法核对其所属账号（${cookieCheck.error ?? '未知原因'}），旧额度已撤下。无需重新粘贴 Cookie：直接点击下方「在官方页面查看额度」即可查看当前账号额度。`,
        'unavailable'
      )
    }
    if (cookieCheck.userId !== requestUserId) {
      usageCache = null
      return emptyUsage(
        `面板内旧绑定授权属于用户 ${cookieCheck.userId}，与当前已验证 CLI 用户 ${requestUserId} 不一致（旧账号额度不会混显）。无需重新复制 Cookie 验证：直接点击下方「在官方页面查看额度」即可查看当前账号额度。`,
        'unavailable'
      )
    }
    archiveUsageCookieForUser(requestUserId, cookie)
    const overview = await postUsage('/alice/commerce/sale/subscription/overview/', {}, cookie)
    if (requestGeneration !== usageGeneration) return staleUsage()
    const overviewId = overviewUserId(overview)
    if (overviewId && overviewId !== requestUserId) {
      usageCache = null
      return emptyUsage(
        `额度接口返回的用户 ${overviewId} 与当前已验证 CLI 用户 ${requestUserId} 不一致（另一个已验证 CLI 账号），旧账号响应已丢弃且不会跨号复用。`,
        'unavailable'
      )
    }
    const timelineEntries: any[] = []
    let cursor: string | null = null
    let timeline: any = null
    for (let page = 0; page < 6; page++) {
      if (usageGeneration !== requestGeneration) return staleUsage()
      const body: Record<string, unknown> = { category: 7, page_size: 50 }
      if (cursor) body.cursor = cursor
      timeline = await postUsage('/alice/commerce/usage/timeline/', body, cookie)
      const batch = Array.isArray(timeline?.entries) ? timeline.entries : []
      timelineEntries.push(...batch)
      cursor = typeof timeline?.next_cursor === 'string' && timeline.next_cursor ? timeline.next_cursor : null
      if (!timeline?.has_more || !cursor || batch.length === 0) break
    }
    const q = overview?.quota_balance_overview ?? {}
    const summaries = Array.isArray(q.summaries) ? q.summaries : []
    const topItems = Array.isArray(q.top_items) ? q.top_items : []
    // Some accounts (personal subscription / standard plan) leave quota_balance_overview
    // empty and send quotas as package_entitlement_groups[].entitlements[] instead.
    const pkgEntitlements: any[] = []
    for (const group of Array.isArray(overview?.package_entitlement_groups) ? overview.package_entitlement_groups : []) {
      for (const item of Array.isArray(group?.entitlements) ? group.entitlements : []) pkgEntitlements.push(item)
    }
    if (topItems.length === 0) {
      for (const item of pkgEntitlements) {
        topItems.push({
          display_name: item?.display?.title ?? item?.display?.product_name ?? '套餐',
          total_amount: item?.total_amount,
          used_amount: item?.used_amount,
          used_percent: item?.total_used_percent,
          end_time: item?.end_time
        })
      }
    }
    if (summaries.length === 0) {
      for (const item of pkgEntitlements) {
        const total = amount(item?.total_amount)
        const used = amount(item?.used_amount)
        summaries.push({
          category: item?.is_gift ? 3 : 1,
          remaining_amount: String(Math.max(0, total - used)),
          title: String(item?.display?.title ?? '套餐')
        })
      }
    }
    type QuotaBucket = { name: string; total: number; used: number; percent: number; endAt: number | null }
    const buckets: QuotaBucket[] = topItems.map((item: any) => ({
      name: String(item.display_name ?? item.title ?? 'Quota'),
      total: amount(item.total_amount),
      used: amount(item.used_amount),
      percent: Number(item.used_percent) || 0,
      endAt: Number(item.end_time) || null
    }))
    const packageBucket: QuotaBucket | null =
      buckets.find((b: QuotaBucket) => b.name.includes('标准套餐')) ??
      buckets.reduce((best: QuotaBucket | null, b: QuotaBucket) => (!best || b.total > best.total ? b : best), null)
    const packageRemaining = summaries
      .filter((s: any) => Number(s.category) === 1)
      .reduce((sum: number, s: any) => sum + amount(s.remaining_amount), 0)
    const giftRemaining = summaries
      .filter((s: any) => Number(s.category) === 3)
      .reduce((sum: number, s: any) => sum + amount(s.remaining_amount), 0)
    const entries = timelineEntries
      .map((entry: any) => entry?.usage)
      .filter(Boolean)
      .map((usage: any) => ({
        name: String(usage.display_name ?? ''),
        model: String(usage.model_display_name ?? '—'),
        source: String(usage.quota_source?.display_name ?? '—'),
        points: amount(usage.quota_source?.display_text),
        at: Number(usage.occurred_at_ms) || 0
      }))
    const byModelMap = new Map<string, number>()
    const bySourceMap = new Map<string, number>()
    for (const entry of entries) {
      byModelMap.set(entry.model, (byModelMap.get(entry.model) ?? 0) + entry.points)
      bySourceMap.set(entry.source, (bySourceMap.get(entry.source) ?? 0) + entry.points)
    }
    const dayStart = new Date()
    dayStart.setHours(0, 0, 0, 0)
    const todayEntries = entries.filter((entry: { at: number }) => entry.at >= dayStart.getTime())
    const today = todayEntries.reduce((sum: number, entry: { points: number }) => sum + entry.points, 0)
    const todayByModelMap = new Map<string, number>()
    for (const entry of todayEntries) {
      todayByModelMap.set(entry.model, (todayByModelMap.get(entry.model) ?? 0) + entry.points)
    }
    const dailyMap = new Map<string, number>()
    for (const entry of entries) {
      if (entry.at <= 0) continue
      const key = dayKey(entry.at)
      dailyMap.set(key, (dailyMap.get(key) ?? 0) + entry.points)
    }
    const daily: Array<{ date: string; points: number }> = []
    for (let offset = 29; offset >= 0; offset--) {
      const d = new Date(dayStart)
      d.setDate(dayStart.getDate() - offset)
      const key = dayKey(d.getTime())
      daily.push({ date: key, points: dailyMap.get(key) ?? 0 })
    }
    const peak = daily.reduce((max: number, day: { points: number }) => Math.max(max, day.points), 0)
    const recent = [...entries]
      .filter((entry: { at: number }) => entry.at > 0)
      .sort((a: { at: number }, b: { at: number }) => b.at - a.at)
      .slice(0, 80)
      .map((entry: { at: number; model: string; points: number }) => ({ at: entry.at, model: entry.model, points: entry.points }))
    const usage: DoubaoUsage = {
      checkedAt: Date.now(),
      ok: true,
      state: buckets.length === 0 && summaries.length === 0 ? 'empty' : 'success',
      officialUrl: USAGE_OFFICIAL_URL,
      officialPath: USAGE_OFFICIAL_PATH,
      quota: {
        // Accounts without total_remaining_amount report quota per package instead.
        remaining: amount(q.total_remaining_amount) || packageRemaining + giftRemaining,
        packageRemaining,
        giftRemaining,
        packageTotal: packageBucket?.total ?? 0,
        packageUsed: packageBucket?.used ?? 0,
        packageUsedPercent: packageBucket?.percent ?? 0,
        plan: String(overview?.current_subscription?.display?.short_name ?? ''),
        resetAt: packageBucket?.endAt ?? null,
        buckets
      },
      spend: {
        points: entries.reduce((sum: number, entry: { points: number }) => sum + entry.points, 0),
        entries: entries.length,
        from: entries.length ? Math.min(...entries.map((entry: { at: number }) => entry.at)) : null,
        to: entries.length ? Math.max(...entries.map((entry: { at: number }) => entry.at)) : null,
        hasMore: Boolean(timeline?.has_more),
        today,
        todayByModel: [...todayByModelMap.entries()]
          .map(([name, points]) => ({ name, points }))
          .sort((a, b) => b.points - a.points),
        daily,
        peak,
        recent,
        byModel: [...byModelMap.entries()]
          .map(([name, points]) => ({ name, points }))
          .sort((a, b) => b.points - a.points),
        bySource: [...bySourceMap.entries()]
          .map(([name, points]) => ({ name, points }))
          .sort((a, b) => b.points - a.points)
      },
      tokenNote: TOKEN_NOTE
    }
    const finalProbe = await currentActiveAuth(false)
    if (api && finalProbe.observation.transitioned && finalProbe.observation.verifiedUserId) {
      void pushUsageStatus(true).catch(() => undefined)
    }
    const finalAuth = finalProbe.auth
    if (
      usageGeneration !== requestGeneration ||
      finalAuth.state !== 'ok' ||
      !requestUserId ||
      finalAuth.userId !== requestUserId
    ) return staleUsage()
    if (fromVault) {
      // Vault cookie was verified for this exact userId via passport + overview;
      // primary doubao-cookie.txt may belong to another account, so never
      // compare against or overwrite the primary file/binding.
      if (readVaultCookieForUser(requestUserId) !== cookie) {
        usageCache = null
        return staleUsage()
      }
    } else {
      let diskCookie = ''
      try { diskCookie = readFileSync(USAGE_COOKIE, 'utf8').trim() } catch { diskCookie = '' }
      if (diskCookie !== cookie) {
        usageCache = null
        return staleUsage()
      }
      if (!binding) writeUsageBinding(requestUserId, createHash('sha256').update(cookie).digest('hex'))
    }
    accountChangeObserved = false
    usageCache = { at: Date.now(), userId: requestUserId, usage }
    return usage
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error)
    const state: DoubaoUsage['state'] = detail.startsWith('usage_auth_expired:') ? 'expired' : 'failed'
    const usage = emptyUsage(
      state === 'expired'
        ? `${detail.replace(/^usage_auth_expired:\s*/, '')}。请重新登录后通过官方入口确认：${USAGE_OFFICIAL_PATH}。`
        : `额度查询请求失败：${detail}。可改用官方入口：${USAGE_OFFICIAL_PATH}。`,
      state
    )
    // Failures are cached for a minute only, so a refreshed Cookie shows up soon.
    if (requestGeneration !== usageGeneration) return staleUsage()
    usageCache = { at: Date.now() - 4 * 60 * 1000, userId: auth.userId, usage }
    return usage
  }
}

async function pushUsageStatus(force = false): Promise<DoubaoUsage> {
  const probe = await currentActiveAuth(false)
  if (probe.generation !== usageGeneration) return staleUsage()
  const ticket = ++usagePresentationTicket
  const usage = await buildUsage(force, probe)
  await queueUsagePresentation(usage, ticket)
  return ticket === usagePresentationTicket ? usage : staleUsage()
}

/** Directory policy: plugins must not write Orca's private profile-state.db.
 *  The bridge override is therefore applied by the person in Orca's own
 *  Settings UI; we only ever READ the db (read-only) to report status. */
function overrideSnippet(shimExe: string): Record<string, unknown> {
  return {
    manualStep: 'Orca 设置 → Agent 命令覆盖（agentCmdOverrides）→ kimi',
    agentCmdOverrides: { kimi: shimExe },
    note: '插件不再代写 Orca 私有数据库；请在 Orca 设置界面把 kimi 槽位指到上面的 shim 路径。'
  }
}

/** Remove every artifact this plugin owns, and revert any opt-in CLI patch.
 *  Never touches Orca's databases. Only runs for an explicit rollback/uninstall,
 *  never on a plain worker reload (see `deactivate`). */
function cleanupPluginArtifacts(opts: { shimDir?: string } = {}): string[] {
  const removed: string[] = []
  const shimDir = opts.shimDir ?? DEFAULT_SHIM_DIR
  // shim binary + rotated/locked siblings
  try {
    for (const name of readdirSync(shimDir)) {
      if (
        name === SHIM_NAME ||
        name.startsWith(`${SHIM_NAME}.tmp-`) ||
        name.startsWith(`${SHIM_NAME}.old-`) ||
        name.startsWith(`${SHIM_NAME}.running-`) ||
        name.startsWith(`${SHIM_NAME}.before-`)
      ) {
        const p = join(shimDir, name)
        try {
          rmSync(p, { force: true })
          removed.push(p)
        } catch {
          // in use: park it so a later call can finish the job
          try {
            renameSync(p, join(shimDir, `${SHIM_NAME}.running-${Date.now()}`))
            removed.push(`${p} (parked)`)
          } catch { /* leave locked file */ }
        }
      }
    }
  } catch { /* dir absent */ }
  // logs, account fence, effort (lives NEXT TO the exe), legacy authorization
  // and its non-secret account binding, db-backup dir
  for (const p of [
    join(shimDir, 'logs'),
    join(shimDir, 'doubao-acp-account-generation.txt'),
    join(shimDir, EFFORT_NAME),
    USAGE_COOKIE,
    USAGE_BINDING,
    usageVaultDir(),
    join(shimDir, ACCOUNT_MODELS_NAME),
    join(shimDir, 'doubao-acp-last-model.txt'),
    BACKUP_ROOT
  ]) {
    try {
      if (existsSync(p)) {
        rmSync(p, { recursive: true, force: true })
        removed.push(p)
      }
    } catch { /* best effort */ }
  }
  return removed
}

/** Orca's catalog forbids binaries in the tagged tree. The reviewed source pins
 *  each release asset digest; downloading a mutable checksum beside the binary
 *  would not bind it to this plugin commit. */
async function downloadShim(release: ShimRelease): Promise<Uint8Array> {
  const response = await fetch(release.url)
  if (!response.ok) throw new Error(`HTTP ${response.status} from GitHub Releases`)
  const bytes = new Uint8Array(await response.arrayBuffer())
  const hash = createHash('sha256').update(bytes).digest('hex')
  if (hash !== release.sha256) throw new Error(`SHA-256 mismatch: expected ${release.sha256}, got ${hash}`)
  return bytes
}

/** Replace the shim even when an Orca chat still holds the old binary open. */
async function installShim(pluginRoot: string, dest: string): Promise<string[]> {
  const steps: string[] = []
  const asset = join(pluginRoot, SHIM_ASSET)
  const release = shimRelease()
  const tmp = `${dest}.tmp-${process.pid}-${Date.now()}`
  let bytes: Uint8Array | null = null
  let compiled = false
  try {
    if (existsSync(asset)) {
      bytes = readFileSync(asset)
      steps.push(`使用随包 Shim：${asset}`)
    } else if (release) {
      bytes = await downloadShim(release)
      steps.push('已从 GitHub Release 下载 Shim，SHA-256 校验通过')
    } else if (IS_MAC) {
      // No prebuilt darwin asset yet: build the audited source with the local CLT.
      const source = join(pluginRoot, 'shim', 'shim.c')
      if (!existsSync(source)) throw new Error(`未找到预编译 Shim，也没有可编译的源码：${source}`)
      steps.push(`当前平台没有预编译资产，正在用本机 clang 编译：${source}`)
      const result = await run('xcrun', ['clang', '-O2', '-pthread', '-o', tmp, source], 60000)
      if (!result.ok) {
        const tools = await run('xcode-select', ['-p'], 5000)
        const missing = /unable to find utility|command line tools|not a developer tool|xcrun: error/i.test(result.text) || !tools.ok
        throw new Error(
          `编译 Shim 失败：${result.text || 'xcrun clang 未成功退出'}。` +
            (missing ? '未检测到 Xcode Command Line Tools，请先运行 `xcode-select --install`。' : '请确认本机 clang 可用。')
        )
      }
      compiled = true
      steps.push('已用本机 clang 编译 Shim')
    } else {
      throw new Error('当前平台没有配置 Shim Release 资产，也没有可用的本地编译路径。')
    }

    if (IS_WIN) {
      if (!bytes) throw new Error('Shim 内容为空')
      try {
        writeFileSync(dest, bytes)
        steps.push(`已安装 Shim：${dest}`)
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code
        if (code !== 'EBUSY' && code !== 'EPERM' && code !== 'EACCES') throw error
        const old = `${dest}.old-${Date.now()}`
        renameSync(dest, old)
        writeFileSync(dest, bytes)
        steps.push(`已安装 Shim：${dest}`)
        steps.push(`旧 Shim 正在被占用，已改名到 ${old}。重启 Orca 或开一个新聊天即可使用新桥接。`)
      }
      return steps
    }

    if (!compiled) {
      if (!bytes) throw new Error('Shim 内容为空')
      writeFileSync(tmp, bytes, { mode: 0o755 })
    }
    chmodSync(tmp, 0o755)
    try {
      renameSync(tmp, dest)
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code !== 'ETXTBSY' && code !== 'EBUSY' && code !== 'EPERM' && code !== 'EACCES') throw error
      const old = `${dest}.old-${Date.now()}`
      renameSync(dest, old)
      renameSync(tmp, dest)
      steps.push(`旧 Shim 正在被占用，已改名到 ${old}。重启 Orca 或开一个新聊天即可使用新桥接。`)
    }
    steps.push(`已安装 Shim：${dest}`)
    return steps
  } finally {
    if (!IS_WIN) {
      try {
        rmSync(tmp, { force: true })
      } catch {
        // Already renamed into place.
      }
    }
  }
}

async function patchOverride(next: string | null): Promise<DoubaoAction> {
  const steps: string[] = []
  if (next !== null) {
    mkdirSync(dirname(next), { recursive: true })
    try {
      steps.push(...(await installShim(pluginDir(), next)))
    } catch (error) {
      const release = shimRelease()
      return {
        ok: false,
        steps: [
          ...steps,
          `安装 Shim 失败：${error instanceof Error ? error.message : String(error)}`,
          release
            ? `下载地址：${release.url}`
            : IS_MAC
              ? 'macOS 首次编译需要 Xcode Command Line Tools：xcode-select --install'
              : '当前平台没有可用的预编译 Shim 资产。',
          IS_MAC
            ? '也可以手动执行 xcrun clang -O2 -pthread -o <目标> shim/shim.c 后重新点安装。'
            : '也可以在本地用 gcc 编译 shim/shim.c，放到上方 assets 路径后再点一次安装。'
        ]
      }
    }
  }

  // Directory policy: never write Orca's private profile-state.db.
  if (next === null) {
    const removed = cleanupPluginArtifacts({ shimDir: await shimDir() })
    steps.push(`已清理插件自有产物 ${removed.length} 项（shim/日志/cookie/effort/备份）`)
    steps.push('请在 Orca 设置 → Agent 命令覆盖 中删除 kimi 槽位，重启 Orca 即恢复原版 Kimi CLI')
    return { ok: true, steps, data: { removed } }
  }
  if (/\s/.test(next)) {
    steps.push('注意：安装路径含空格，Orca 的 Agent 命令覆盖可能按空格切分；建议改到不含空格的目录。')
  }
  steps.push(`shim 已安装：${next}`)
  steps.push('请在 Orca 设置 → Agent 命令覆盖（agentCmdOverrides）把 kimi 指向上述路径，然后完全退出并重开 Orca')
  return { ok: true, steps, data: overrideSnippet(next) }
}

const LOGIN_QR_PREFIX = 'doubao-login-qr-'
// Store QR images under a `node_modules` segment INSIDE the plugin root:
// - Orca's dev-plugin file watcher ignores every path containing a `node_modules`
//   path segment (and content hashing skips it too), so writing or deleting QR
//   PNGs NEVER triggers a dev-watcher worker reload mid-login.
// - Orca's `<Image src>` validator accepts any safe plugin-relative .png/.jpg/.webp
//   path (no `assets/` requirement) and the host `plugins:panelImage` reader
//   resolves it inside `pluginDir()` (8 MB cap, no directory-name blocklist).
// Writing into `pluginDir()/assets` used to trip the dev-watcher on every publish
// and clearLoginQr, killing the worker mid-scan and leaving orphaned `doubao login`
// processes plus a bogus "上次换号准备因后台重启中断" card.
const LOGIN_QR_ASSET_DIR = 'node_modules/.doubao-acp-qr'

function loginQrDir(): string {
  return join(pluginDir(), 'node_modules', '.doubao-acp-qr')
}

function clearLoginQr(): void {
  lastPublishedQrName = null
  lastQrIssuedAt = null
  // ONLY clean inside loginQrDir(); NEVER touch pluginDir()/assets (deleting files
  // there triggers Orca's dev-watcher and reloads this worker mid-login).
  try {
    for (const name of readdirSync(loginQrDir())) {
      if (name.startsWith(LOGIN_QR_PREFIX) && name.toLowerCase().endsWith('.png')) {
        try { rmSync(join(loginQrDir(), name), { force: true }) } catch { /* best effort */ }
      }
    }
  } catch { /* directory not created yet */ }
}

function stripAnsi(text: string): string {
  // eslint-disable-next-line no-control-regex
  return text.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '')
}

async function fenceAccountSessions(): Promise<void> {
  // Every current-source shim watches this non-secret marker. A changed value
  // makes an old shim close only its own child and exit, forcing a fresh chat.
  const dir = await shimDir()
  const path = join(dir, 'doubao-acp-account-generation.txt')
  const tmp = `${path}.tmp-${process.pid}`
  mkdirSync(dir, { recursive: true })
  writeFileSync(tmp, `${Date.now()}-${process.pid}-${++usageGeneration}\n`, 'utf8')
  renameSync(tmp, path)
  usageCache = null
}

function loginStateFile(): string {
  return process.env.DOUBAO_ACP_LOGIN_STATE_FILE || join(dirname(DEFAULT_SHIM_DIR), 'doubao-login-state.json')
}

function persistLoginState(next: DoubaoLoginState): void {
  try {
    const path = loginStateFile()
    mkdirSync(dirname(path), { recursive: true })
    const tmp = `${path}.tmp-${process.pid}`
    const activePid = loginProcess && loginProcess.exitCode === null
      ? (loginProcess.pid ?? null)
      : (orphanTrack?.loginPid ?? null)
    writeFileSync(tmp, `${JSON.stringify({
      ...next,
      afterSwitch: switchInProgress || lastFlowAfterSwitch,
      switchSourceUserId: switchSourceUserId && next.state !== 'signed-in' ? switchSourceUserId : null,
      qrIssuedAt: next.state === 'qr' ? (lastQrIssuedAt ?? next.startedAt ?? Date.now()) : null,
      updatedAt: Date.now(),
      loginPid: next.state === 'starting' || next.state === 'qr' ? activePid : null
    })}\n`, 'utf8')
    renameSync(tmp, path)
  } catch { /* persistence is best effort */ }
}

function publishLogin(next: DoubaoLoginState): DoubaoLoginState {
  loginState = next
  if (next.state === 'failed' || next.state === 'expired') {
    lastTerminalLoginAt = Date.now()
  } else if (next.state === 'signed-in' || next.state === 'starting' || next.state === 'qr') {
    lastTerminalLoginAt = null
  }
  if (next.state !== 'idle') interruptedRestorePending = false
  persistLoginState(next)
  try { api?.panels.post('doubao.loginChanged', next) } catch { /* no panel is open */ }
  return next
}

function restoredQrMaxAgeMs(): number {
  return envMs('DOUBAO_ACP_LOGIN_RESTORE_QR_MS', 150000, 5000)
}

function orphanStartingMaxMs(): number {
  return envMs('DOUBAO_ACP_LOGIN_RESTORE_STARTING_MS', 180000, 5000)
}

function orphanAutoResumeMs(): number {
  return envMs('DOUBAO_ACP_ORPHAN_RESUME_MS', 8000, 50)
}

function isProcessAlive(pid: number | null): boolean | null {
  if (!pid || !Number.isInteger(pid) || pid <= 0) return null
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    const code = (error as { code?: string } | null)?.code
    if (code === 'ESRCH') return false
    // EPERM / unknown: process likely exists (or cannot be probed); do not assume dead.
    return code === 'EPERM' || code === 'EACCES' ? true : null
  }
}

function isSafeLoginQrFileName(name: string): boolean {
  return Boolean(
    name && name.startsWith(LOGIN_QR_PREFIX) && name.toLowerCase().endsWith('.png') &&
    !name.includes('/') && !name.includes('\\') && name !== '.' && name !== '..' &&
    !/[?#\0]/.test(name)
  )
}

function isSafeQrAssetRef(value: unknown): value is string {
  if (typeof value !== 'string' || value.length > 512 || /[\\?#\0]/.test(value)) return false
  if (value.startsWith(`${LOGIN_QR_ASSET_DIR}/`)) {
    return isSafeLoginQrFileName(value.slice(LOGIN_QR_ASSET_DIR.length + 1))
  }
  // Read-only compatibility for QR states persisted by pre-v0.4.9 workers that
  // referenced `assets/...`. clearLoginQr NEVER deletes files under `assets/`.
  if (value.startsWith('assets/')) {
    return isSafeLoginQrFileName(value.slice('assets/'.length))
  }
  return false
}

/** Restore login state after a panel/worker reload. Live QRs and in-flight
 * `starting` flows stay tracked (never dumped into a bogus "后台重启中断" idle
 * while the background login actually continues). Stale leftovers are marked for
 * immediate identity reconciliation so an already-completed login converges. */
function restorePersistedLoginState(): DoubaoLoginState {
  try {
    const path = loginStateFile()
    orphanTrack = null
    interruptedRestorePending = false
    switchInProgress = false
    if (!existsSync(path)) return loginState
    const saved = JSON.parse(readFileSync(path, 'utf8')) as (DoubaoLoginState & {
      afterSwitch?: boolean
      switchSourceUserId?: string | null
      qrIssuedAt?: number | null
      updatedAt?: number
      loginPid?: number | null
    }) | null
    if (!saved || typeof saved.state !== 'string') return loginState
    const realStartedAt = typeof saved.startedAt === 'number' && Number.isFinite(saved.startedAt) && saved.startedAt > 0
      ? saved.startedAt
      : null
    const updatedAt = typeof saved.updatedAt === 'number' && Number.isFinite(saved.updatedAt) && saved.updatedAt > 0
      ? saved.updatedAt
      : null
    const referenceStart = realStartedAt ?? updatedAt
    const flowAge = referenceStart !== null ? Math.max(0, Date.now() - referenceStart) : Number.POSITIVE_INFINITY
    const savedLoginPid = typeof saved.loginPid === 'number' && Number.isInteger(saved.loginPid) && saved.loginPid > 0 ? saved.loginPid : null
    const pidAlive = isProcessAlive(savedLoginPid)
    lastFlowAfterSwitch = Boolean(saved.afterSwitch)
    switchSourceUserId = typeof saved.switchSourceUserId === 'string' && saved.switchSourceUserId ? saved.switchSourceUserId : null

    if (saved.state === 'qr' && saved.qrAsset) {
      const qrIssuedAt = typeof saved.qrIssuedAt === 'number' && Number.isFinite(saved.qrIssuedAt) && saved.qrIssuedAt > 0
        ? saved.qrIssuedAt
        : (referenceStart ?? Date.now())
      const qrFile = isSafeQrAssetRef(saved.qrAsset) ? join(pluginDir(), saved.qrAsset) : ''
      if (qrFile && Date.now() - qrIssuedAt < restoredQrMaxAgeMs() && existsSync(qrFile)) {
        lastQrIssuedAt = qrIssuedAt
        orphanTrack = {
          kind: 'qr',
          startedAt: realStartedAt ?? qrIssuedAt,
          issuedAt: qrIssuedAt,
          loginPid: savedLoginPid,
          observedSince: Date.now(),
          deadPidStrikes: 0
        }
        return publishLogin({
          state: 'qr',
          message: lastFlowAfterSwitch
            ? '【换号登录】二维码已保留，仍在有效期内，可直接扫码并在手机上确认；扫码成功后会自动确认换号并刷新模型与额度。'
            : '二维码已保留，仍在有效期内，请用豆包 App 扫码并在手机上确认登录，结果会自动确认。',
          qrAsset: saved.qrAsset,
          startedAt: realStartedAt ?? qrIssuedAt
        })
      }
      // PNG missing or past TTL: if the surviving `doubao login` child is still
      // alive it may be writing/rotating a fresh QR or finishing auth — track it
      // as an orphan `starting` flow instead of declaring expiry prematurely.
      if (pidAlive === true && flowAge < orphanStartingMaxMs()) {
        orphanTrack = {
          kind: 'starting',
          startedAt: realStartedAt ?? qrIssuedAt,
          issuedAt: qrIssuedAt,
          loginPid: savedLoginPid,
          observedSince: Date.now(),
          deadPidStrikes: 0
        }
        return publishLogin({
          state: 'starting',
          message: lastFlowAfterSwitch
            ? '【换号登录】后台登录进程仍在运行，正在同步最新二维码/登录结果（已自动恢复跟踪，无需重复点击）…'
            : '后台登录进程仍在运行，正在同步最新二维码/登录结果（已自动恢复跟踪，无需重复点击）…',
          qrAsset: null,
          startedAt: realStartedAt ?? qrIssuedAt
        })
      }
      switchInProgress = false
      return publishLogin({
        state: 'expired',
        message: lastFlowAfterSwitch
          ? '上次换号二维码已过期。请直接点击“刷新二维码”，会自动继续换号流程获取新二维码（无需重新走退出步骤）。'
          : '上次登录二维码已过期，请直接点击“刷新二维码”获取新二维码。',
        qrAsset: null,
        startedAt: realStartedAt
      })
    }

    if (saved.state === 'starting') {
      // Recover in-flight starting stages (switch-prep, QR backoff, post-scan
      // settle) as tracked orphan flows rather than an unmonitored `idle`.
      const withinWindow = flowAge < orphanStartingMaxMs()
      // A persisted loginPid proves a concrete login child was launched by the
      // flow; track it (and auto-resume if that PID has died) within the window.
      const hasProgressSignal = savedLoginPid !== null || pidAlive === true || lastFlowAfterSwitch || flowAge < 20000
      if (withinWindow && hasProgressSignal) {
        const trackStart = referenceStart ?? Date.now()
        orphanTrack = {
          kind: 'starting',
          startedAt: trackStart,
          issuedAt: null,
          loginPid: savedLoginPid,
          observedSince: Date.now(),
          deadPidStrikes: 0
        }
        return publishLogin({
          state: 'starting',
          message: lastFlowAfterSwitch
            ? '【换号登录】正在自动恢复并继续上次未完成的换号流程，获取新二维码或确认登录结果（无需重复点击）…'
            : '正在自动恢复并继续上次未完成的登录流程，获取新二维码或确认登录结果（无需重复点击）…',
          qrAsset: null,
          startedAt: realStartedAt ?? trackStart
        })
      }
      // Genuinely stale / expired starting window: settle to a non-spinning state
      // with honest timestamps (never fabricate startedAt = now). Switch flows
      // use `expired` so the panel keeps the "刷新二维码" button visible.
      lastFlowAfterSwitch = Boolean(saved.afterSwitch) && Boolean(switchSourceUserId)
      return publishLogin({
        state: lastFlowAfterSwitch ? 'expired' : 'idle',
        message: lastFlowAfterSwitch
          ? '上次换号未完成且等待已超时。如已在其他窗口完成新账号登录会自动同步；否则点击“刷新二维码”可继续换号。'
          : '上次登录准备已超时或已结束。如你已完成扫码登录会自动同步；未登录可点击“登录 CLI”重新开始。',
        qrAsset: null,
        startedAt: realStartedAt
      })
    }

    // Non-active persisted states (`idle`, `failed`, `expired`, `cancelled`,
    // `signed-in`): restore verbatim message with honest `startedAt` (no fake
    // Date.now() making stale records look brand-new forever).
    const restorableStates = new Set(['idle', 'failed', 'expired', 'cancelled', 'signed-in'])
    if (restorableStates.has(saved.state)) {
      const recentEnough = referenceStart === null || flowAge < 10 * 60 * 1000
      if (recentEnough || saved.state === 'idle') {
        loginState = {
          state: saved.state as DoubaoLoginState['state'],
          message: typeof saved.message === 'string' ? saved.message : loginState.message,
          qrAsset: null,
          startedAt: realStartedAt
        }
      }
    }
    // Leftover interrupted / unfinished-switch records must be checked against
    // real CLI auth: if the background login actually succeeded (the exact v0.4.7
    // field failure), the identity probe converges the card to `signed-in` now.
    if (
      (loginState.state === 'idle' && (loginState.message.includes('后台重启中断') || lastFlowAfterSwitch || Boolean(saved.afterSwitch))) ||
      (lastFlowAfterSwitch && Boolean(switchSourceUserId) && loginState.state !== 'signed-in')
    ) {
      interruptedRestorePending = true
    }
  } catch { /* keep default idle */ }
  return loginState
}

function qrPathFromOutput(rawText: string): string | null {
  const text = stripAnsi(rawText)
  const official: string[] = []
  // Ignore an unterminated last line: on Windows pipes a single QR_IMAGE line
  // can arrive split across chunks, and matching half a path wedges retries.
  const lines = text.split(/\r?\n/)
  const completeLines = text.endsWith('\n') ? lines : lines.slice(0, -1)
  for (const line of completeLines) {
    const match = /^\s*QR_IMAGE=(.+?)\s*$/.exec(line)
    const candidate = match?.[1]?.replace(/^['"]+|['"]+$/g, '')
    if (candidate && candidate.toLowerCase().endsWith('.png')) official.push(candidate)
  }
  const matches = official.length ? official : (text.match(/(?:[A-Za-z]:[\\/]|\/)[^\r\n"'<>]*?\.png/gi) ?? [])
  if (!matches.length) return null
  return matches[matches.length - 1]!.trim().replace(/^['"]+|['"]+$/g, '') || null
}

function publishQr(source: string): string {
  if (!isAbsolute(source) || !existsSync(source)) throw new Error('官方 CLI 返回的二维码路径不可用')
  const bytes = readFileSync(source)
  const signatureOk = bytes.length >= 33 && bytes.length <= 2 * 1024 * 1024 &&
    bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])) &&
    bytes.subarray(12, 16).toString('latin1') === 'IHDR' &&
    // Official CLI writes the PNG progressively; wait for the IEND trailer so
    // panelImage never receives a half-written image.
    bytes.subarray(Math.max(0, bytes.length - 4096)).includes(Buffer.from('IEND', 'latin1'))
  const width = signatureOk ? bytes.readUInt32BE(16) : 0
  const height = signatureOk ? bytes.readUInt32BE(20) : 0
  if (!signatureOk || width < 1 || width > 4096 || height < 1 || height > 4096) {
    throw new Error('官方 CLI 返回的文件不是完整可解码的 PNG 二维码')
  }
  // Every QR gets a brand-new file name: Orca's <Image> caches by src and would
  // otherwise keep showing a previous account's expired QR (Issue #17).
  const fileName = `${LOGIN_QR_PREFIX}${process.pid}-${++loginSequence}-${Date.now()}.png`
  const dir = loginQrDir()
  mkdirSync(dir, { recursive: true })
  const target = join(dir, fileName)
  writeFileSync(target, bytes, { mode: 0o600 })
  for (const name of readdirSync(dir)) {
    if (name.startsWith(LOGIN_QR_PREFIX) && name.endsWith('.png') && name !== fileName) {
      try { rmSync(join(dir, name), { force: true }) } catch { /* previous asset may still be rendering */ }
    }
  }
  lastPublishedQrName = fileName
  lastQrIssuedAt = Date.now()
  return `${LOGIN_QR_ASSET_DIR}/${fileName}`
}

async function finishLoginSuccess(runId: number, preservedSession = false): Promise<DoubaoLoginState> {
  if (runId !== loginRunId) return loginState
  orphanTrack = null
  const startedAt = loginState.startedAt
  const verifyBudgetMs = envMs('DOUBAO_ACP_LOGIN_VERIFY_TIMEOUT_MS', 45000, 1000)
  // After the phone confirms, the shared service often takes >8s to register the
  // new session; a transient `failed` reply must not abort verification at 8s.
  const failedGraceMs = envMs('DOUBAO_ACP_LOGIN_FAILED_GRACE_MS', 20000, 1000)
  const verifyStarted = Date.now()
  let lastProgressAt = verifyStarted
  let { auth } = await currentActiveAuth(true)
  while (runId === loginRunId && auth.state !== 'ok') {
    const elapsedMs = Date.now() - verifyStarted
    if (elapsedMs >= verifyBudgetMs) break
    const graceMs = auth.state === 'failed' ? Math.min(verifyBudgetMs, failedGraceMs) : verifyBudgetMs
    if (elapsedMs >= graceMs) break
    if (Date.now() - lastProgressAt >= 5000) {
      lastProgressAt = Date.now()
      // Keep any visible QR on screen while confirming; never flash an empty card.
      const keepQr = Boolean(loginState.qrAsset)
      publishLogin({
        state: keepQr ? 'qr' : 'starting',
        message: `已提交扫码结果，正在确认官方登录凭证是否生效（已等待 ${Math.round(elapsedMs / 1000)}s，共享服务同步会话可能需要数十秒）…`,
        qrAsset: keepQr ? loginState.qrAsset : null,
        startedAt
      })
    }
    await sleepMs(1200)
    if (runId !== loginRunId) return loginState
    auth = await readAuth(false)
  }
  if (runId !== loginRunId) return loginState
  if (auth.state !== 'ok') {
    switchInProgress = false
    // Keep switchSourceUserId on switch flows as the anti-bounce anchor so a late
    // login settle to a NEW account can still be recognized and reconciled.
    if (!lastFlowAfterSwitch) switchSourceUserId = null
    orphanTrack = null
    clearLoginQr()
    return publishLogin({
      state: 'failed',
      message: lastFlowAfterSwitch
        ? `换号登录进程已结束，暂未确认到新账号登录状态（已等待 ${Math.round((Date.now() - verifyStarted) / 1000)}s：${auth.detail.slice(0, 120)}）。若你刚在手机上确认，凭证稍后生效会自动同步；也可点击“刷新二维码”继续换号。`
        : `官方登录进程已结束，但未确认到已验证的登录状态（已等待 ${Math.round((Date.now() - verifyStarted) / 1000)}s）：${auth.detail}。若你刚在手机上确认可稍等片刻（凭证生效会自动同步），或点击“刷新二维码”重试、运行 doubao auth status --verify 查看。`,
      qrAsset: null,
      startedAt
    })
  }
  const generation = ++modelRefreshGeneration
  const models = auth.userId ? await refreshAccountModels(auth.userId, generation) : null
  if (runId !== loginRunId) return loginState
  clearLoginQr()
  statusCache = null
  usageCache = null
  switchInProgress = false
  orphanTrack = null
  interruptedRestorePending = false
  autoResumedStartingCount = 0
  lastFlowAfterSwitch = false
  const switched = Boolean(!preservedSession && switchSourceUserId && auth.userId && switchSourceUserId !== auth.userId)
  switchSourceUserId = null
  const next = publishLogin({
    state: 'signed-in',
    message: preservedSession
      ? `CLI 当前已是登录状态${auth.userId ? `（用户 ${auth.userId}）` : ''}，官方登录保留了现有会话、未重复扫码。${models ? '模型列表已刷新。' : ''}如需换号请点击“引导换号”。`
      : switched
        ? `换号成功${auth.userId ? `（新用户 ${auth.userId}）` : ''}；${models ? `新账号模型列表已刷新（优先使用 ${models.selectedModelName}）` : '模型列表暂未刷新，新会话将使用当前默认模型'}。旧账号会话即将隔离，请新建聊天使用新账号；额度无需重新验证 Cookie，可直接点击上方「在官方页面查看额度（免 Cookie）」查看新账号额度。`
        : `登录成功${auth.userId ? `（用户 ${auth.userId}）` : ''}；${models ? `当前账号模型列表已刷新，会话将优先使用 ${models.selectedModelName}` : '模型列表暂未刷新，新会话将使用 CLI 当前默认模型'}。当前面板不会刷新中断，可继续在此聊天或新建聊天。`,
    qrAsset: null,
    startedAt: loginState.startedAt
  })
  try { api?.panels.post('doubao.changed', await buildStatus(false)) } catch { /* panel may be closed */ }
  if (api) await pushUsageStatus(true)
  // Fence ONLY after the switch has completed and the userId actually changed.
  // Fencing before QR display used to kill this panel's own bridge mid-click,
  // causing the chat/panel reload that hid the QR.
  if (switched) {
    void fenceAccountSessions().catch(() => undefined)
  }
  return next
}

async function killLoginChild(child: ChildProcessByStdio<null, Readable, Readable> | null): Promise<void> {
  if (!child || child.exitCode !== null) return
  const pid = child.pid
  await new Promise<void>((resolveWait) => {
    let settled = false
    let treeTimer: ReturnType<typeof setTimeout> | null = null
    const done = (): void => {
      if (settled) return
      settled = true
      if (treeTimer) clearTimeout(treeTimer)
      clearTimeout(timer)
      resolveWait()
    }
    // Escalate on Windows if the direct child ignores TerminateProcess or spawns helpers:
    // kill the whole process tree so no orphan login keeps polling passport in the background.
    if (IS_WIN && pid) {
      treeTimer = setTimeout(() => {
        if (settled || child.exitCode !== null) return
        try { execFile('taskkill', ['/pid', String(pid), '/T', '/F'], { windowsHide: true, timeout: 3000 }, () => {}) } catch { /* best effort */ }
      }, 700)
    }
    const timer = setTimeout(done, 2200)
    child.once('close', done)
    try { child.kill() } catch { done() }
  })
}

async function stopLogin(state: 'cancelled' | 'expired', message: string): Promise<DoubaoLoginState> {
  loginRunId++
  switchInProgress = false
  lastFlowAfterSwitch = false
  orphanTrack = null
  interruptedRestorePending = false
  autoResumedStartingCount = 0
  modelRefreshGeneration++
  clearLoginTimers()
  const child = loginProcess
  loginProcess = null
  if (state === 'cancelled') switchSourceUserId = null
  clearLoginQr()
  const next = publishLogin({ state, message, qrAsset: null, startedAt: loginState.startedAt })
  await killLoginChild(child)
  return next
}

type LoginAttemptResult = {
  qrShown: boolean
  code: number | null
  output: string
  cancelled: boolean
  handled: boolean
  expired?: boolean
  preservedSession?: boolean
  spawnError?: string
  // True once a QR was shown to the user: post-QR exits must NEVER enter the
  // pre-QR cold-start/exit-code-7 retry loop or report "未能获取登录二维码".
  postQr?: boolean
  postQrKind?: 'rejected' | 'expired' | 'passport' | 'transient' | 'extra-verify' | 'other'
}

/** Official CLI 2.38.x in an already-signed-in state exits 0 in ~0.16s with
 * `登录成功，账号已通过验证` and NO QR image (older builds said "Session preserved").
 * Recognize all variants so a preserved session is never reported as "未能获取登录二维码". */
function isPreservedSessionOutput(code: number | null, rawText: string): boolean {
  const text = stripAnsi(rawText)
  if (/^\s*QR_IMAGE\s*=/m.test(text)) return false
  if (/Session preserved|保留当前会话|不重复扫码/i.test(text)) return true
  return code === 0 && /登录成功|已通过验证/.test(text)
}

/**
 * Run one `doubao login --qr=png` child to completion.
 * - Does NOT kill the child when the PNG path is printed before the file is ready.
 * - On success/close publishes signed-in / expired / failed unless cancelled.
 * - Resolves with metadata so the caller retries only pre-QR transient failures.
 */
function runOneLoginAttempt(runId: number, startedAt: number, attempt: number): Promise<LoginAttemptResult> {
  return new Promise((resolveAttempt) => {
    if (runId !== loginRunId) {
      resolveAttempt({ qrShown: false, code: null, output: '', cancelled: true, handled: false })
      return
    }
    let output = ''
    let qrShown = false
    let settled = false
    let publishing = false
    let lastQrError = ''
    let postQrTimer: ReturnType<typeof setTimeout> | null = null
    let attemptTimer: ReturnType<typeof setTimeout> | null = null

    const finish = (result: LoginAttemptResult): void => {
      if (settled) return
      settled = true
      if (attemptTimer) clearTimeout(attemptTimer)
      if (postQrTimer) clearTimeout(postQrTimer)
      loginTimers.delete(attemptTimer!)
      if (postQrTimer) loginTimers.delete(postQrTimer)
      resolveAttempt(result)
    }

    let child: ChildProcessByStdio<null, Readable, Readable>
    try {
      child = spawn(DOUBAO_EXE, ['login', '--qr=png'], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
    } catch (error) {
      resolveAttempt({ qrShown: false, code: null, output: String(error), cancelled: false, handled: false, spawnError: error instanceof Error ? error.message : String(error) })
      return
    }
    loginProcess = child
    // Persist the exact child PID right away so a reload in this window can tell
    // whether the surviving `doubao login` process is still alive.
    persistLoginState(loginState)

    const publishQrOnceReady = async (): Promise<void> => {
      if (publishing || qrShown || settled) return
      publishing = true
      for (let i = 0; i < 40; i++) {
        // Only `close` (`settled`) ends publishing: exitCode flips before the
        // final stdout chunk is delivered, so checking exitCode here dropped
        // freshly printed QR_IMAGE paths right before delivery.
        if (runId !== loginRunId || settled) {
          publishing = false
          return
        }
        const source = qrPathFromOutput(output)
        if (!source) {
          await sleepMs(100)
          continue
        }
        try {
          const qrAsset = publishQr(source)
          if (runId !== loginRunId || settled) return
          qrShown = true
          publishLogin({
            state: 'qr',
            message: switchInProgress
              ? '【换号登录】请用新账号的豆包 App 扫码并在手机上确认（二维码约 60 秒有效，过期自动换新码，本面板不会刷新退出）。'
              : '请用豆包 App 扫码并在手机上确认登录（二维码约 60 秒有效，过期会自动换新码，无需手动刷新）。',
            qrAsset,
            startedAt
          })
          // Once QR is on screen, bound this QR's scan window and auto-refresh
          // through runLoginFlow instead of leaving a dead 'expired' state.
          postQrTimer = loginTimeout(envMs('DOUBAO_ACP_LOGIN_SCAN_MS', 75000, 1000), () => {
            if (runId !== loginRunId || settled || loginState.state !== 'qr') return
            output += '\n扫码等待超时，自动换取新二维码'
            try { child.kill() } catch { /* close handler resolves */ }
          })
          publishing = false
          return
        } catch (error) {
          lastQrError = error instanceof Error ? error.message : String(error)
          await sleepMs(150)
        }
      }
      publishing = false
      // CLI printed a path but never produced a readable PNG: stop this attempt.
      if (!qrShown && runId === loginRunId && !settled) {
        output += `\n二维码文件读取失败: ${lastQrError}`
        try { child.kill() } catch { /* close handler resolves */ }
      }
    }

    // Decode stdout/stderr as continuous UTF-8 streams: a Chinese phrase split
    // across two data events must not become U+FFFD and evade keyword matching.
    const stdoutDecoder = new StringDecoder('utf8')
    const stderrDecoder = new StringDecoder('utf8')
    const appendDecoded = (text: string): void => {
      if (!text) return
      output = `${output}${text}`.slice(-16 * 1024)
      if (qrShown || publishing || settled) return
      const source = qrPathFromOutput(output)
      if (source) void publishQrOnceReady()
    }

    child.stdout.on('data', (chunk: Buffer | string) =>
      appendDecoded(stdoutDecoder.write(typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk)))
    child.stderr.on('data', (chunk: Buffer | string) =>
      appendDecoded(stderrDecoder.write(typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk)))

    let spawnErrorMessage: string | undefined
    child.on('error', (error) => {
      spawnErrorMessage = error.message
      output += `\n${error.message}`
    })

    attemptTimer = loginTimeout(envMs('DOUBAO_ACP_LOGIN_QR_TIMEOUT_MS', 40000, 500), () => {
      if (settled || qrShown) return
      output += '\n等待二维码输出超时'
      try { child.kill() } catch { /* already exited */ }
    })

    child.on('close', (code) => {
      if (loginProcess === child) loginProcess = null
      if (settled) return
      void (async () => {
        if (runId !== loginRunId || loginState.state === 'cancelled') {
          finish({ qrShown, code, output, cancelled: true, handled: false })
          return
        }
        const clean = stripAnsi(output)
        if (!qrShown) {
          if (isPreservedSessionOutput(code, clean)) {
            clearLoginQr()
            finish({ qrShown: false, code, output, cancelled: false, handled: false, preservedSession: true })
            return
          }
          finish({ qrShown: false, code, output: lastQrError ? `${output}\n${lastQrError}` : output, cancelled: false, handled: false, spawnError: spawnErrorMessage })
          return
        }
        if (code === 0) {
          // finishLoginSuccess already published the definitive terminal state
          // (signed-in OR a specific failed reason). NEVER let runLoginFlow
          // overwrite it with a generic pre-QR retry or "未能获取登录二维码".
          const next = await finishLoginSuccess(runId, false)
          finish({ qrShown: true, postQr: true, code, output: `${output}\n${next.message}`, cancelled: runId !== loginRunId, handled: true })
          return
        }
        clearLoginQr()
        const rejected = /拒绝.*登录|拒绝本次登录/.test(clean)
        if (rejected) {
          switchInProgress = false
          orphanTrack = null
          publishLogin({
            state: 'failed',
            message: lastFlowAfterSwitch
              ? '你已在手机上拒绝本次登录，换号未完成。可点击“刷新二维码”继续换号获取新二维码，或重新点击“引导换号”。'
              : '你已在手机上拒绝本次登录。如需登录，请点击“登录 CLI”或“刷新二维码”重新获取二维码。',
            qrAsset: null,
            startedAt
          })
          finish({ qrShown: true, postQr: true, postQrKind: 'rejected', code, output, cancelled: false, handled: true })
          return
        }
        // Only genuine QR expiry / scan-window timeout cycles QR codes under the
        // auto-QR-refresh budget. A QR was ALREADY shown, so qrShown stays true.
        const recoverable = /二维码.*(过期|失效)|过期.*二维码|登录二维码已过期|QR\s*code\s*expired|二维码已失效|等待扫码确认超时|扫码确认超时|扫码等待超时/i.test(clean)
        if (recoverable) {
          finish({
            qrShown: true,
            postQr: true,
            postQrKind: 'expired',
            code,
            output: clean,
            cancelled: false,
            handled: false,
            expired: true
          })
          return
        }
        // Post-QR non-expiry exit (user scanned, then CLI failed during confirm or
        // token exchange): classify strictly WITHOUT the pre-QR `code === 7` rule.
        const postQrKind: NonNullable<LoginAttemptResult['postQrKind']> = /该账号需要额外验证/.test(clean)
          ? 'extra-verify'
          : loginPassportFailureOutput(clean)
            ? 'passport'
            : /conflict: 共享服务|正在切换账号|服务正在停止|共享服务正在停止|等待共享服务响应超时|连接共享服务超时|共享服务连接已断开|尚未完成连接就与共享服务断开|正被其他.*进程使用|登录会话正被其他|等待该进程退出|已有登录正在进行/i.test(clean)
              ? 'transient'
              : 'other'
        finish({ qrShown: true, postQr: true, postQrKind, code, output: clean, cancelled: false, handled: false, spawnError: spawnErrorMessage })
      })()
    })
  })
}

/**
 * Passport / gateway rejections (including HTTP 403 risk-control cooldown).
 * Binary-verified official CLI strings for phase=10 HTTP 403 are:
 *   main: "登录失败，请检查网络连接和本地存储权限后重试。若仍失败，请联系支持。"
 *   appended detail (when detail is empty): "登录服务返回了无法识别的结果，请稍后重试。若仍失败，请联系支持。"
 * They do NOT contain "http_status=403" or "身份验证服务". Avoid the bare word
 * "稍后重试" here so local conflicts like "conflict: 正在切换账号，请稍后重试"
 * remain local transients instead of being misclassified as passport rejections.
 */
function loginPassportFailureOutput(text: string): boolean {
  return /身份验证服务|登录服务暂时不可用|登录服务返回了无法识别的结果|请检查网络连接和本地存储权限后重试|无法完成设备注册|设备注册服务|登录会话初始化失败|无法建立登录会话|无法初始化登录流程|无法连接登录服务|http_status=403|HTTP\s*403|\b403\s*Forbidden\b/i.test(text)
}

/**
 * Strictly local cold-start / IPC / session-lock failures only. Always mutually
 * exclusive with loginPassportFailureOutput (passport rejections win first so
 * exit code 7 on a passport 403 can never trigger local cold-start retry loops).
 */
function loginTransientOutput(text: string, code: number | null, spawnError?: string): boolean {
  // Never auto-retry explicit user rejection or extra-verification requirements.
  if (/拒绝.*登录|拒绝本次登录|该账号需要额外验证|无法创建二维码临时目录/.test(text)) return false
  if (loginPassportFailureOutput(text)) return false
  const localServiceError = /conflict: 共享服务|正在切换账号|ShellAPI|服务正在停止|无法确认登录状态|在线复核|连接共享服务超时|服务路径无效|已有登录正在进行|无法启动共享服务|共享服务启动期间退出|共享服务正在停止|等待共享服务响应超时|共享服务返回了无效的连接信息|共享服务连接已断开|尚未完成连接就与共享服务断开|正被其他.*进程使用|登录会话正被其他|等待该进程退出|等待二维码输出超时|二维码文件读取失败|discovery|mojo\.connect/i.test(text)
  if (spawnError && /ENOENT|EAGAIN|EBUSY|spawn/i.test(spawnError)) return true
  if (code === 7) return true
  return localServiceError
}

/** Human-readable CLI error tail without chromium log noise or QR temp paths. */
function formatCliFailureDetail(text: string, code: number | null, spawnError?: string): string {
  const clean = stripAnsi(text)
  const lines = clean
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith('[cli-chat]') && !/^\[\d+:\d+:/.test(line) && !/^QR_IMAGE\s*=/i.test(line) && !/^QR code:\s*\S+/i.test(line) && !line.includes('QR_IMAGE='))
  const joined = lines.slice(-3).join('；').replace(/\s+/g, ' ').trim().slice(0, 220)
  return joined || spawnError || `退出码 ${code ?? '?'}`
}

/** Cancellable backoff: wakes within <=150ms when loginRunId advances (cancel/refresh). */
async function sleepLoginBackoff(ms: number, runId: number): Promise<void> {
  const deadline = Date.now() + ms
  while (Date.now() < deadline) {
    if (runId !== loginRunId) return
    await sleepMs(Math.min(150, Math.max(1, deadline - Date.now())))
  }
}

function envCount(name: string, fallback: number, min = 0): number {
  const raw = Number(process.env[name])
  return Number.isInteger(raw) && raw >= min ? raw : fallback
}

async function ensureLoggedOutForSwitch(
  runId: number,
  startedAt: number,
  budgetMs: number,
  forceLogout = false
): Promise<{ ok: boolean; cancelled: boolean; detail: string }> {
  const deadline = Date.now() + budgetMs
  let logoutCount = 0
  let lastLogoutAt = 0
  const doLogout = async (): Promise<void> => {
    logoutCount++
    lastLogoutAt = Date.now()
    await run(DOUBAO_EXE, ['logout'], envMs('DOUBAO_ACP_LOGOUT_TIMEOUT_MS', 45000, 100))
  }

  if (forceLogout) {
    if (runId !== loginRunId) return { ok: false, cancelled: true, detail: 'cancelled' }
    await doLogout()
  } else {
    let pre = await readAuth(false)
    if (!switchSourceUserId && pre.userId) switchSourceUserId = pre.userId
    if (runId !== loginRunId) return { ok: false, cancelled: true, detail: 'cancelled' }
    if (pre.state === 'failed') {
      // Double-check after a short grace window so a brief transient logged-out
      // reply during service warm-up is not mistaken for a clean logout.
      await sleepMs(600)
      if (runId !== loginRunId) return { ok: false, cancelled: true, detail: 'cancelled' }
      pre = await readAuth(false)
      if (pre.state === 'failed') return { ok: true, cancelled: false, detail: 'already logged out' }
    }
    await doLogout()
  }

  let lastDetail = '登录服务仍在响应中'
  while (Date.now() < deadline) {
    if (runId !== loginRunId) return { ok: false, cancelled: true, detail: 'cancelled' }
    const auth = await readAuth(false)
    if (runId !== loginRunId) return { ok: false, cancelled: true, detail: 'cancelled' }
    lastDetail = auth.detail || auth.state
    if (auth.state === 'failed') {
      await sleepMs(600)
      if (runId !== loginRunId) return { ok: false, cancelled: true, detail: 'cancelled' }
      const confirm = await readAuth(false)
      if (runId !== loginRunId) return { ok: false, cancelled: true, detail: 'cancelled' }
      if (confirm.state === 'failed') {
        statusCache = null
        return { ok: true, cancelled: false, detail: 'logged out' }
      }
      lastDetail = confirm.detail || confirm.state
    }
    // Re-issue logout only when the session is still demonstrably `ok` 15s after
    // the previous logout. Never spam logout on `unknown` warm-up errors: that
    // tears the shared service down repeatedly and causes `conflict` loops.
    if (auth.state === 'ok' && logoutCount < 3 && Date.now() - lastLogoutAt >= 15000) {
      await doLogout()
    }
    const elapsed = Math.max(1, Math.round((Date.now() - startedAt) / 1000))
    publishLogin({
      state: 'starting',
      message: `正在退出旧账号并等待登录服务就绪（已等待 ${elapsed}s，请勿重复点击）…`,
      qrAsset: null,
      startedAt
    })
    await sleepMs(1200)
  }
  return { ok: false, cancelled: false, detail: lastDetail }
}

/** Bounded post-QR auth check: after the phone confirms, the CLI's exit code can
 * be non-zero (or a late failure message) while the shared service has ALREADY
 * written valid credentials. Never report failure before checking real auth. */
function postQrConfirmMs(): number {
  return envMs('DOUBAO_ACP_POST_QR_CONFIRM_MS', 4500, 200)
}

async function confirmPostQrSettle(runId: number, timeoutMs: number, forbidOldUserId: string | null): Promise<boolean> {
  const deadline = Date.now() + Math.max(200, timeoutMs)
  while (runId === loginRunId) {
    const probe = await currentActiveAuth(false)
    if (runId !== loginRunId) return false
    if (probe.auth.state === 'ok') {
      if (!forbidOldUserId || (probe.auth.userId && probe.auth.userId !== forbidOldUserId)) return true
    }
    if (Date.now() >= deadline) break
    await sleepMs(600)
  }
  return false
}

async function runLoginFlow(runId: number, afterSwitch: boolean): Promise<void> {
  const startedAt = loginState.startedAt ?? Date.now()
  const budgetMs = envMs('DOUBAO_ACP_LOGIN_BUDGET_MS', 180000, 500)
  const retryBaseMs = envMs('DOUBAO_ACP_LOGIN_RETRY_MS', 3000, 20)
  const maxAutoQrRefreshes = envCount('DOUBAO_ACP_MAX_QR_REFRESHES', 3, 0)
  const maxTransientRetries = envCount('DOUBAO_ACP_MAX_TRANSIENT_RETRIES', 6, 0)
  const maxPassportRetries = envCount('DOUBAO_ACP_LOGIN_PASSPORT_RETRIES', 1, 0)
  const maxPostQrRetries = envCount('DOUBAO_ACP_MAX_POST_QR_RETRIES', 1, 0)
  const postQrConfirmBudget = postQrConfirmMs()
  let autoQrRefreshes = 0
  let transientRetries = 0
  let passportRetries = 0
  let postQrRetries = 0
  let preservedRecoveries = 0
  let lastExpired = false
  let lastPassportFailure = false
  try {
    for (let attempt = 1; ; attempt++) {
      if (runId !== loginRunId) return
      const attemptStart = Date.now()
      const outcome = await runOneLoginAttempt(runId, startedAt, attempt)
      if (outcome.cancelled || runId !== loginRunId) return
      if (!outcome.handled && !outcome.preservedSession) {
        try {
          const detailForLog = formatCliFailureDetail(outcome.output, outcome.code, outcome.spawnError).slice(0, 160)
          console.warn(`[doubao-login] attempt=${attempt} exit=${outcome.code ?? '?'} ms=${Date.now() - attemptStart} expired=${Boolean(outcome.expired)} postQr=${Boolean(outcome.postQr)} kind=${outcome.postQrKind ?? '-'} :: ${detailForLog}`)
        } catch { /* logging must never break login */ }
      }
      if (outcome.handled) {
        switchInProgress = false
        return
      }
      if (outcome.preservedSession) {
        if (!afterSwitch) {
          // Plain login: official CLI kept the existing session and printed
          // 登录成功 / Session preserved without a QR. Report it accurately.
          await finishLoginSuccess(runId, true)
          return
        }
        // Switch flow: a logged-in session came back (or never left), so the
        // official CLI refused to emit a QR. Log out again and keep trying to
        // get an actual QR; NEVER return this old account as "switch success".
        preservedRecoveries++
        if (preservedRecoveries <= 3 && Date.now() - startedAt + 15000 < budgetMs) {
          publishLogin({
            state: 'starting',
            message: `旧账号会话被后台自动恢复（官方未生成新二维码），正在重新退出并获取新号二维码（自动恢复 ${preservedRecoveries}/3）…`,
            qrAsset: null,
            startedAt
          })
          const reOut = await ensureLoggedOutForSwitch(runId, startedAt, envMs('DOUBAO_ACP_SWITCH_RELOGOUT_BUDGET_MS', 90000, 1000), true)
          if (reOut.cancelled || runId !== loginRunId) return
          if (reOut.ok) continue
          clearLoginQr()
          switchInProgress = false
          if (!lastFlowAfterSwitch) switchSourceUserId = null
          publishLogin({
            state: 'failed',
            message: `换号中重新退出旧账号未完成（${reOut.detail.slice(-160)}）。请在终端执行 doubao logout 确认已退出后，再点击“刷新二维码”或“引导换号”。`,
            qrAsset: null,
            startedAt
          })
          return
        }
        clearLoginQr()
        switchInProgress = false
        if (!lastFlowAfterSwitch) switchSourceUserId = null
        publishLogin({
          state: 'failed',
          message: '旧账号会话多次被系统自动恢复，官方 login 未生成新二维码。请在终端手动执行 doubao logout，确认提示“当前未登录/已退出登录”后，回到面板点击“刷新二维码”或“登录 CLI”扫码。',
          qrAsset: null,
          startedAt
        })
        return
      }

      // Post-QR failures where the QR was already displayed (and often scanned):
      // completely separate from pre-QR retries. Never apply exit-code-7 generic
      // retry loops and NEVER mislabel as "未能获取登录二维码".
      if (outcome.postQr && !outcome.expired) {
        switchInProgress = false
        const shortDetail = formatCliFailureDetail(outcome.output, outcome.code, outcome.spawnError)
        if (outcome.postQrKind === 'extra-verify') {
          clearLoginQr()
          publishLogin({
            state: 'failed',
            message: `扫码后官方要求该账号完成额外验证（${shortDetail}），自动重试已停止。请点击下方“在终端登录”按官方提示完成验证，或验证后点击“刷新二维码”重试。`,
            qrAsset: null,
            startedAt
          })
          return
        }
        // 1) Verify whether credentials actually became valid despite the error exit.
        const confirmWindowMs = outcome.postQrKind === 'passport' ? Math.min(postQrConfirmBudget, 3000) : postQrConfirmBudget
        const forbidOld = lastFlowAfterSwitch && switchSourceUserId ? switchSourceUserId : null
        publishLogin({
          state: 'starting',
          message: `扫码已返回结果，正在核实登录凭证是否已在后台生效（最多等待 ${Math.round(confirmWindowMs / 1000)}s）…`,
          qrAsset: null,
          startedAt
        })
        const settled = await confirmPostQrSettle(runId, confirmWindowMs, forbidOld)
        if (runId !== loginRunId) return
        if (settled) {
          await finishLoginSuccess(runId, false)
          return
        }
        // 2) Only explicit local IPC/session-lock conflicts get ONE polite retry
        //    with a fresh QR; passport post-QR errors never spam a fresh QR loop.
        if (outcome.postQrKind === 'transient' && postQrRetries < maxPostQrRetries) {
          const delay = Math.max(retryBaseMs * 2, 1500)
          if (Date.now() - startedAt + delay < budgetMs) {
            postQrRetries++
            clearLoginQr()
            publishLogin({
              state: 'starting',
              message: `扫码后本地登录服务短暂冲突，${Math.max(1, Math.round(delay / 1000))} 秒后自动重新获取二维码（重试 ${postQrRetries}/${maxPostQrRetries}）…`,
              qrAsset: null,
              startedAt
            })
            await sleepLoginBackoff(delay, runId)
            if (runId !== loginRunId) return
            continue
          }
        }
        clearLoginQr()
        // Keep switchSourceUserId + lastFlowAfterSwitch on switch failures so
        // "刷新二维码" continues switching and anti-bounce protection stays live.
        if (!lastFlowAfterSwitch) switchSourceUserId = null
        publishLogin({
          state: 'failed',
          message: lastFlowAfterSwitch
            ? (outcome.postQrKind === 'passport'
              ? `换号扫码后官方登录接口未通过验证（${shortDetail}），可能是网关限流/风控（如 HTTP 403）。已停止自动换码重试：若刚确认过可稍等自动同步，或等待 1–2 分钟冷却后点击“刷新二维码”继续换号（冷却期未过“在终端登录”同样会失败）。`
              : `换号扫码后登录未完成（${shortDetail}），暂未确认到新账号凭证。若刚在手机上确认可稍候（生效会自动同步）；否则请点击“刷新二维码”继续换号，或点“在终端登录”查看官方原文。`)
            : (outcome.postQrKind === 'passport'
              ? `扫码后官方登录接口未通过验证（${shortDetail}）。通常是官方网关限流/风控（如 HTTP 403），已停止自动重试：请等待 1–2 分钟冷却后再点击“刷新二维码”（冷却期未过“在终端登录”同样会失败）。`
              : `扫码后登录未完成（${shortDetail}），未确认到已生效的登录凭证。请确认手机豆包 App 已点“确认登录”；若已确认可稍等片刻（凭证生效会自动同步），或点击“刷新二维码”重试，亦可点击下方“在终端登录”。`),
          qrAsset: null,
          startedAt
        })
        return
      }

      // From here on, ONLY pre-QR failures (`!outcome.postQr`) or QR-expiry cycling.
      lastExpired = Boolean(outcome.expired)
      lastPassportFailure = !lastExpired && !loginTransientOutput(outcome.output, outcome.code, outcome.spawnError) && loginPassportFailureOutput(outcome.output)
      let nextDelay: number | null = null
      if (lastExpired && autoQrRefreshes < maxAutoQrRefreshes) {
        autoQrRefreshes++
        nextDelay = Math.min(1200, retryBaseMs)
      } else if (!lastExpired && loginTransientOutput(outcome.output, outcome.code, outcome.spawnError)) {
        const nextTransient = transientRetries + 1
        const localBudgetMs = Math.min(budgetMs, 90000)
        const delay = Math.min(retryBaseMs * Math.min(nextTransient, 4), 10000)
        if (nextTransient <= maxTransientRetries && Date.now() - startedAt + delay < localBudgetMs) {
          transientRetries = nextTransient
          nextDelay = delay
        }
      } else if (lastPassportFailure && passportRetries < maxPassportRetries) {
        const delay = Math.min(Math.max(retryBaseMs, 1000), 5000)
        passportRetries++
        nextDelay = delay
      }

      if (nextDelay !== null && Date.now() - startedAt + nextDelay < budgetMs) {
        const elapsed = Math.max(1, Math.round((Date.now() - startedAt) / 1000))
        clearLoginQr()
        const message = lastExpired
          ? `二维码已过期，正在自动获取新二维码（自动换码 ${autoQrRefreshes}/${maxAutoQrRefreshes} 次）…`
          : passportRetries > 0 && loginPassportFailureOutput(outcome.output) && !loginTransientOutput(outcome.output, outcome.code, outcome.spawnError)
            ? `官方登录接口暂时未通过验证，${Math.round(nextDelay / 1000) || 1} 秒后进行最后 1 次自动重试（原因：${formatCliFailureDetail(outcome.output, outcome.code, outcome.spawnError).slice(0, 80)}）…`
            : transientRetries > 0 && loginTransientOutput(outcome.output, outcome.code, outcome.spawnError)
              ? `本地登录服务正在启动或释放会话锁，自动重试获取二维码（第 ${transientRetries}/${maxTransientRetries} 次，已等待 ${elapsed}s）…`
              : `正在等待豆包后台服务准备就绪（已等待 ${elapsed}s）…`
        publishLogin({ state: 'starting', message, qrAsset: null, startedAt })
        await sleepLoginBackoff(nextDelay, runId)
        if (runId !== loginRunId) return
        continue
      }

      switchInProgress = false
      // Preserve the switch anchor on switch failure so subsequent "刷新二维码"
      // and identity probes never treat the old account as switch success.
      if (!lastFlowAfterSwitch) switchSourceUserId = null
      clearLoginQr()
      const shortDetail = formatCliFailureDetail(outcome.output, outcome.code, outcome.spawnError)
      publishLogin({
        state: lastExpired ? 'expired' : 'failed',
        message: lastExpired
          ? `二维码多次过期未完成扫码（已自动换码 ${autoQrRefreshes} 次）。请准备好豆包 App 后点击“刷新二维码”获取新二维码，或点击下方“在终端登录”。`
          : lastPassportFailure
            ? `官方登录接口暂时未通过验证（${shortDetail}）。通常是刚退出旧账号或频繁重试触发了官方网关限流/风控（如 HTTP 403），并非面板卡死。已停止自动重试以免加重拦截：请等待 1–2 分钟限流冷却后再点击“刷新二维码”。注意“在终端登录”也走同一个官方出码接口，冷却期未过同样会失败。`
            : `未能获取登录二维码（尝试 ${attempt} 次）：${shortDetail}。请点击“刷新二维码”重试，或点击下方“在终端登录”用官方终端完成登录。`,
        qrAsset: null,
        startedAt
      })
      return
    }
  } catch (error) {
    if (runId !== loginRunId) return
    switchInProgress = false
    clearLoginQr()
    publishLogin({
      state: 'failed',
      message: `登录流程异常中断：${error instanceof Error ? error.message : String(error)}。请点击“刷新二维码”重试。`,
      qrAsset: null,
      startedAt
    })
  }
}

function startLoginInternal(forceRestart: boolean, fromAutoResume = false): DoubaoLoginState {
  if (!existsSync(DOUBAO_EXE)) {
    return publishLogin({ state: 'failed', message: `未找到官方豆包 CLI：${DOUBAO_EXE}`, qrAsset: null, startedAt: null })
  }
  if (!forceRestart) {
    if (switchInProgress) return loginState
    if (loginProcess && loginProcess.exitCode === null && (loginState.state === 'starting' || loginState.state === 'qr')) return loginState
  }
  orphanTrack = null
  interruptedRestorePending = false
  if (!fromAutoResume) autoResumedStartingCount = 0
  // Resuming an unfinished switch via "刷新二维码" must keep switch semantics.
  const resumeSwitch = forceRestart && (switchInProgress || lastFlowAfterSwitch)
  // Invalidate any previous background loop without publishing an intermediate
  // 'cancelled' state over the new 'starting' state.
  loginRunId++
  const runId = loginRunId
  clearLoginTimers()
  const previousChild = loginProcess
  loginProcess = null
  if (previousChild) void killLoginChild(previousChild)
  modelRefreshGeneration++
  statusCache = null
  clearLoginQr()
  const startedAt = Date.now()
  lastFlowAfterSwitch = resumeSwitch
  publishLogin({
    state: 'starting',
    message: resumeSwitch ? '正在继续换号：确认旧账号已退出并获取新二维码…' : '正在启动官方豆包 CLI 登录并获取二维码…',
    qrAsset: null,
    startedAt
  })
  if (resumeSwitch) {
    switchInProgress = true
    if (!switchSourceUserId) switchSourceUserId = lastAuthUserId
    void (async () => {
      try {
        const out = await ensureLoggedOutForSwitch(runId, startedAt, envMs('DOUBAO_ACP_SWITCH_LOGOUT_BUDGET_MS', 120000, 1000), false)
        if (out.cancelled || runId !== loginRunId) return
        if (!out.ok) {
          switchInProgress = false
          publishLogin({
            state: 'failed',
            message: `换号前退出旧账号未完成（${out.detail.slice(-160)}）。请在终端运行 doubao logout 确认已退出后再重试。`,
            qrAsset: null,
            startedAt
          })
          return
        }
        publishLogin({ state: 'starting', message: '旧账号已退出，正在请求官方新登录二维码…', qrAsset: null, startedAt })
        await runLoginFlow(runId, true)
      } catch (error) {
        if (runId !== loginRunId) return
        switchInProgress = false
        publishLogin({ state: 'failed', message: `换号刷新中断：${error instanceof Error ? error.message : String(error)}`, qrAsset: null, startedAt })
      }
    })()
  } else {
    switchInProgress = false
    switchSourceUserId = null
    void runLoginFlow(runId, false)
  }
  return loginState
}

async function startLogin(): Promise<DoubaoLoginState> {
  return startLoginInternal(false)
}

/**
 * Fallback sign-in path: launch official `doubao login --qr=full` inside a real
 * terminal window so the character QR and verbatim CLI errors are visible and
 * Ctrl+C runs the official cancel hook (it still uses the same passport endpoint
 * and does not bypass a 403 cooldown). Meanwhile this worker
 * polls `auth status` (every 3s, bounded to 3 minutes max, cancellable any time)
 * and settles via finishLoginSuccess() once a verified new account appears.
 */
function openTerminalLogin(): DoubaoLoginState {
  if (!existsSync(DOUBAO_EXE)) {
    return publishLogin({ state: 'failed', message: `未找到官方豆包 CLI：${DOUBAO_EXE}`, qrAsset: null, startedAt: null })
  }
  // Preserve switch context before cancelling any embedded login child.
  const prevSwitchSource = switchSourceUserId ?? lastAuthUserId
  const wasSwitchFlow = switchInProgress || lastFlowAfterSwitch
  orphanTrack = null
  interruptedRestorePending = false
  autoResumedStartingCount = 0
  const child = loginProcess
  loginProcess = null
  loginRunId++
  const runId = loginRunId
  switchInProgress = false
  modelRefreshGeneration++
  clearLoginTimers()
  clearLoginQr()
  if (child && child.exitCode === null) void killLoginChild(child)

  switchSourceUserId = prevSwitchSource
  lastFlowAfterSwitch = wasSwitchFlow

  try {
    if (IS_WIN) {
      const scriptPath = join(tmpdir(), `doubao-acp-login-${process.pid}-${Date.now()}.cmd`)
      const script = [
        '@echo off',
        'chcp 65001 >nul',
        'title Doubao CLI Login',
        'echo ============================================',
        'echo   Doubao CLI QR Login',
        'echo ============================================',
        `"${DOUBAO_EXE}" login --qr=full`,
        'echo.',
        'echo [Done] Check the message above. You can close this window.',
        'timeout /t 30 /nobreak >nul'
      ].join('\r\n') + '\r\n'
      writeFileSync(scriptPath, script, 'utf8')
      const term = spawn('cmd.exe', ['/d', '/s', '/c', `start "DoubaoLogin" "${scriptPath}"`], {
        detached: true,
        stdio: 'ignore',
        windowsHide: false,
        windowsVerbatimArguments: true
      })
      term.on('error', () => undefined)
      term.unref()
      const cleanupTimer = setTimeout(() => { try { rmSync(scriptPath, { force: true }) } catch { /* best effort */ } }, 90000)
      cleanupTimer.unref?.()
    } else if (IS_MAC) {
      const safeExe = DOUBAO_EXE.replace(/"/g, '\\"')
      const term = spawn('osascript', [
        '-e', `tell application "Terminal" to do script "${safeExe} login --qr=full"`,
        '-e', 'tell application "Terminal" to activate'
      ], { detached: true, stdio: 'ignore' })
      term.on('error', () => undefined)
      term.unref()
    } else {
      const term = spawn('x-terminal-emulator', ['-e', DOUBAO_EXE, 'login', '--qr=full'], { detached: true, stdio: 'ignore' })
      term.on('error', () => undefined)
      term.unref()
    }
  } catch (error) {
    switchSourceUserId = null
    return publishLogin({
      state: 'failed',
      message: `无法自动打开系统终端（${error instanceof Error ? error.message : String(error)}）。请手动在终端运行 doubao login --qr=full 完成登录（可直接看到二维码与官方报错，可按 Ctrl+C 优雅取消）。`,
      qrAsset: null,
      startedAt: null
    })
  }

  const startedAt = Date.now()
  publishLogin({
    state: 'starting',
    message: '已打开官方终端窗口（doubao login --qr=full），二维码直接显示在该窗口中，请用豆包 App 扫码确认（如遇报错可直接看到官方原文，或按 Ctrl+C 优雅取消）。插件每 3 秒自动检测登录结果，成功后自动更新模型与状态。',
    qrAsset: null,
    startedAt
  })

  const timeoutMs = envMs('DOUBAO_ACP_TERMINAL_LOGIN_TIMEOUT_MS', 180000, 3000)
  const deadline = startedAt + timeoutMs
  const tick = async (): Promise<void> => {
    if (runId !== loginRunId || loginState.state !== 'starting') return
    let probeUserId: string | null = null
    let probeOk = false
    try {
      const probe = await readAuth(false)
      probeOk = probe.state === 'ok'
      probeUserId = probe.userId ?? null
    } catch { /* keep polling until deadline */ }
    if (runId !== loginRunId || loginState.state !== 'starting') return
    const bouncedOld = Boolean(switchSourceUserId && probeUserId && probeUserId === switchSourceUserId && lastFlowAfterSwitch)
    if (probeOk && probeUserId && !bouncedOld) {
      await finishLoginSuccess(runId, false).catch(() => undefined)
      return
    }
    if (Date.now() >= deadline) {
      // Keep switch context for switch flows so a late terminal login (or clicking
      // 刷新二维码 afterwards) still converges instead of dropping the anchor.
      if (!wasSwitchFlow) switchSourceUserId = null
      lastFlowAfterSwitch = wasSwitchFlow
      interruptedRestorePending = false
      publishLogin({
        state: wasSwitchFlow ? 'expired' : 'idle',
        message: wasSwitchFlow
          ? '终端换号监测已超时，已停止定时轮询。若你稍后在终端完成扫码登录，身份探针会自动同步为已登录；也可点击“刷新二维码”在面板内继续换号。'
          : '终端登录监测已超时（3 分钟内未确认到新账号登录），已停止终端专属轮询。若你稍后在终端完成扫码，插件的全局身份探针仍会自动识别；也可点击“登录 CLI”在面板内重新登录。',
        qrAsset: null,
        startedAt: loginState.startedAt
      })
      return
    }
    loginTimeout(3000, () => { void tick() })
  }
  loginTimeout(3000, () => { void tick() })
  return loginState
}

async function switchAccount(): Promise<DoubaoLoginState> {
  // Never interrupt an in-flight switch (double click / panel remount retry).
  if (switchInProgress) return loginState
  if (loginProcess && loginProcess.exitCode === null && loginState.state === 'starting' && lastFlowAfterSwitch) return loginState
  if (!existsSync(DOUBAO_EXE)) {
    return publishLogin({ state: 'failed', message: `未找到官方豆包 CLI：${DOUBAO_EXE}`, qrAsset: null, startedAt: null })
  }
  loginRunId++
  const runId = loginRunId
  clearLoginTimers()
  const previousChild = loginProcess
  loginProcess = null
  if (previousChild) void killLoginChild(previousChild)

  switchInProgress = true
  lastFlowAfterSwitch = true
  orphanTrack = null
  interruptedRestorePending = false
  autoResumedStartingCount = 0
  switchSourceUserId = lastAuthUserId ?? switchSourceUserId
  modelRefreshGeneration++
  clearLoginQr()
  const startedAt = Date.now()
  publishLogin({
    state: 'starting',
    message: '正在切换账号：正在退出旧账号并准备登录二维码，二维码生成后会自动显示…',
    qrAsset: null,
    startedAt
  })

  void (async () => {
    try {
      await withdrawUsageDisplay({ state: 'unknown', detail: '', userId: null }, '正在切换豆包账号，旧账号额度已撤下。')
      if (runId !== loginRunId) return
      const dir = await shimDir()
      pendingModelPreference = readLastModelPreference(dir) ?? modelPreference(readAccountModelState(dir))
      clearAccountModelState(dir)

      // Strictly confirm `auth status` reports logged-out (`failed`) before
      // spawning `doubao login`. Calling `login` while still logged in makes the
      // official CLI exit 0 in 0.16s with "登录成功，账号已通过验证" and NO QR.
      const out = await ensureLoggedOutForSwitch(runId, startedAt, envMs('DOUBAO_ACP_SWITCH_LOGOUT_BUDGET_MS', 180000, 1000), false)
      if (out.cancelled || runId !== loginRunId) return
      if (!out.ok) {
        switchInProgress = false
        if (!lastFlowAfterSwitch) switchSourceUserId = null
        publishLogin({
          state: 'failed',
          message: `官方退出旧账号未完成确认（${out.detail.slice(-160)}），未继续请求二维码以免退回原账号。请在终端运行 doubao logout 确认退出后，再点击“引导换号”。`,
          qrAsset: null,
          startedAt
        })
        return
      }

      // IMPORTANT: do NOT call fenceAccountSessions() here. Killing the active
      // bridge before QR display caused this panel's host chat to reconnect and
      // wipe the QR. Fencing runs only AFTER a confirmed cross-account switch.
      statusCache = null
      publishLogin({
        state: 'starting',
        message: '旧账号已退出，正在请求官方登录二维码（后台服务重启期间会自动重试）…',
        qrAsset: null,
        startedAt
      })
      await runLoginFlow(runId, true)
    } catch (error) {
      if (runId !== loginRunId) return
      switchInProgress = false
      if (!lastFlowAfterSwitch) switchSourceUserId = null
      publishLogin({
        state: 'failed',
        message: `换号流程中断：${error instanceof Error ? error.message : String(error)}。请点击“刷新二维码”继续换号或“登录 CLI”重新登录。`,
        qrAsset: null,
        startedAt
      })
    }
  })()
  return loginState
}

async function checkActiveIdentity(): Promise<void> {
  if (identityMonitorBusy) return
  // Any login state restored from a previous worker (QR on screen OR a `starting`
  // stage such as switch-prep / post-scan settle / backoff) has no child handle in
  // THIS instance, so monitor it via auth identity polling (+ PID liveness).
  const trackingOrphan = orphanTrack !== null && !loginProcess
  if (!trackingOrphan && loginActive()) return
  identityMonitorBusy = true
  try {
    if (trackingOrphan && orphanTrack) {
      const track = orphanTrack
      const now = Date.now()
      const qrIssuedAt = track.issuedAt ?? lastQrIssuedAt
      const expired = track.kind === 'qr'
        ? (qrIssuedAt !== null && now - qrIssuedAt > restoredQrMaxAgeMs())
        : (now - track.startedAt > orphanStartingMaxMs())
      if (expired) {
        orphanTrack = null
        switchInProgress = false
        const wasSwitch = lastFlowAfterSwitch
        publishLogin({
          state: 'expired',
          message: wasSwitch
            ? '当前换号等待已超时且未完成登录。点击“刷新二维码”会自动继续换号流程获取新二维码。'
            : '当前登录等待已超时（二维码失效或登录未完成），请点击“刷新二维码”或“登录 CLI”重新获取二维码。',
          qrAsset: null,
          startedAt: loginState.startedAt
        })
        clearLoginQr()
        return
      }
      const probe = await currentActiveAuth(false)
      if (loginProcess) return // a new local flow took ownership while probing
      if (probe.auth.state === 'ok') {
        // Never settle a switch flow on the OLD account bouncing back.
        const bouncedOld = Boolean(lastFlowAfterSwitch && switchSourceUserId && probe.auth.userId === switchSourceUserId)
        if (!bouncedOld) {
          orphanTrack = null
          await finishLoginSuccess(loginRunId, false)
          return
        }
      }
      // Identity not settled: if we KNOW the previous instance's `doubao login`
      // PID and it has exited, give credentials a brief grace window and then
      // auto-resume the flow (bounded to 2 resumptions) instead of hanging.
      // When loginPid is unknown we stay conservative (never spawn a rival CLI).
      if (track.loginPid) {
        const alive = isProcessAlive(track.loginPid)
        if (alive === false) {
          track.deadPidStrikes++
          if (track.deadPidStrikes >= 2 && Date.now() - track.observedSince >= orphanAutoResumeMs()) {
            if (autoResumedStartingCount < 2 && !loginProcess) {
              autoResumedStartingCount++
              orphanTrack = null
              publishLogin({
                state: 'starting',
                message: lastFlowAfterSwitch
                  ? '检测到原后台登录进程已结束，正在自动接续换号并获取新二维码（无需重复点击）…'
                  : '检测到原后台登录进程已结束，正在自动接续登录并获取新二维码（无需重复点击）…',
                qrAsset: null,
                startedAt: Date.now()
              })
              startLoginInternal(true, true)
              return
            }
            orphanTrack = null
            switchInProgress = false
            const wasSwitch = lastFlowAfterSwitch
            clearLoginQr()
            publishLogin({
              state: 'expired',
              message: wasSwitch
                ? '后台登录进程已结束且未完成换号。请点击“刷新二维码”继续换号获取新二维码（无需重新走退出步骤）。'
                : '后台登录进程已结束，未检测到完成的登录。请点击“登录 CLI”或“刷新二维码”重新获取二维码。',
              qrAsset: null,
              startedAt: loginState.startedAt
            })
            return
          }
        } else {
          track.deadPidStrikes = 0
        }
      }
      if (probe.observation.transitioned) await refreshModelsForObservation(probe.observation)
      if (probe.observation.transitioned && probe.observation.verifiedUserId) {
        await pushUsageStatus(true)
      }
      return
    }

    const probe = await currentActiveAuth(false)

    // Reconcile stale leftover `idle` cards (e.g. persisted "后台重启中断" from an
    // older worker while the background login actually succeeded afterwards).
    if (loginState.state === 'idle' && interruptedRestorePending && !switchInProgress) {
      interruptedRestorePending = false
      if (probe.auth.state === 'ok') {
        const stillOld = Boolean(lastFlowAfterSwitch && switchSourceUserId && probe.auth.userId === switchSourceUserId)
        if (stillOld) {
          publishLogin({
            state: 'expired',
            message: `换号尚未完成，当前仍是原账号登录${probe.auth.userId ? `（用户 ${probe.auth.userId}）` : ''}。点击“刷新二维码”继续换号，或重新点击“引导换号”。`,
            qrAsset: null,
            startedAt: loginState.startedAt
          })
          return
        }
        await finishLoginSuccess(loginRunId, false)
        return
      }
      const wasSwitch = lastFlowAfterSwitch && Boolean(switchSourceUserId)
      publishLogin({
        state: wasSwitch ? 'expired' : 'idle',
        message: wasSwitch
          ? '上次换号未在后台完成，当前未检测到新账号登录。点击“刷新二维码”可继续换号获取新二维码。'
          : loginState.message.includes('后台重启中断')
            ? '上次登录未完成，当前未检测到已登录会话。请点击“登录 CLI”扫码登录。'
            : loginState.message,
        qrAsset: null,
        startedAt: loginState.startedAt
      })
    }

    // Open switch context + verified login now shows a DIFFERENT (new) account:
    // late credential settle after a post-QR error/expiry, or login completed in
    // a separate terminal window — converge to signed-in automatically.
    if (
      lastFlowAfterSwitch &&
      switchSourceUserId &&
      (loginState.state === 'failed' || loginState.state === 'expired' || loginState.state === 'idle') &&
      !switchInProgress &&
      probe.auth.state === 'ok' &&
      probe.auth.userId &&
      probe.auth.userId !== switchSourceUserId
    ) {
      await finishLoginSuccess(loginRunId, false)
      return
    }

    if (probe.observation.transitioned) await refreshModelsForObservation(probe.observation)
    if (probe.observation.transitioned && probe.observation.verifiedUserId) {
      await pushUsageStatus(true)
    }
  } finally {
    identityMonitorBusy = false
  }
}

/** Narrow integration hooks for the repository's fake-CLI tests. */
export const testHooks = {
  loginState: (): DoubaoLoginState => loginState,
  startLogin,
  startLoginInternal,
  restorePersistedLoginState,
  stopLogin,
  switchAccount,
  openTerminalLogin,
  loginTransientOutput,
  loginPassportFailureOutput,
  clearLoginQr,
  qrPathFromOutput,
  publishQr,
  readAuth,
  buildUsage,
  setUsageCookie,
  cookieAccountId,
  pushUsageStatus,
  checkActiveIdentity,
  runtimeHealth,
  fenceAccountSessions,
  parseAccountModels,
  refreshAccountModelsForTest: (userId: string) => {
    const generation = ++modelRefreshGeneration
    return refreshAccountModels(userId, generation)
  },
  readAccountModelState: async () => readAccountModelState(await shimDir()),
  readBridgeForTest: (shimPath: string, dbPath: string) => readBridge(shimPath, dbPath),
  analyzeCliStorage: (path: string | null) => analyzeCliStorage(path),
  repairCliStorage: (path: string, targetBytes?: number) => repairCliStorage(path, targetBytes),
  cliStorageConstants: () => ({
    limit: CLI_STORAGE_LIMIT,
    warn: CLI_STORAGE_WARN,
    target: CLI_STORAGE_REPAIR_TARGET
  }),
  invalidateModelRefresh: () => { modelRefreshGeneration++ }
}

export default function activate(orca: OrcaWorkerApi): void {
  api = orca
  restorePersistedLoginState()
  // Fast post-activation reconciliation: if a previous worker left an interrupted
  // login card while the CLI is ALREADY signed in (or an orphan login is running),
  // settle it within ~0.8s instead of making the user click or wait for full ticks.
  if (interruptedRestorePending || orphanTrack || (lastFlowAfterSwitch && switchSourceUserId)) {
    const startupReconcileTimer = setTimeout(() => {
      if (interruptedRestorePending || orphanTrack || (lastFlowAfterSwitch && switchSourceUserId)) {
        void checkActiveIdentity().catch(() => undefined)
      }
    }, 800)
    startupReconcileTimer.unref?.()
    disposers.push(() => clearTimeout(startupReconcileTimer))
  }
  orca.panels.handle('doubao.status', async (input) => buildStatus(input?.force === true))
  orca.panels.handle('doubao.usage', async (input) => pushUsageStatus(input?.force === true))
  orca.panels.handle('doubao.usage.cookie.set', async (input) => setUsageCookie(input?.cookie ?? ''))
  orca.panels.handle('doubao.login.state', async () => loginState)
  orca.panels.handle('doubao.login.start', async () => startLogin())
  orca.panels.handle('doubao.login.cancel', async () => stopLogin('cancelled', '已取消本次登录；未对现有已登录账号执行额外退出。'))
  orca.panels.handle('doubao.login.refresh', async () => startLoginInternal(true))
  orca.panels.handle('doubao.login.terminal', async () => openTerminalLogin())
  orca.panels.handle('doubao.account.switch', async ({ confirmed }) => {
    if (confirmed !== true) throw new Error('换号必须由面板明确确认')
    return switchAccount()
  })

  orca.commands.register('doubao.check', async () => {
    const s = await buildStatus(true)
    const storageLabel = s.storage.state === 'full' ? '已满' : s.storage.state === 'warn' ? '接近上限' : '正常'
    return [
      `豆包 CLI：${s.cli.exists ? '已安装' : '缺失'}（${s.cli.path}）`,
      `插件：${s.env.pluginVersion}；官方运行时硬链接：${s.runtime.state === 'ok' ? '未发现' : s.runtime.linked.map((item) => `${item.path} nlink=${item.links}`).join('，')}`,
      `登录：${s.auth.state} - ${s.auth.detail}`,
      `Shim：${s.shim.exists ? `已安装，${Math.round(s.shim.bytes / 1024)} KB` : '缺失'}（${s.shim.path}）`,
      `桥接：${s.bridge.active ? '已接管 Kimi 槽位' : '未接管'} - ${s.bridge.note}`,
      `CLI 本地存储：${s.storage.exists ? `${Math.round(s.storage.bytes / 1024)} KB / ${Math.round(s.storage.limitBytes / 1024)} KB（${storageLabel}；孤立 choices ${s.storage.orphanChoices} 条，轮次回执 ${s.storage.turnRecords} 条）` : '未找到'}`
    ].join('\n')
  })

  orca.commands.register('doubao.usage', async () => {
    const u = await pushUsageStatus(true)
    if (!u.ok) return `豆包额度不可用：${u.error ?? '未知错误'}`
    const reset = u.quota.resetAt ? new Date(u.quota.resetAt).toLocaleString('zh-CN') : '未知'
    return [
      `套餐：${u.quota.plan || '未知'}`,
      `剩余：${u.quota.remaining.toLocaleString()}（套餐 ${u.quota.packageRemaining.toLocaleString()} + 赠送 ${u.quota.giftRemaining.toLocaleString()}）`,
      `套餐已用：${u.quota.packageUsed.toLocaleString()}/${u.quota.packageTotal.toLocaleString()}（${Math.round(u.quota.packageUsedPercent)}%），刷新时间 ${reset}`,
      `近 30 天：${u.spend.points.toFixed(2)} 点 / ${u.spend.entries} 条；今日 ${u.spend.today.toFixed(2)} 点`,
      `按模型：${u.spend.byModel.map((m) => `${m.name} ${m.points.toFixed(2)}`).join('，') || '无'}`,
      '原始 token 数：豆包 ACP 未透出；点数即按 token 折算的额度指标'
    ].join('\n')
  })

  orca.commands.register('doubao.install', async () => {
    const result = await patchOverride(join(await shimDir(), SHIM_NAME))
    orca.log(result.steps.join(' | '))
    return result.steps.join('\n')
  })

  void buildStatus(true)
    .then((s) =>
      orca.host.call('statusBar.update', {
        id: 'doubao-status',
        text: s.bridge.active && s.auth.state === 'ok' ? '豆包 OK' : '豆包',
        tone: s.bridge.active && s.auth.state === 'ok' ? 'success' : 'warning',
        tooltip: s.bridge.active ? '豆包 ACP 桥接已接管 Kimi 槽位' : '豆包 ACP 桥接尚未接管'
      })
    )
    .catch(() => undefined)

  void pushUsageStatus(true).catch(() => undefined)
  // The status-bar slot may not be registered yet when the worker activates
  // during a plugin reload. Retry once the host has painted its chrome.
  for (const delay of [1500, 8000, 30000]) {
    const timer = setTimeout(() => void pushUsageStatus(false).catch(() => undefined), delay)
    timer.unref?.()
    disposers.push(() => clearTimeout(timer))
  }
  const usageTimer = setInterval(() => void pushUsageStatus(false).catch(() => undefined), 10 * 60 * 1000)
  usageTimer.unref?.()
  // External `doubao login/logout` has no plugin event. A lightweight identity
  // probe closes that gap: on any unknown or changed identity the old quota is
  // withdrawn, and only a newly verified user may trigger a forced refresh.
  const identityTimer = setInterval(() => void checkActiveIdentity().catch(() => undefined), 5000)
  identityTimer.unref?.()
  disposers.push(() => clearInterval(identityTimer))

  orca.panels.handle('doubao.install', async () => {
    const result = await patchOverride(join(await shimDir(), SHIM_NAME))
    orca.panels.post('doubao.changed', await buildStatus(true))
    orca.log(result.steps.join(' | '))
    return result
  })

  orca.panels.handle('doubao.restore', async () => {
    const result = await patchOverride(null)
    orca.panels.post('doubao.changed', await buildStatus(true))
    orca.log(result.steps.join(' | '))
    return result
  })

  orca.panels.handle('doubao.effort.set', async ({ effort }) => {
    const path = join(await shimDir(), EFFORT_NAME)
    return writeEffort(path, effort)
  })

  orca.panels.handle('doubao.storage.repair', async ({ confirmed }) => {
    if (confirmed !== true) throw new Error('清理 CLI 本地存储必须由面板明确确认')
    const auth = await readAuth(false)
    const path = findCliStoragePath(auth.userId ?? observedAuthUserId ?? null)
    if (!path) return { ok: false, steps: ['未找到 CLI 账号存储目录（doubao-cli-pc-login）'] }
    const result = repairCliStorage(path)
    statusCache = null
    orca.panels.post('doubao.changed', await buildStatus(true))
    orca.log(result.steps.join(' | '))
    return result
  })

  orca.panels.handle('doubao.logs', async ({ lines }) => ({
    text: tail(join(await shimDir(), 'logs', 'shim.log'), Math.max(1, Math.min(lines ?? 30, 200))).join('\n')
  }))
}

/** True when Orca's kimi slot still launches our shim, i.e. this plugin is in
 *  active use. Read-only; a missing/unreadable DB counts as "not wired". */
async function bridgeStillWired(): Promise<boolean> {
  try {
    if (!existsSync(DB)) return false
    const { DatabaseSync } = await import('node:sqlite')
    const db = new DatabaseSync(DB, { readOnly: true })
    try {
      const row = db.prepare("select payload from profile_state_documents where domain='settings'").get() as
        | { payload: string }
        | undefined
      if (!row) return false
      const settings = JSON.parse(row.payload) as { agentCmdOverrides?: Record<string, string> }
      const override = settings.agentCmdOverrides?.kimi
      if (!override) return false
      return basename(stripQuotes(override)).toLowerCase() === SHIM_NAME.toLowerCase()
    } finally {
      db.close()
    }
  } catch {
    return false
  }
}

/** Orca calls this when the worker stops — including an ordinary dev reload.
 *  Release timers here, but delete files ONLY when the bridge is no longer
 *  wired: unloading/rolling back is explicit, while a reload must never
 *  delete the shim (or its logs) that the live Kimi slot is still launching. */
export async function deactivate(): Promise<void> {
  modelRefreshGeneration++
  for (const dispose of disposers.splice(0)) {
    try {
      dispose()
    } catch {
      // best effort
    }
  }
  try {
    if (!(await bridgeStillWired())) cleanupPluginArtifacts({ shimDir: await shimDir() })
  } catch {
    // best effort
  }
  loginRunId++
  // Do NOT clear switchInProgress / lastFlowAfterSwitch state before persisting,
  // and NEVER kill the in-flight `doubao login` child or delete its QR PNG on
  // unload. Orca's dev watcher reloads the plugin host the moment `publishQr`
  // writes a PNG into `pluginDir()/assets/`; killing the child and deleting the
  // PNG here made every fresh QR flash once and vanish (v0.4.4 field report).
  // The surviving child + QR asset are picked up by restorePersistedLoginState()
  // in the next worker instance and settled by the 5 s identity probe.
  switchInProgress = false
  try { persistLoginState(loginState) } catch { /* persist latest child pid for next worker */ }
  clearLoginTimers()
  if (loginTimer) { clearTimeout(loginTimer); loginTimer = null }
  api = null
  usageGeneration++
  usagePresentationTicket++
  observedAuthUserId = undefined
  lastAuthUserId = null
  accountChangeObserved = false
  statusCache = null
  usageCache = null
}
