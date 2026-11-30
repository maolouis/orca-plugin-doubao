// 豆包 ACP 桥接面板：状态诊断 + 一键安装/修复 + 回退。
// 无构建步骤：Orca 在面板加载时剥掉类型并编译 JSX。
import { atom, Badge, Button, Card, Heading, plugin, read, Row, set, Spinner, Stack, Text, type PanelContext } from 'orca'
import type { DoubaoStatus } from './protocol'

const status = atom<DoubaoStatus | null>(null)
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
    set(message, '再点一次确认回退：会删除 Kimi 槽位的桥接指向，重启 Orca 后 Kimi 恢复原样。')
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
}

export default function Panel() {
  const s = read(status)
  const b = read(busy)
  const note = read(message)
  const logText = read(logs)
  const confirming = read(confirmingRestore)

  return (
    <Stack gap="md">
      <Row justify="between">
        <Heading level={2}>豆包 ACP</Heading>
        <Badge tone={s === null ? 'neutral' : tone(s.bridge.active && s.auth.state === 'ok')}>
          {s === null ? '读取中' : s.bridge.active && s.auth.state === 'ok' ? '已接通' : '需处理'}
        </Badge>
      </Row>

      {s === null ? (
        <Spinner label="正在检查豆包与 Orca 的桥接状态" />
      ) : (
        <Stack gap="sm">
          <Card title="豆包 CLI">
            <Stack gap="xs">
              <Row justify="between">
                <Text size="sm">可执行文件</Text>
                <Badge tone={tone(s.cli.exists)}>{s.cli.exists ? '找到' : '缺失'}</Badge>
              </Row>
              <Text muted size="xs">{s.cli.path}</Text>
              <Row justify="between">
                <Text size="sm">登录状态</Text>
                <Badge tone={s.auth.state === 'ok' ? 'success' : 'danger'}>
                  {s.auth.state === 'ok' ? '已验证' : s.auth.state === 'failed' ? '失败' : '未知'}
                </Badge>
              </Row>
              <Text muted size="xs">{s.auth.detail}</Text>
            </Stack>
          </Card>

          <Card title="ACP 桥接">
            <Stack gap="xs">
              <Row justify="between">
                <Text size="sm">shim 可执行文件</Text>
                <Badge tone={tone(s.shim.exists)}>{s.shim.exists ? `${Math.round(s.shim.bytes / 1024)} KB` : '缺失'}</Badge>
              </Row>
              <Text muted size="xs">{s.shim.path}</Text>
              <Row justify="between">
                <Text size="sm">Kimi 槽位指向</Text>
                <Badge tone={tone(s.bridge.active)}>{s.bridge.active ? '已指向 shim' : '未指向'}</Badge>
              </Row>
              <Text muted size="xs">{s.bridge.note}</Text>
              {s.bridge.override ? <Text muted size="xs">当前值：{s.bridge.override}</Text> : null}
            </Stack>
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
              {confirming ? '确认回退' : '回退'}
            </Button>
          </Row>

          {note ? (
            <Text muted size="xs">
              {note}
            </Text>
          ) : null}

          {logText ? (
            <Card title="shim.log 尾部">
              <Text size="xs">{logText}</Text>
            </Card>
          ) : null}

          <Text muted size="xs">
            在 Orca 里点 Kimi 就是在用豆包（ACP 协议，走豆包账号额度）。装好或改过设置后需要重启 Orca 才生效。
          </Text>
        </Stack>
      )}
    </Stack>
  )
}
