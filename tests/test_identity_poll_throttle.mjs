import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'

const fake = process.argv[2]
assert.ok(fake, 'fake CLI path is required')
const root = mkdtempSync(join(tmpdir(), 'doubao-identity-throttle-test-'))
const auth = join(root, 'custom-cli-config', 'Profile 10', 'auth-state')
const loginStateFile = join(root, 'doubao-login-state.json')
const launchLog = join(root, 'fake-launch.log')

process.env.DOUBAO_ACP_CLI_EXE = resolve(fake)
process.env.FAKE_AUTH_FILE = auth
process.env.FAKE_AUTH_USER_ID = '42'
process.env.LOCALAPPDATA = root
process.env.HOME = root
process.env.APPDATA = join(root, 'roaming')
process.env.DOUBAO_CLI_LOGIN_ROOT = dirname(auth)
process.env.DOUBAO_ACP_LOGIN_STATE_FILE = loginStateFile
process.env.FAKE_DOUBAO_LAUNCH_LOG = launchLog
delete process.env.DOUBAO_ACP_IDENTITY_POLL_MS
mkdirSync(dirname(auth), { recursive: true })
writeFileSync(auth, 'signed-in')

const worker = await import('../src/worker.ts')
const { testHooks } = worker

function authStatusCalls() {
  if (!existsSync(launchLog)) return 0
  return readFileSync(launchLog, 'utf8')
    .split(/\r?\n/)
    .filter((line) => /\|auth\|status(\||$)/.test(line)).length
}

const sleep = (ms) => new Promise((resolveWait) => setTimeout(resolveWait, ms))

try {
  // 1) First idle identity check probes for real; repeated idle ticks inside the
  // default 10 min window must not spawn `doubao auth status` again.
  const initial = authStatusCalls()
  await testHooks.checkActiveIdentity()
  const afterFirst = authStatusCalls()
  assert.equal(afterFirst, initial + 1, 'first idle identity check must run one real auth probe')
  await testHooks.checkActiveIdentity()
  await testHooks.checkActiveIdentity()
  assert.equal(authStatusCalls(), afterFirst, 'idle identity checks inside the window must be throttled')

  // 2) Non-forced usage refreshes reuse the recent probe (no duplicate spawn in
  // the same cycle); a forced/manual refresh still probes in real time.
  const usage = await testHooks.pushUsageStatus(false)
  assert.equal(usage.state, 'unavailable', `expected no-cookie usage state, got ${JSON.stringify(usage)}`)
  assert.equal(authStatusCalls(), afterFirst, 'non-forced usage refresh inside the idle window must reuse the recent probe')
  await testHooks.pushUsageStatus(true)
  const afterForced = authStatusCalls()
  assert.equal(afterForced, afterFirst + 1, 'forced usage refresh must run a real auth probe')

  // 3) DOUBAO_ACP_IDENTITY_POLL_MS shortens the idle window; once it elapses the
  // idle identity check probes again. Values below the 1 s guard fall back to
  // the 10 min default instead of hot-looping the CLI.
  process.env.DOUBAO_ACP_IDENTITY_POLL_MS = '1000'
  await testHooks.checkActiveIdentity()
  assert.equal(authStatusCalls(), afterForced, 'idle check immediately after a probe must still skip')
  await sleep(1100)
  await testHooks.checkActiveIdentity()
  const afterWindow = authStatusCalls()
  assert.equal(afterWindow, afterForced + 1, 'idle check after the configured idle window must probe again')

  process.env.DOUBAO_ACP_IDENTITY_POLL_MS = '10'
  await sleep(80)
  await testHooks.checkActiveIdentity()
  assert.equal(authStatusCalls(), afterWindow, 'below-minimum override must fall back to the 10 min default')
  delete process.env.DOUBAO_ACP_IDENTITY_POLL_MS

  // 4) An orphan login flow restored from a previous worker keeps probing on
  // the 5 s tick even though the last probe is well inside the idle window.
  writeFileSync(loginStateFile, JSON.stringify({
    state: 'starting', message: '正在请求二维码…', qrAsset: null,
    startedAt: Date.now(), updatedAt: Date.now(), afterSwitch: false, loginPid: null
  }), 'utf8')
  assert.equal(testHooks.restorePersistedLoginState().state, 'starting')
  const beforeOrphan = authStatusCalls()
  await testHooks.checkActiveIdentity()
  assert.ok(authStatusCalls() > beforeOrphan, 'orphan login tracking must not be throttled')
  assert.equal(testHooks.loginState().state, 'signed-in', `orphan login should settle on the signed-in account: ${testHooks.loginState().message}`)
  await testHooks.stopLogin('cancelled', 'cleanup orphan throttle check')

  // 5) A leftover interrupted switch record (startup reconciliation / switch
  // context) also probes immediately within the idle window and converges.
  process.env.FAKE_AUTH_USER_ID = '42'
  writeFileSync(loginStateFile, JSON.stringify({
    state: 'idle',
    message: '上次换号准备因后台重启中断。可点击“刷新二维码”继续换号流程，或重新点击“引导换号”。',
    qrAsset: null, startedAt: null, afterSwitch: true, switchSourceUserId: '999', qrIssuedAt: null,
    updatedAt: Date.now()
  }), 'utf8')
  assert.equal(testHooks.restorePersistedLoginState().state, 'idle')
  const beforeReconcile = authStatusCalls()
  await testHooks.checkActiveIdentity()
  assert.ok(authStatusCalls() > beforeReconcile, 'interrupted switch reconciliation must not be throttled')
  assert.equal(testHooks.loginState().state, 'signed-in', `interrupted switch should self-heal: ${testHooks.loginState().message}`)
  assert.ok(testHooks.loginState().message.includes('换号成功') && testHooks.loginState().message.includes('42'))

  // 6) Once the flow settles back to plain idle, the throttle applies again.
  await testHooks.stopLogin('cancelled', 'cleanup reconcile throttle check')
  const settled = authStatusCalls()
  await testHooks.checkActiveIdentity()
  assert.equal(authStatusCalls(), settled, 'settled idle state must be throttled again')

  console.log('idle identity poll throttling, probe reuse, env override/guard, orphan and interrupted-switch fast paths passed')
} finally {
  try { await worker.deactivate() } catch {}
  rmSync(root, { recursive: true, force: true })
}
