// 豆包 ACP 桥接 worker：诊断、安装/修复、回退。
// 运行在 Orca 的 trusted-worker 里（无沙箱，可用 Node 内置模块），
// 所以这里直接读文件、跑 doubao.exe、用 node:sqlite 改 Orca 的 settings。
import type { OrcaWorkerApi } from 'orca/worker'
import type { DoubaoAction, DoubaoStatus } from './protocol'
import { existsSync, readFileSync, statSync, mkdirSync, copyFileSync, readdirSync } from 'node:fs'
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { join } from 'node:path'

const LOCALAPPDATA = process.env.LOCALAPPDATA ?? 'C:\\Users\\Administrator\\AppData\\Local'
const APPDATA = process.env.APPDATA ?? 'C:\\Users\\Administrator\\AppData\\Roaming'

/** 豆包 CLI 的原生 exe（npm 包装层 doubao.cmd 在非 TTY 下会挂，别用它）。 */
const DOUBAO_EXE = join(LOCALAPPDATA, 'doubao_cli', 'app', 'current', 'doubao.exe')
const BIN_DIR = 'D:\\AppData\\doubao-cli\\bin'
const SHIM = join(BIN_DIR, 'doubao-acp-shim.exe')
const SHIM_LOG = join(BIN_DIR, 'shim.log')
const DB = 'D:\\AppData\\orca-data\\profiles\\local-default\\profile-state.db'
const BACKUP_ROOT = 'D:\\AppData\\doubao-cli-probe'
const SHIM_ASSET = 'assets\\doubao-acp-shim.exe'

let statusCache: { at: number; status: DoubaoStatus } | null = null

function tail(path: string, lines: number): string[] {
  try {
    const text = readFileSync(path, 'utf8')
    return text.trimEnd().split(/\r?\n/).slice(-lines)
  } catch {
    return []
  }
}

/** 找到插件自己的目录：开发目录、cwd、或已安装的 <publisher>.doubao-acp。 */
function pluginDir(): string {
  const candidates: string[] = []
  candidates.push(process.cwd())
  candidates.push('D:\\豆包cache\\Orca')
  try {
    for (const name of readdirSync(join(APPDATA, 'orca', 'plugins'))) {
      if (!name.endsWith('.doubao-acp')) continue
      const root = join(APPDATA, 'orca', 'plugins', name)
      const pointer = readFileSync(join(root, 'current'), 'utf8').trim()
      if (pointer) candidates.push(join(root, pointer))
    }
  } catch {
    // ignore
  }
  for (const dir of candidates) {
    if (existsSync(join(dir, SHIM_ASSET))) return dir
  }
  return candidates[0] ?? ''
}

/** 跑一个进程并把 stdout 收回来；stderr 也带上，用于诊断。 */
function run(file: string, args: string[], timeoutMs: number): Promise<{ ok: boolean; text: string }> {
  return new Promise((resolve) => {
    execFile(file, args, { encoding: 'utf8', timeout: timeoutMs, windowsHide: true }, (err, stdout, stderr) => {
      const text = `${stdout ?? ''}${stderr ?? ''}`.trim()
      resolve({ ok: !err, text })
    })
  })
}

async function readBridge(): Promise<DoubaoStatus['bridge']> {
  const base = { dbPath: DB, dbExists: existsSync(DB), override: null as string | null, active: false, note: '' }
  if (!base.dbExists) return { ...base, note: '找不到 Orca 的 profile-state.db' }
  try {
    const { DatabaseSync } = await import('node:sqlite')
    const db = new DatabaseSync(DB)
    try {
      const row = db.prepare("select payload from profile_state_documents where domain='settings'").get() as
        | { payload: string }
        | undefined
      if (!row) return { ...base, note: 'settings 域缺失' }
      const settings = JSON.parse(row.payload) as { agentCmdOverrides?: Record<string, string> }
      const override = settings.agentCmdOverrides?.kimi ?? null
      return {
        ...base,
        override,
        active: override !== null && override.toLowerCase() === SHIM.toLowerCase(),
        note: override === null ? 'Kimi 槽位未指向桥接' : override.toLowerCase() === SHIM.toLowerCase() ? '桥接已挂到 Kimi 槽位' : `Kimi 槽位指向了别的命令：${override}`
      }
    } finally {
      db.close()
    }
  } catch (error) {
    return { ...base, note: `读取失败：${error instanceof Error ? error.message : String(error)}` }
  }
}

async function buildStatus(force = false): Promise<DoubaoStatus> {
  if (!force && statusCache && Date.now() - statusCache.at < 30000) return statusCache.status
  const dir = pluginDir()
  const cliExists = existsSync(DOUBAO_EXE)
  let auth: DoubaoStatus['auth'] = { state: 'unknown', detail: '未检查' }
  if (cliExists) {
    // 用本地状态而不是 --verify：verify 走在线复核，偶发 conflict（并发登录检查）会误判失败。
    const result = await run(DOUBAO_EXE, ['auth', 'status'], 20000)
    const text = result.text.replace(/\s+/g, ' ').slice(0, 400)
    const transient = /conflict|无法在线复核|稍后重试|ECONNRESET|timeout/i.test(result.text)
    auth = {
      state: transient ? 'unknown' : /登录成功|已通过验证|logged in/i.test(result.text) ? 'ok' : 'failed',
      detail: text || (result.ok ? '无输出' : '命令失败')
    }
  } else {
    auth = { state: 'failed', detail: '找不到 doubao.exe' }
  }

  const shimExists = existsSync(SHIM)
  let bytes = 0
  if (shimExists) {
    try {
      bytes = statSync(SHIM).size
    } catch {
      bytes = 0
    }
  }

  let selfUrl = ''
  try {
    // eslint-disable-next-line no-new-func
    selfUrl = new Function('return import.meta.url')() as string
  } catch {
    selfUrl = ''
  }

  const built: DoubaoStatus = {
    checkedAt: Date.now(),
    env: { cwd: process.cwd(), node: process.version, pluginDir: dir, selfUrl },
    cli: { path: DOUBAO_EXE, exists: cliExists },
    auth,
    shim: { path: SHIM, exists: shimExists, bytes, bundled: existsSync(join(dir, SHIM_ASSET)) },
    bridge: await readBridge(),
    shimLog: { path: SHIM_LOG, exists: existsSync(SHIM_LOG), tail: tail(SHIM_LOG, 6) }
  }
  statusCache = { at: Date.now(), status: built }
  return built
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

async function patchOverride(next: string | null): Promise<DoubaoAction> {
  const steps: string[] = []
  if (!existsSync(DB)) return { ok: false, steps: ['找不到 Orca 的 profile-state.db，先启动一次 Orca'] }
  const dir = pluginDir()
  const asset = join(dir, SHIM_ASSET)
  if (next !== null) {
    if (!existsSync(asset)) return { ok: false, steps: [`插件缺少内置 shim：${asset}`] }
    mkdirSync(BIN_DIR, { recursive: true })
    copyFileSync(asset, SHIM)
    steps.push(`已写入 shim：${SHIM}`)
  }

  const backup = backupDb()
  steps.push(`已备份 Orca 设置：${backup}`)

  const { DatabaseSync } = await import('node:sqlite')
  const db = new DatabaseSync(DB)
  try {
    const row = db.prepare("select payload, revision from profile_state_documents where domain='settings'").get() as
      | { payload: string; revision: number }
      | undefined
    if (!row) return { ok: false, steps: [...steps, 'settings 域缺失'] }
    const settings = JSON.parse(row.payload) as { agentCmdOverrides?: Record<string, string> }
    const overrides = { ...(settings.agentCmdOverrides ?? {}) }
    if (next === null) delete overrides.kimi
    else overrides.kimi = next
    settings.agentCmdOverrides = overrides
    const payload = JSON.stringify(settings)
    const hash = createHash('sha256').update(payload).digest('hex')
    db.prepare("update profile_state_documents set payload=?, content_hash=?, revision=?, updated_at=? where domain='settings'").run(
      payload,
      hash,
      row.revision + 1,
      Date.now()
    )
    steps.push(next === null ? '已移除 agentCmdOverrides.kimi（重启 Orca 后恢复原始 Kimi）' : `已把 agentCmdOverrides.kimi 指向 ${next}`)
    steps.push('重启 Orca 后生效：设置 → 退出 → 重新打开')
    return { ok: true, steps }
  } finally {
    db.close()
  }
}

export default function activate(orca: OrcaWorkerApi): void {
  orca.panels.handle('doubao.status', async (input) => buildStatus(input?.force === true))

  orca.commands.register('doubao.check', async () => {
    const s = await buildStatus()
    return [
      `豆包 CLI：${s.cli.exists ? '已安装' : '缺失'}（${s.cli.path}）`,
      `登录：${s.auth.state === 'ok' ? '已验证' : s.auth.state === 'failed' ? '失败' : '未知'} — ${s.auth.detail}`,
      `shim：${s.shim.exists ? `已安装 ${Math.round(s.shim.bytes / 1024)} KB` : '缺失'}（${s.shim.path}）`,
      `桥接：${s.bridge.active ? '已接通（Kimi 槽位 → shim）' : '未接通'} — ${s.bridge.note}`
    ].join('\n')
  })

  orca.commands.register('doubao.install', async () => {
    const result = await patchOverride(SHIM)
    orca.log(result.steps.join(' | '))
    return result.steps.join('\n')
  })

  // 状态栏：worker 常驻时保持最新（Orca 重启后恢复默认文案）。
  void buildStatus()
    .then((s) =>
      orca.host.call('statusBar.update', {
        id: 'doubao-status',
        text: s.bridge.active && s.auth.state === 'ok' ? '豆包 ✓' : '豆包',
        tone: s.bridge.active && s.auth.state === 'ok' ? 'success' : 'warning',
        tooltip: s.bridge.active ? '豆包 ACP 已接通' : '豆包 ACP 未接通'
      })
    )
    .catch(() => undefined)

  orca.panels.handle('doubao.install', async () => {
    const result = await patchOverride(SHIM)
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

  orca.panels.handle('doubao.logs', async ({ lines } = { lines: 30 }) => ({
    text: tail(SHIM_LOG, Math.max(1, Math.min(lines ?? 30, 200))).join('\n')
  }))
}
