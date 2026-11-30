// Doubao ACP Bridge panel: status, one-click install/repair, rollback, logs.
// No build step: Orca strips types and compiles JSX when the panel loads.
import { atom, Badge, Button, Card, Heading, plugin, read, Row, set, Spinner, Stack, Text, type PanelContext } from 'orca'
import type { DoubaoStatus, DoubaoUsage } from './protocol'

const status = atom<DoubaoStatus | null>(null)
const usage = atom<DoubaoUsage | null>(null)
const busy = atom<string | null>(null)
const message = atom<string>('')
const logs = atom<string>('')
const confirmingRestore = atom<boolean>(false)

function tone(ok: boolean): 'success' | 'danger' {
  return ok ? 'success' : 'danger'
}

async function refresh(force = true): Promise<void> {
  set(busy, 'refresh')
  try {
    set(status, await plugin.request('doubao.status', { force }))
    set(message, '')
  } catch (error) {
    set(message, error instanceof Error ? error.message : String(error))
  } finally {
    set(busy, null)
  }
}

async function refreshUsage(force = true): Promise<void> {
  try {
    set(usage, await plugin.request('doubao.usage', { force }))
  } catch (error) {
    set(message, error instanceof Error ? error.message : String(error))
  }
}

async function install(): Promise<void> {
  set(busy, 'install')
  try {
    const result = await plugin.request('doubao.install')
    set(message, result.steps.join('\n'))
    set(status, await plugin.request('doubao.status', { force: true }))
  } catch (error) {
    set(message, error instanceof Error ? error.message : String(error))
  } finally {
    set(busy, null)
  }
}

async function restore(): Promise<void> {
  if (!read(confirmingRestore)) {
    set(confirmingRestore, true)
    set(message, '再点一次确认回滚：这会删除 Kimi 槽位接管，重启 Orca 后 Kimi 恢复正常。')
    return
  }
  set(confirmingRestore, false)
  set(busy, 'restore')
  try {
    const result = await plugin.request('doubao.restore')
    set(message, result.steps.join('\n'))
    set(status, await plugin.request('doubao.status', { force: true }))
  } catch (error) {
    set(message, error instanceof Error ? error.message : String(error))
  } finally {
    set(busy, null)
  }
}

async function showLogs(): Promise<void> {
  set(busy, 'logs')
  try {
    const result = await plugin.request('doubao.logs', { lines: 40 })
    set(logs, result.text || '（暂无日志）')
  } catch (error) {
    set(message, error instanceof Error ? error.message : String(error))
  } finally {
    set(busy, null)
  }
}

export function setup(ctx: PanelContext): void {
  ctx.subscriptions.push(plugin.on('doubao.changed', (payload) => set(status, payload)))
  void refresh(false)
  void refreshUsage(false)
}

export default function Panel() {
  const s = read(status)
  const u = read(usage)
  const b = read(busy)
  const note = read(message)
  const logText = read(logs)
  const confirming = read(confirmingRestore)
  const ready = s !== null && s.bridge.active && s.auth.state === 'ok'

  return (
    <Stack gap="md">
      <Row justify="between">
        <Heading level={2}>豆包 ACP</Heading>
        <Badge tone={s === null ? 'neutral' : tone(ready)}>{s === null ? '检查中' : ready ? '就绪' : '需要安装'}</Badge>
      </Row>

      {s === null ? (
        <Spinner label="正在检查豆包 CLI 和 ACP 桥接" />
      ) : (
        <Stack gap="sm">
          <Card title="豆包 CLI">
            <Stack gap="xs">
              <Row justify="between">
                <Text size="sm">可执行文件</Text>
                <Badge tone={tone(s.cli.exists)}>{s.cli.exists ? '已找到' : '缺失'}</Badge>
              </Row>
              <Text muted size="xs">{s.cli.path}</Text>
              <Row justify="between">
                <Text size="sm">登录</Text>
                <Badge tone={s.auth.state === 'ok' ? 'success' : s.auth.state === 'failed' ? 'danger' : 'neutral'}>
                  {s.auth.state === 'ok' ? '已验证' : s.auth.state === 'failed' ? '失败' : '未知'}
                </Badge>
              </Row>
              <Text muted size="xs">{s.auth.detail}</Text>
            </Stack>
          </Card>

          <Card title="ACP 桥接">
            <Stack gap="xs">
              <Row justify="between">
                <Text size="sm">Shim 二进制</Text>
                <Badge tone={tone(s.shim.exists)}>{s.shim.exists ? `${Math.round(s.shim.bytes / 1024)} KB` : '缺失'}</Badge>
              </Row>
              <Text muted size="xs">{s.shim.path}</Text>
              <Row justify="between">
                <Text size="sm">Kimi 槽位接管</Text>
                <Badge tone={tone(s.bridge.active)}>{s.bridge.active ? '已接管' : '未接管'}</Badge>
              </Row>
              <Text muted size="xs">{s.bridge.note}</Text>
              {s.bridge.override ? <Text muted size="xs">当前值: {s.bridge.override}</Text> : null}
              <Text muted size="xs">思考强度在输入框的“模型”按钮里选择，插件会把档位同步给豆包。</Text>
            </Stack>
          </Card>

          <Card title="额度与用量">
            {u === null ? (
              <Spinner label="正在读取豆包额度" />
            ) : !u.ok ? (
              <Stack gap="xs">
                <Text muted size="xs">{u.error}</Text>
                <Button variant="ghost" icon="refresh" onPress={() => void refreshUsage(true)}>
                  重试
                </Button>
              </Stack>
            ) : (
              <Stack gap="xs">
                <Row justify="between">
                  <Text size="sm">剩余额度</Text>
                  <Badge tone={u.quota.packageUsedPercent >= 95 ? 'danger' : u.quota.packageUsedPercent >= 80 ? 'warning' : 'success'}>
                    {u.quota.remaining.toLocaleString()}
                  </Badge>
                </Row>
                <Row justify="between">
                  <Text size="sm">套餐</Text>
                  <Text size="sm">
                    {u.quota.packageUsed.toLocaleString()} / {u.quota.packageTotal.toLocaleString()}（{Math.round(u.quota.packageUsedPercent)}% 已用）
                  </Text>
                </Row>
                <Row justify="between">
                  <Text size="sm">赠送额度</Text>
                  <Text size="sm">剩余 {u.quota.giftRemaining.toLocaleString()}</Text>
                </Row>
                <Row justify="between">
                  <Text size="sm">套餐刷新</Text>
                  <Text muted size="xs">{u.quota.resetAt ? new Date(u.quota.resetAt).toLocaleString('zh-CN') : '未知'}</Text>
                </Row>
                <Row justify="between">
                  <Text size="sm">近 30 天消耗</Text>
                  <Text size="sm">
                    {u.spend.points.toFixed(2)} 点 / {u.spend.entries} 条
                  </Text>
                </Row>
                <Text muted size="xs">
                  今日 {u.spend.today.toFixed(2)} 点。按模型：{u.spend.byModel.map((m) => `${m.name} ${m.points.toFixed(2)}`).join(' · ') || '无'}
                </Text>
                <Text muted size="xs">{u.tokenNote}</Text>
                <Button variant="ghost" icon="refresh" onPress={() => void refreshUsage(true)} disabled={b !== null}>
                  刷新额度
                </Button>
              </Stack>
            )}
          </Card>

          <Row gap="xs" wrap>
            <Button variant="ghost" icon="refresh" onPress={() => refresh(true)} disabled={b !== null}>
              刷新
            </Button>
            <Button icon="download" onPress={install} disabled={b !== null}>
              {b === 'install' ? '安装中…' : '安装 / 修复桥接'}
            </Button>
            <Button variant="ghost" icon="refresh" onPress={showLogs} disabled={b !== null}>
              日志
            </Button>
            <Button variant="ghost" tone="danger" icon="delete" onPress={restore} disabled={b !== null}>
              {confirming ? '确认回滚' : '回滚'}
            </Button>
          </Row>

          {note ? (
            <Text muted size="xs">
              {note}
            </Text>
          ) : null}

          {logText ? (
            <Card title="shim.log（末尾）">
              <Text size="xs">{logText}</Text>
            </Card>
          ) : null}

          <Text muted size="xs">
            Orca 里的 Kimi 对话实际通过 ACP 调用豆包 CLI，并使用你的豆包账号额度。安装或修改桥接后需要重启 Orca。
          </Text>
        </Stack>
      )}
    </Stack>
  )
}
