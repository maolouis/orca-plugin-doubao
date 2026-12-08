// Doubao ACP Bridge worker: diagnose, install/repair, rollback, deactivate.
// Runs in Orca's trusted-worker (a plain Node process). It manages only files
// the plugin owns; Orca's profile-state.db is opened READ-ONLY for status, and
// the agentCmdOverrides.kimi wiring is applied by the person in Orca's Settings
// UI (directory policy forbids plugins writing Orca's private databases).
import type { OrcaWorkerApi } from 'orca/worker'
import type { DoubaoAction, DoubaoStatus, DoubaoUsage } from './protocol'
import { existsSync, readFileSync, statSync, mkdirSync, copyFileSync, readdirSync, renameSync, writeFileSync, rmSync } from 'node:fs'
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const LOCALAPPDATA = process.env.LOCALAPPDATA ?? join(process.env.USERPROFILE ?? '', 'AppData', 'Local')
const APPDATA = process.env.APPDATA ?? join(process.env.USERPROFILE ?? '', 'AppData', 'Roaming')

/** Native Doubao CLI executable. The npm `doubao.cmd` wrapper hangs without a TTY, so never use it. */
const DOUBAO_EXE = join(LOCALAPPDATA, 'doubao_cli', 'app', 'current', 'doubao.exe')
/** Where the shim is installed unless the person points `shimDir` somewhere else. */
const DEFAULT_SHIM_DIR = join(LOCALAPPDATA, 'doubao-acp', 'bin')
const SHIM_NAME = 'doubao-acp-shim.exe'
const SHIM_ASSET = join('assets', SHIM_NAME)
/** Orca's directory rejects executables inside the tagged commit, so marketplace installs fetch the pinned release asset. */
const SHIM_RELEASE_URL = 'https://github.com/maolouis/orca-plugin-doubao/releases/download/v0.3.12/doubao-acp-shim.exe'
const SHIM_SHA256 = '7f340b832c50f88850c015334a2adcf004b2e06d9fb2f7168264c06a251582f3'
const EFFORT_NAME = 'doubao-acp-effort.txt'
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
const BACKUP_ROOT = join(LOCALAPPDATA, 'doubao-acp', 'backups')
/** Orca keeps its state under %APPDATA%\orca (a junction on machines that moved it). */
const DB = join(APPDATA, 'orca', 'profiles', 'local-default', 'profile-state.db')
/** Cookie header copied from the signed-in Doubao desktop profile. */
const USAGE_COOKIE = join(LOCALAPPDATA, 'doubao-acp', 'doubao-cookie.txt')
const USAGE_BASE = 'https://www.doubao.com'
const USAGE_QUERY =
  '?version_code=20800&language=zh&device_platform=web&doubao_device_platform=web&aid=497858&os=&real_aid=497858&pkg_type=release_version&pc_version=0.1.0&doubao_pc_version=0.1.0&region=&sys_region=&samantha_web=1&web_platform=desktop&use-olympus-account=1'
const TOKEN_NOTE =
  '豆包 ACP 不向 Orca 透出原始 token 数，公开配额接口也只返回“按 token 折算”的点数。面板显示的是点数；要精确 token，需要 CLI/ACP 先暴露 ext.context_window_usage。'

let api: OrcaWorkerApi | null = null
let statusCache: { at: number; status: DoubaoStatus } | null = null
let usageCache: { at: number; usage: DoubaoUsage } | null = null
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

/** The plugin's own folder: dirname of this worker file (src/worker.ts), or an installed copy. */
function pluginDir(): string {
  try {
    const candidate = dirname(dirname(fileURLToPath(import.meta.url)))
    if (existsSync(join(candidate, SHIM_ASSET))) return candidate
  } catch {
    // import.meta is unavailable outside an ES module; fall through.
  }
  const candidates: string[] = [process.cwd()]
  try {
    for (const name of readdirSync(join(APPDATA, 'orca', 'plugins'))) {
      if (!name.toLowerCase().endsWith('.doubao-acp')) continue
      const root = join(APPDATA, 'orca', 'plugins', name)
      const pointer = readFileSync(join(root, 'current'), 'utf8').trim()
      if (pointer) candidates.push(join(root, pointer))
    }
  } catch {
    // No plugins folder yet.
  }
  for (const dir of candidates) {
    if (existsSync(join(dir, SHIM_ASSET))) return dir
  }
  return candidates[0] ?? ''
}

async function shimDir(): Promise<string> {
  const configured = api ? ((await api.settings.get('shimDir')) ?? '') : ''
  const dir = String(configured).trim()
  return dir.length > 0 ? dir : DEFAULT_SHIM_DIR
}

function run(file: string, args: string[], timeoutMs: number): Promise<{ ok: boolean; text: string }> {
  return new Promise((resolve) => {
    execFile(file, args, { encoding: 'utf8', timeout: timeoutMs, windowsHide: true }, (err, stdout, stderr) => {
      const text = `${stdout ?? ''}${stderr ?? ''}`.trim()
      resolve({ ok: !err, text })
    })
  })
}

async function readBridge(shimPath: string): Promise<DoubaoStatus['bridge']> {
  const base = { dbPath: DB, dbExists: existsSync(DB), override: null as string | null, active: false, note: '' }
  if (!base.dbExists) return { ...base, note: '未找到 Orca 的 profile-state.db' }
  try {
    const { DatabaseSync } = await import('node:sqlite')
    const db = new DatabaseSync(DB, { readOnly: true })
    try {
      const row = db.prepare("select payload from profile_state_documents where domain='settings'").get() as
        | { payload: string }
        | undefined
      if (!row) return { ...base, note: 'Orca 设置记录缺失' }
      const settings = JSON.parse(row.payload) as { agentCmdOverrides?: Record<string, string> }
      const override = settings.agentCmdOverrides?.kimi ?? null
      const active = override !== null && override.toLowerCase() === shimPath.toLowerCase()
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

async function buildStatus(force = false): Promise<DoubaoStatus> {
  if (!force && statusCache && Date.now() - statusCache.at < 30000) return statusCache.status
  const dir = pluginDir()
  const shim = join(await shimDir(), SHIM_NAME)
  const shimLog = join(dirname(shim), 'logs', 'shim.log')
  const effortPath = join(dirname(shim), EFFORT_NAME)

  const cliExists = existsSync(DOUBAO_EXE)
  let auth: DoubaoStatus['auth'] = { state: 'unknown', detail: '尚未检查' }
  if (cliExists) {
    // Local check, not --verify: the online verify call occasionally answers `conflict`
    // when something else is checking at the same time, which would read as a failure.
    const result = await run(DOUBAO_EXE, ['auth', 'status'], 20000)
    const text = result.text.replace(/\s+/g, ' ').slice(0, 400)
    const transient = /conflict|无法在线复核|稍后重试|timeout/i.test(result.text)
    auth = {
      state: transient ? 'unknown' : /登录成功|已通过验证|logged in/i.test(result.text) ? 'ok' : 'failed',
      detail: text || (result.ok ? '无输出' : '命令执行失败')
    }
  } else {
    auth = { state: 'failed', detail: '未找到 doubao.exe' }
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
      pluginDir: dir,
      shimDir: dirname(shim)
    },
    cli: { path: DOUBAO_EXE, exists: cliExists },
    auth,
    shim: { path: shim, exists: shimExists, bytes, bundled: existsSync(join(dir, SHIM_ASSET)) },
    bridge: await readBridge(shim),
    effort: { current: effort.current, path: effortPath, note: effort.note },
    shimLog: { path: shimLog, exists: existsSync(shimLog), tail: tail(shimLog, 6) },
    health: bridgeHealth(shimLog)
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

function emptyUsage(error: string): DoubaoUsage {
  return {
    checkedAt: Date.now(),
    ok: false,
    error,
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
      throw new Error(
        `豆包网页登录态已失效（${text || `code ${json.code}`}）。Cookie 文件写于 ${written}。` +
          '请先在豆包桌面端重新登录，再以管理员身份运行 tools/refresh-doubao-cookie.ps1 刷新 Cookie；面板会在 1 分钟内自动重试。'
      )
    }
    throw new Error(`code ${json.code ?? '?'}: ${text || '请求失败'}`)
  }
  return json.data
}

/** Read the quota pool and recent point-consuming entries. */
async function buildUsage(force = false): Promise<DoubaoUsage> {
  if (!force && usageCache && Date.now() - usageCache.at < 5 * 60 * 1000) return usageCache.usage
  let cookie = ''
  try {
    cookie = readFileSync(USAGE_COOKIE, 'utf8').trim()
  } catch {
    cookie = ''
  }
  if (!cookie) {
    const usage = emptyUsage(`未找到 Cookie：${USAGE_COOKIE}。请运行一次 tools/refresh-doubao-cookie.ps1，从已登录的豆包会话复制凭证。`)
    usageCache = { at: Date.now(), usage }
    return usage
  }

  try {
    const overview = await postUsage('/alice/commerce/sale/subscription/overview/', {}, cookie)
    const timelineEntries: any[] = []
    let cursor: string | null = null
    let timeline: any = null
    for (let page = 0; page < 6; page++) {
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
    const packageRemaining = amount(summaries.find((s: any) => Number(s.category) === 1)?.remaining_amount)
    const giftRemaining = amount(summaries.find((s: any) => Number(s.category) === 3)?.remaining_amount)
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
      quota: {
        remaining: amount(q.total_remaining_amount),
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
    usageCache = { at: Date.now(), usage }
    return usage
  } catch (error) {
    const usage = emptyUsage(error instanceof Error ? error.message : String(error))
    // Failures are cached for a minute only, so a refreshed Cookie shows up soon.
    usageCache = { at: Date.now() - 4 * 60 * 1000, usage }
    return usage
  }
}

async function pushUsageStatus(force = false): Promise<DoubaoUsage> {
  const usage = await buildUsage(force)
  if (!api) return usage
  const text = usage.ok ? `豆包 ${compact(usage.quota.remaining)}` : '豆包 —'
  const tone = usage.ok ? (usage.quota.packageUsedPercent >= 95 ? 'danger' : usage.quota.packageUsedPercent >= 80 ? 'warning' : 'success') : 'neutral'
  const tooltip = usage.ok
    ? `豆包额度：剩余 ${usage.quota.remaining.toLocaleString()}（${usage.quota.plan}）；套餐 ${usage.quota.packageUsed.toLocaleString()}/${usage.quota.packageTotal.toLocaleString()}（已用 ${Math.round(usage.quota.packageUsedPercent)}%）；赠送剩余 ${usage.quota.giftRemaining.toLocaleString()}；今日 ${usage.spend.today.toFixed(2)} 点`
    : `豆包额度不可用：${usage.error ?? '未知错误'}`
  await api.host.call('statusBar.update', { id: 'doubao-quota', text, tone, tooltip }).catch(() => undefined)
  try {
    api.panels.post('doubao.usageChanged', usage)
  } catch {
    // The panel may be closed; the status bar update is still useful.
  }
  return usage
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
  // logs, effort (lives NEXT TO the exe), cookie, db-backup dir
  for (const p of [join(shimDir, 'logs'), join(shimDir, EFFORT_NAME), USAGE_COOKIE, BACKUP_ROOT]) {
    try {
      if (existsSync(p)) {
        rmSync(p, { recursive: true, force: true })
        removed.push(p)
      }
    } catch { /* best effort */ }
  }
  // revert an opt-in session/delete patch of the vendor CLI, if we made one
  const cliJs = join(LOCALAPPDATA, 'doubao_cli', 'app', 'current', 'resources', 'js_app', 'entry-cli-router', 'main.js')
  const bak = `${cliJs}.before-session-delete`
  try {
    if (existsSync(bak)) {
      copyFileSync(bak, cliJs)
      rmSync(bak, { force: true })
      removed.push(`${cliJs} (restored from backup)`)
    }
  } catch { /* best effort */ }
  return removed
}

/** Orca's catalog forbids binaries in the tagged tree; fetch the pinned release asset instead. */
async function downloadShim(): Promise<Uint8Array> {
  const response = await fetch(SHIM_RELEASE_URL)
  if (!response.ok) throw new Error(`HTTP ${response.status} from GitHub Releases`)
  const bytes = new Uint8Array(await response.arrayBuffer())
  const hash = createHash('sha256').update(bytes).digest('hex')
  if (hash !== SHIM_SHA256) throw new Error(`SHA-256 mismatch: got ${hash}`)
  return bytes
}

/** Replace the shim even when an Orca chat still holds the old exe open. */
async function installShim(asset: string | null, dest: string): Promise<string[]> {
  const steps: string[] = []
  let bytes: Uint8Array
  if (asset !== null) {
    bytes = readFileSync(asset)
    steps.push(`使用随包 Shim：${asset}`)
  } else {
    bytes = await downloadShim()
    steps.push('已从 GitHub Release 下载 Shim，SHA-256 校验通过')
  }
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

async function patchOverride(next: string | null): Promise<DoubaoAction> {
  const steps: string[] = []
  const dir = pluginDir()
  const asset = join(dir, SHIM_ASSET)
  const bundled = existsSync(asset)
  if (next !== null) {
    mkdirSync(dirname(next), { recursive: true })
    try {
      steps.push(...(await installShim(bundled ? asset : null, next)))
    } catch (error) {
      return {
        ok: false,
        steps: [
          ...steps,
          `安装 Shim 失败：${error instanceof Error ? error.message : String(error)}`,
          `下载地址：${SHIM_RELEASE_URL}`,
          '也可以在本地用 gcc 编译 shim/shim.c，放到上方 assets 路径后再点一次安装。'
        ]
      }
    }
  }

  // Directory policy: never write Orca's private profile-state.db.
  if (next === null) {
    const removed = cleanupPluginArtifacts()
    steps.push(`已清理插件产物 ${removed.length} 项（shim/日志/cookie/effort/备份），并还原曾被显式补丁的 CLI main.js`)
    steps.push('请在 Orca 设置 → Agent 命令覆盖 中删除 kimi 槽位，重启 Orca 即恢复原版 Kimi CLI')
    return { ok: true, steps, data: { removed } }
  }
  steps.push(`shim 已安装：${next}`)
  steps.push('请在 Orca 设置 → Agent 命令覆盖（agentCmdOverrides）把 kimi 指向上述路径，然后完全退出并重开 Orca')
  return { ok: true, steps, data: overrideSnippet(next) }
}

export default function activate(orca: OrcaWorkerApi): void {
  api = orca
  orca.panels.handle('doubao.status', async (input) => buildStatus(input?.force === true))
  orca.panels.handle('doubao.usage', async (input) => {
    const usage = await buildUsage(input?.force === true)
    try {
      orca.panels.post('doubao.usageChanged', usage)
    } catch {
      // No panel is subscribed right now.
    }
    return usage
  })

  orca.commands.register('doubao.check', async () => {
    const s = await buildStatus(true)
    return [
      `豆包 CLI：${s.cli.exists ? '已安装' : '缺失'}（${s.cli.path}）`,
      `登录：${s.auth.state} - ${s.auth.detail}`,
      `Shim：${s.shim.exists ? `已安装，${Math.round(s.shim.bytes / 1024)} KB` : '缺失'}（${s.shim.path}）`,
      `桥接：${s.bridge.active ? '已接管 Kimi 槽位' : '未接管'} - ${s.bridge.note}`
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
  disposers.push(() => clearInterval(usageTimer))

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

  orca.panels.handle('doubao.logs', async ({ lines } = { lines: 30 }) => ({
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
      return override.toLowerCase().endsWith(SHIM_NAME)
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
  for (const dispose of disposers.splice(0)) {
    try {
      dispose()
    } catch {
      // best effort
    }
  }
  try {
    if (!(await bridgeStillWired())) cleanupPluginArtifacts()
  } catch {
    // best effort
  }
  api = null
  statusCache = null
  usageCache = null
}
