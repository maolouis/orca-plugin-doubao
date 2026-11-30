// Doubao ACP Bridge panel: status, one-click install/repair, rollback, logs.
// No build step: Orca strips types and compiles JSX when the panel loads.
import { atom, Badge, Button, Card, Heading, plugin, read, Row, Select, set, Spinner, Stack, Text, type PanelContext } from 'orca'
import type { DoubaoStatus, DoubaoUsage } from './protocol'

const EFFORT_OPTIONS = [
  { value: 'auto', label: 'Auto (no override)' },
  { value: 'low', label: 'Low' },
  { value: 'medium', label: 'Medium' },
  { value: 'high', label: 'High' },
  { value: 'xhigh', label: 'Extra high' },
  { value: 'max', label: 'Maximum' }
]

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
    set(message, 'Click again to confirm rollback: this deletes the Kimi slot override, so Kimi works normally after an Orca restart.')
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

async function setEffort(effort: string): Promise<void> {
  set(busy, 'effort')
  try {
    const result = await plugin.request('doubao.effort.set', { effort })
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
    set(logs, result.text || '(no log yet)')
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
        <Heading level={2}>Doubao ACP</Heading>
        <Badge tone={s === null ? 'neutral' : tone(ready)}>{s === null ? 'Checking' : ready ? 'Ready' : 'Needs setup'}</Badge>
      </Row>

      {s === null ? (
        <Spinner label="Checking the Doubao CLI and the ACP bridge" />
      ) : (
        <Stack gap="sm">
          <Card title="Doubao CLI">
            <Stack gap="xs">
              <Row justify="between">
                <Text size="sm">Executable</Text>
                <Badge tone={tone(s.cli.exists)}>{s.cli.exists ? 'Found' : 'Missing'}</Badge>
              </Row>
              <Text muted size="xs">{s.cli.path}</Text>
              <Row justify="between">
                <Text size="sm">Login</Text>
                <Badge tone={s.auth.state === 'ok' ? 'success' : s.auth.state === 'failed' ? 'danger' : 'neutral'}>
                  {s.auth.state === 'ok' ? 'Verified' : s.auth.state === 'failed' ? 'Failed' : 'Unknown'}
                </Badge>
              </Row>
              <Text muted size="xs">{s.auth.detail}</Text>
            </Stack>
          </Card>

          <Card title="ACP bridge">
            <Stack gap="xs">
              <Row justify="between">
                <Text size="sm">Shim binary</Text>
                <Badge tone={tone(s.shim.exists)}>{s.shim.exists ? `${Math.round(s.shim.bytes / 1024)} KB` : 'Missing'}</Badge>
              </Row>
              <Text muted size="xs">{s.shim.path}</Text>
              <Row justify="between">
                <Text size="sm">Kimi slot override</Text>
                <Badge tone={tone(s.bridge.active)}>{s.bridge.active ? 'Wired' : 'Not wired'}</Badge>
              </Row>
              <Text muted size="xs">{s.bridge.note}</Text>
              {s.bridge.override ? <Text muted size="xs">Current value: {s.bridge.override}</Text> : null}
            </Stack>
          </Card>

          <Card title="Quota & usage">
            {u === null ? (
              <Spinner label="Reading Doubao quota" />
            ) : !u.ok ? (
              <Stack gap="xs">
                <Text muted size="xs">{u.error}</Text>
                <Button variant="ghost" icon="refresh" onPress={() => void refreshUsage(true)}>
                  Retry
                </Button>
              </Stack>
            ) : (
              <Stack gap="xs">
                <Row justify="between">
                  <Text size="sm">Remaining</Text>
                  <Badge tone={u.quota.packageUsedPercent >= 95 ? 'danger' : u.quota.packageUsedPercent >= 80 ? 'warning' : 'success'}>
                    {u.quota.remaining.toLocaleString()}
                  </Badge>
                </Row>
                <Row justify="between">
                  <Text size="sm">Package</Text>
                  <Text size="sm">
                    {u.quota.packageUsed.toLocaleString()} / {u.quota.packageTotal.toLocaleString()} ({Math.round(u.quota.packageUsedPercent)}% used)
                  </Text>
                </Row>
                <Row justify="between">
                  <Text size="sm">Gift quota</Text>
                  <Text size="sm">{u.quota.giftRemaining.toLocaleString()} left</Text>
                </Row>
                <Row justify="between">
                  <Text size="sm">Package reset</Text>
                  <Text muted size="xs">{u.quota.resetAt ? new Date(u.quota.resetAt).toLocaleString() : 'unknown'}</Text>
                </Row>
                <Row justify="between">
                  <Text size="sm">Recent spend</Text>
                  <Text size="sm">
                    {u.spend.points.toFixed(2)} points / {u.spend.entries} entries
                  </Text>
                </Row>
                <Text muted size="xs">
                  Today {u.spend.today.toFixed(2)} points. By model: {u.spend.byModel.map((m) => `${m.name} ${m.points.toFixed(2)}`).join(' · ') || 'none'}
                </Text>
                <Text muted size="xs">{u.tokenNote}</Text>
                <Button variant="ghost" icon="refresh" onPress={() => void refreshUsage(true)} disabled={b !== null}>
                  Refresh quota
                </Button>
              </Stack>
            )}
          </Card>

          <Card title="Reasoning effort">
            <Stack gap="xs">
              <Select
                label="Thinking level"
                value={s.effort.current}
                options={EFFORT_OPTIONS}
                disabled={b !== null}
                onChange={(value) => void setEffort(value)}
              />
              <Text muted size="xs">{s.effort.note}</Text>
              <Text muted size="xs">Applied before the next prompt, no Orca restart needed. If the current model lacks that level, the highest supported level is used.</Text>
            </Stack>
          </Card>

          <Row gap="xs" wrap>
            <Button variant="ghost" icon="refresh" onPress={() => refresh(true)} disabled={b !== null}>
              Refresh
            </Button>
            <Button icon="download" onPress={install} disabled={b !== null}>
              {b === 'install' ? 'Installing…' : 'Install / repair bridge'}
            </Button>
            <Button variant="ghost" icon="refresh" onPress={showLogs} disabled={b !== null}>
              Logs
            </Button>
            <Button variant="ghost" tone="danger" icon="delete" onPress={restore} disabled={b !== null}>
              {confirming ? 'Confirm rollback' : 'Roll back'}
            </Button>
          </Row>

          {note ? (
            <Text muted size="xs">
              {note}
            </Text>
          ) : null}

          {logText ? (
            <Card title="shim.log (tail)">
              <Text size="xs">{logText}</Text>
            </Card>
          ) : null}

          <Text muted size="xs">
            Chats with Kimi in Orca actually run the Doubao CLI over ACP and use your Doubao account quota. Restart Orca after installing or changing the bridge.
          </Text>
        </Stack>
      )}
    </Stack>
  )
}
