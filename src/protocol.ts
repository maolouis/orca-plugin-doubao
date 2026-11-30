// The panel <-> worker contract for the 豆包 ACP bridge plugin.
export type DoubaoStatus = {
  checkedAt: number
  env: {
    cwd: string
    node: string
    pluginDir: string
    selfUrl: string
  }
  cli: { path: string; exists: boolean }
  auth: { state: 'ok' | 'failed' | 'unknown'; detail: string }
  shim: { path: string; exists: boolean; bytes: number; bundled: boolean }
  bridge: {
    dbPath: string
    dbExists: boolean
    override: string | null
    active: boolean
    note: string
  }
  shimLog: { path: string; exists: boolean; tail: string[] }
}

export type DoubaoAction = { ok: boolean; steps: string[] }

export {}

declare module 'orca' {
  interface PluginRequests {
    /** 全量状态：CLI、登录、shim、settings 里的桥接指向、日志尾部。force 忽略 30 秒缓存。 */
    'doubao.status': { input?: { force?: boolean }; output: DoubaoStatus }
    /** 复制内置 shim 并写入 Orca 的 agentCmdOverrides（需重启 Orca 生效）。 */
    'doubao.install': { output: DoubaoAction }
    /** 回退：删掉 agentCmdOverrides.kimi，恢复 Orca 的原始 Kimi 行为。 */
    'doubao.restore': { output: DoubaoAction }
    /** 读 shim 日志尾部若干行。 */
    'doubao.logs': { input?: { lines?: number }; output: { text: string } }
  }
  interface PluginPanelEvents {
    'doubao.changed': DoubaoStatus
  }
}
