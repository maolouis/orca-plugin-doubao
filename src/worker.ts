// Doubao ACP Bridge worker: diagnose, install/repair, rollback.
// Runs in Orca's trusted-worker (a plain Node process), so it can read files,
// run doubao.exe and edit Orca's own settings row through node:sqlite.
import type { OrcaWorkerApi } from 'orca/worker'
import type { DoubaoAction, DoubaoStatus, DoubaoUsage } from './protocol'
import { existsSync, readFileSync, statSync, mkdirSync, copyFileSync, readdirSync, renameSync, writeFileSync } from 'node:fs'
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
const EFFORT_NAME = 'doubao-acp-effort.txt'
const EFFORT_VALUES = ['auto', 'none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const
const EFFORT_LABELS: Record<string, string> = {
  auto: 'Auto (no override)',
  none: 'None',
  minimal: 'Minimal',
  low: 'Low',
  medium: 'Medium',
  high: 'High',
  xhigh: 'Extra high',
  max: 'Maximum'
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
  'Doubao does not expose token counts to ACP or to this public quota API. Its quota is the token-derived point pool, so points are the visible usage metric; exact tokens would need an internal CLI field (ext.context_window_usage) that ACP does not forward.'

let api: OrcaWorkerApi | null = null
let statusCache: { at: number; status: DoubaoStatus } | null = null
let usageCache: { at: number; usage: DoubaoUsage } | null = null

function tail(path: string, lines: number): string[] {
  try {
    const text = readFileSync(path, 'utf8')
    return text.trimEnd().split(/\r?\n/).slice(-lines)
  } catch {
    return []
  }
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
    note: raw && current !== raw ? `File says ${raw}, which is not a valid level; using auto` : current === 'auto' ? 'Do not override; a new session uses the model default' : `Next prompt will switch to ${EFFORT_LABELS[current] ?? current}`
  }
}

/** Write the selected effort; the shim applies it before the next prompt without restarting Orca. */
function writeEffort(path: string, effort: string): DoubaoAction {
  const value = String(effort ?? '').trim().toLowerCase()
  if (!(EFFORT_VALUES as readonly string[]).includes(value)) {
    return { ok: false, steps: [`Not a valid effort level: ${effort}`] }
  }
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, `${value}\n`, 'utf8')
  return {
    ok: true,
    steps: [
      `Reasoning effort set to ${EFFORT_LABELS[value] ?? value}`,
      value === 'auto' ? 'No override; the model default applies' : 'Takes effect on the next prompt; a model without this level falls back to the highest level it supports'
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
  if (!base.dbExists) return { ...base, note: 'Orca profile-state.db not found' }
  try {
    const { DatabaseSync } = await import('node:sqlite')
    const db = new DatabaseSync(DB, { readOnly: true })
    try {
      const row = db.prepare("select payload from profile_state_documents where domain='settings'").get() as
        | { payload: string }
        | undefined
      if (!row) return { ...base, note: 'Orca settings row missing' }
      const settings = JSON.parse(row.payload) as { agentCmdOverrides?: Record<string, string> }
      const override = settings.agentCmdOverrides?.kimi ?? null
      const active = override !== null && override.toLowerCase() === shimPath.toLowerCase()
      return {
        ...base,
        override,
        active,
        note: override === null ? 'Kimi slot not bridged yet' : active ? 'Bridge is wired to the Kimi slot' : `Kimi slot points elsewhere: ${override}`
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
  let auth: DoubaoStatus['auth'] = { state: 'unknown', detail: 'not checked' }
  if (cliExists) {
    // Local check, not --verify: the online verify call occasionally answers `conflict`
    // when something else is checking at the same time, which would read as a failure.
    const result = await run(DOUBAO_EXE, ['auth', 'status'], 20000)
    const text = result.text.replace(/\s+/g, ' ').slice(0, 400)
    const transient = /conflict|无法在线复核|稍后重试|timeout/i.test(result.text)
    auth = {
      state: transient ? 'unknown' : /登录成功|已通过验证|logged in/i.test(result.text) ? 'ok' : 'failed',
      detail: text || (result.ok ? 'no output' : 'command failed')
    }
  } else {
    auth = { state: 'failed', detail: 'doubao.exe not found' }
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
    shimLog: { path: shimLog, exists: existsSync(shimLog), tail: tail(shimLog, 6) }
  }
  statusCache = { at: Date.now(), status: built }
  return built
}

function amount(value: unknown): number {
  const n = Number(String(value ?? '').replace(/[^0-9.-]/g, ''))
  return Number.isFinite(n) ? n : 0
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
    spend: { points: 0, entries: 0, from: null, to: null, hasMore: false, today: 0, byModel: [], bySource: [] },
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
  if (json.code !== 0) throw new Error(`code ${json.code ?? '?'}: ${json.message || json.msg || 'request failed'}`)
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
    const usage = emptyUsage(`Cookie not found at ${USAGE_COOKIE}. Run tools/refresh-doubao-cookie.ps1 once to copy the signed-in Doubao session.`)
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
    const today = entries.filter((entry: { at: number }) => entry.at >= dayStart.getTime()).reduce((sum: number, entry: { points: number }) => sum + entry.points, 0)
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
    usageCache = { at: Date.now(), usage }
    return usage
  }
}

async function pushUsageStatus(force = false): Promise<DoubaoUsage> {
  const usage = await buildUsage(force)
  if (!api) return usage
  const text = usage.ok ? `豆包 ${compact(usage.quota.remaining)}` : '豆包 —'
  const tone = usage.ok ? (usage.quota.packageUsedPercent >= 95 ? 'danger' : usage.quota.packageUsedPercent >= 80 ? 'warning' : 'success') : 'neutral'
  const tooltip = usage.ok
    ? `Doubao quota: ${usage.quota.remaining.toLocaleString()} left (${usage.quota.plan}); package ${usage.quota.packageUsed.toLocaleString()}/${usage.quota.packageTotal.toLocaleString()} (${Math.round(usage.quota.packageUsedPercent)}% used); gift ${usage.quota.giftRemaining.toLocaleString()} left; today ${usage.spend.today.toFixed(2)} points`
    : `Doubao quota unavailable: ${usage.error ?? 'unknown error'}`
  await api.host.call('statusBar.update', { id: 'doubao-quota', text, tone, tooltip }).catch(() => undefined)
  return usage
}

function backupDb(): string {
  const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14)
  const dir = join(BACKUP_ROOT, `backup-${stamp}`)
  mkdirSync(dir, { recursive: true })
  for (const suffix of ['', '-wal', '-shm']) {
    const src = `${DB}${suffix}`
    if (existsSync(src)) copyFileSync(src, join(dir, `profile-state.db${suffix}`))
  }
  return dir
}

/** Replace the shim even when an Orca chat still holds the old exe open. */
function installShim(asset: string, dest: string): string[] {
  const steps: string[] = []
  try {
    copyFileSync(asset, dest)
    steps.push(`Installed shim: ${dest}`)
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code !== 'EBUSY' && code !== 'EPERM' && code !== 'EACCES') throw error
    const old = `${dest}.old-${Date.now()}`
    renameSync(dest, old)
    copyFileSync(asset, dest)
    steps.push(`Installed shim: ${dest}`)
    steps.push(`The old shim was in use; moved it to ${old}. Restart Orca or open a new chat to use the new bridge.`)
  }
  return steps
}

async function patchOverride(next: string | null): Promise<DoubaoAction> {
  const steps: string[] = []
  if (!existsSync(DB)) return { ok: false, steps: ['Orca profile-state.db not found; open Orca once first'] }
  const dir = pluginDir()
  const asset = join(dir, SHIM_ASSET)
  if (next !== null) {
    if (!existsSync(asset)) return { ok: false, steps: [`Bundled shim missing from the plugin: ${asset}`] }
    mkdirSync(dirname(next), { recursive: true })
    steps.push(...installShim(asset, next))
  }

  const backup = backupDb()
  steps.push(`Backed up Orca settings: ${backup}`)

  const { DatabaseSync } = await import('node:sqlite')
  const db = new DatabaseSync(DB)
  try {
    const row = db.prepare("select payload, revision from profile_state_documents where domain='settings'").get() as
      | { payload: string; revision: number }
      | undefined
    if (!row) return { ok: false, steps: [...steps, 'Orca settings row missing'] }
    const settings = JSON.parse(row.payload) as { agentCmdOverrides?: Record<string, string> }
    const overrides = { ...(settings.agentCmdOverrides ?? {}) }
    if (next === null) delete overrides.kimi
    else overrides.kimi = next
    settings.agentCmdOverrides = overrides
    const payload = JSON.stringify(settings)
    const hash = createHash('sha256').update(payload).digest('hex')
    // Orca keeps a global profile revision in profile_state_meta and refuses the whole
    // profile when a document revision is ahead of it. Bump both together.
    const maxDoc = db.prepare('select max(revision) as m from profile_state_documents').get() as { m: number | null }
    const meta = db.prepare("select value from profile_state_meta where key='revision'").get() as { value: string } | undefined
    const nextRev = Math.max(Number(maxDoc?.m ?? 0), Number(meta?.value ?? 0), row.revision) + 1
    db.prepare("update profile_state_documents set payload=?, content_hash=?, revision=?, updated_at=? where domain='settings'").run(
      payload,
      hash,
      nextRev,
      Date.now()
    )
    db.prepare("update profile_state_meta set value=? where key='revision'").run(String(nextRev))
    steps.push(next === null ? 'Removed agentCmdOverrides.kimi; restart Orca for the original Kimi CLI' : `agentCmdOverrides.kimi now points at ${next}`)
    steps.push('Restart Orca to apply: Quit Orca, then open it again')
    return { ok: true, steps }
  } finally {
    db.close()
  }
}

export default function activate(orca: OrcaWorkerApi): void {
  api = orca
  orca.panels.handle('doubao.status', async (input) => buildStatus(input?.force === true))
  orca.panels.handle('doubao.usage', async (input) => buildUsage(input?.force === true))

  orca.commands.register('doubao.check', async () => {
    const s = await buildStatus(true)
    return [
      `Doubao CLI: ${s.cli.exists ? 'installed' : 'missing'} (${s.cli.path})`,
      `Login: ${s.auth.state} - ${s.auth.detail}`,
      `Shim: ${s.shim.exists ? `installed, ${Math.round(s.shim.bytes / 1024)} KB` : 'missing'} (${s.shim.path})`,
      `Bridge: ${s.bridge.active ? 'wired to the Kimi slot' : 'not wired'} - ${s.bridge.note}`
    ].join('\n')
  })

  orca.commands.register('doubao.usage', async () => {
    const u = await pushUsageStatus(true)
    if (!u.ok) return `Doubao quota unavailable: ${u.error ?? 'unknown error'}`
    const reset = u.quota.resetAt ? new Date(u.quota.resetAt).toLocaleString() : 'unknown'
    return [
      `Plan: ${u.quota.plan || 'unknown'}`,
      `Remaining: ${u.quota.remaining.toLocaleString()} (package ${u.quota.packageRemaining.toLocaleString()} + gift ${u.quota.giftRemaining.toLocaleString()})`,
      `Package: ${u.quota.packageUsed.toLocaleString()}/${u.quota.packageTotal.toLocaleString()} used (${Math.round(u.quota.packageUsedPercent)}%), resets ${reset}`,
      `Recent point spend: ${u.spend.points.toFixed(2)} over ${u.spend.entries} entries; today ${u.spend.today.toFixed(2)}`,
      `By model: ${u.spend.byModel.map((m) => `${m.name} ${m.points.toFixed(2)}`).join(', ') || 'none'}`,
      `Token counts: not exposed by Doubao ACP; points are the token-derived quota metric`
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
        text: s.bridge.active && s.auth.state === 'ok' ? 'Doubao OK' : 'Doubao',
        tone: s.bridge.active && s.auth.state === 'ok' ? 'success' : 'warning',
        tooltip: s.bridge.active ? 'Doubao ACP bridge is wired' : 'Doubao ACP bridge is not wired'
      })
    )
    .catch(() => undefined)

  void pushUsageStatus(true).catch(() => undefined)
  const usageTimer = setInterval(() => void pushUsageStatus(false).catch(() => undefined), 10 * 60 * 1000)
  usageTimer.unref?.()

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
