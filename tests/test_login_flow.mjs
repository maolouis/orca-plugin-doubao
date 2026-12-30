import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import process from 'node:process'
import jsQR from 'jsqr'
import { PNG } from 'pngjs'
import QRCode from 'qrcode'

const fake = process.argv[2]
assert.ok(fake, 'fake CLI path is required')
const root = mkdtempSync(join(tmpdir(), 'doubao-login-test-'))
const source = join(root, 'official-qr.png')
const emitted = join(root, 'emitted-qr.png')
const auth = join(root, 'auth-state')
await QRCode.toFile(source, 'doubao-login-test', { errorCorrectionLevel: 'M' })

process.env.DOUBAO_ACP_CLI_EXE = resolve(fake)
process.env.FAKE_AUTH_FILE = auth
process.env.LOCALAPPDATA = root
process.env.HOME = root
process.env.APPDATA = join(root, 'roaming')
process.env.FAKE_QR_SOURCE = source
process.env.FAKE_QR_PATH = emitted.replaceAll('\\', '/')
process.env.DOUBAO_ACP_LOGIN_RETRY_MS = '60'
process.env.DOUBAO_ACP_LOGIN_QR_TIMEOUT_MS = '3000'
process.env.DOUBAO_ACP_LOGIN_SCAN_MS = '6000'
process.env.DOUBAO_ACP_LOGIN_BUDGET_MS = '45000'
process.env.DOUBAO_ACP_AUTH_TIMEOUT_MS = '5000'

const workerModule = await import('../src/worker.ts')
const { testHooks } = workerModule

async function waitFor(states, timeout = 20000) {
  const deadline = Date.now() + timeout
  while (Date.now() < deadline) {
    const state = testHooks.loginState()
    if (states.includes(state.state)) return state
    await new Promise((resolveWait) => setTimeout(resolveWait, 25))
  }
  throw new Error(`timed out; current state is ${testHooks.loginState().state}: ${testHooks.loginState().message}`)
}

async function begin(mode) {
  process.env.FAKE_LOGIN_MODE = mode
  rmSync(auth, { force: true })
  await testHooks.startLogin()
  return waitFor(mode === 'wait' ? ['qr'] : ['signed-in', 'expired', 'failed'], 12000)
}

try {
  const pluginRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
  const parsed = testHooks.qrPathFromOutput(`QR code: ${process.env.FAKE_QR_PATH}`)
  assert.equal(parsed, process.env.FAKE_QR_PATH)
  const published = testHooks.publishQr(source)
  // QR images must live under a node_modules segment so Orca's dev-watcher never
  // reloads the worker on QR write/clear, and NEVER in pluginDir()/assets.
  assert.ok(published.startsWith('node_modules/.doubao-acp-qr/'), `QR asset must be under isolated node_modules dir, got ${published}`)
  const publishedFile = resolve(published)
  assert.ok(!publishedFile.startsWith(join(pluginRoot, 'assets')), 'QR PNG must NOT be written under pluginDir()/assets')
  const publishedPng = PNG.sync.read(readFileSync(publishedFile))
  const publishedDecoded = jsQR(new Uint8ClampedArray(publishedPng.data), publishedPng.width, publishedPng.height)
  assert.equal(publishedDecoded?.data, 'doubao-login-test', 'panel QR must decode to official CLI payload')
  testHooks.clearLoginQr()

  process.env.FAKE_LOGIN_MODE = 'success'
  rmSync(auth, { force: true })
  await testHooks.startLogin()
  await waitFor(['qr', 'signed-in'])
  const signedIn = await waitFor(['signed-in'], 25000)
  assert.equal(signedIn.state, 'signed-in')
  const authState = await testHooks.readAuth(true)
  assert.equal(authState.userId, '42', JSON.stringify(authState))

  await testHooks.switchAccount()
  const earlySwitch = await waitFor(['signed-in', 'failed'], 25000)
  assert.equal(earlySwitch.state, 'signed-in', earlySwitch.message)

  await begin('wait')
  const cancelled = await testHooks.stopLogin('cancelled', 'test cancellation')
  assert.equal(cancelled.state, 'cancelled')

  const expired = await begin('expired')
  assert.equal(expired.state, 'expired')

  const failed = await begin('fail')
  assert.equal(failed.state, 'failed')

  // QR_IMAGE= prefix + ANSI wrapper is recognized.
  const ansiQr = `\x1b[32mQR_IMAGE=${process.env.FAKE_QR_PATH}\x1b[0m`
  assert.equal(testHooks.qrPathFromOutput(ansiQr), process.env.FAKE_QR_PATH)

  // Regression: CLI prints QR_IMAGE= before the PNG exists on disk; worker must
  // wait for the file instead of killing the login child on first ENOENT, and
  // must publish under a brand-new file name every time (Issue #17 caching).
  process.env.FAKE_QR_FORMAT = 'qr_image'
  process.env.FAKE_QR_WRITE_DELAY_MS = '600'
  process.env.FAKE_LOGIN_MODE = 'success'
  rmSync(auth, { force: true })
  const starting = await testHooks.startLogin()
  assert.equal(starting.state, 'starting')
  const delayedQr = await waitFor(['qr'], 15000)
  assert.ok(delayedQr.qrAsset && existsSync(resolve(delayedQr.qrAsset)))
  const delayedDecoded = jsQR(
    new Uint8ClampedArray(PNG.sync.read(readFileSync(resolve(delayedQr.qrAsset))).data),
    PNG.sync.read(readFileSync(resolve(delayedQr.qrAsset))).width,
    PNG.sync.read(readFileSync(resolve(delayedQr.qrAsset))).height
  )
  assert.equal(delayedDecoded?.data, 'doubao-login-test')
  const signedAfterDelay = await waitFor(['signed-in'], 25000)
  assert.equal(signedAfterDelay.state, 'signed-in')
  delete process.env.FAKE_QR_FORMAT
  delete process.env.FAKE_QR_WRITE_DELAY_MS

  // Regression: transient conflict / exit 7 before a QR is printed is retried
  // automatically in the background instead of surfacing an immediate failure.
  const transientCounter = join(root, 'transient-counter.txt')
  rmSync(transientCounter, { force: true })
  process.env.FAKE_LOGIN_TRANSIENT_FILE = transientCounter
  process.env.FAKE_LOGIN_TRANSIENT_COUNT = '2'
  process.env.FAKE_LOGIN_MODE = 'success'
  rmSync(auth, { force: true })
  await testHooks.startLogin()
  const retriedSigned = await waitFor(['signed-in'], 25000)
  assert.equal(retriedSigned.state, 'signed-in')
  delete process.env.FAKE_LOGIN_TRANSIENT_FILE
  delete process.env.FAKE_LOGIN_TRANSIENT_COUNT

  // Regression: stale auth status still says 'ok' for several probes right
  // after logout. switchAccount / startLogin must NOT short-circuit to
  // 'signed-in' and must actually spawn official login and show a fresh QR.
  const staleCounter = join(root, 'auth-stale-counter.txt')
  rmSync(staleCounter, { force: true })
  writeFileSync(auth, 'signed-in')
  process.env.FAKE_AUTH_STALE_COUNTER = staleCounter
  process.env.FAKE_AUTH_STALE_COUNT = '8'
  process.env.FAKE_LOGIN_MODE = 'wait'
  const switchStart = await testHooks.switchAccount()
  assert.equal(switchStart.state, 'starting')
  const switchQr = await waitFor(['qr'], 25000)
  assert.equal(switchQr.state, 'qr')
  assert.notEqual(switchQr.qrAsset, delayedQr.qrAsset, 'each QR must use a unique asset path')
  await testHooks.stopLogin('cancelled', 'stale-ok regression done')
  delete process.env.FAKE_AUTH_STALE_COUNTER
  delete process.env.FAKE_AUTH_STALE_COUNT
  rmSync(staleCounter, { force: true })

  // Regression: cancelling during retry backoff must stay 'cancelled' and not
  // spawn another attempt or overwrite state later.
  const longCounter = join(root, 'long-transient-counter.txt')
  rmSync(longCounter, { force: true })
  process.env.FAKE_LOGIN_TRANSIENT_FILE = longCounter
  process.env.FAKE_LOGIN_TRANSIENT_COUNT = '50'
  process.env.DOUBAO_ACP_LOGIN_RETRY_MS = '400'
  rmSync(auth, { force: true })
  await testHooks.startLogin()
  await new Promise((resolveWait) => setTimeout(resolveWait, 120))
  const cancelledInBackoff = await testHooks.stopLogin('cancelled', 'user cancelled during retry')
  assert.equal(cancelledInBackoff.state, 'cancelled')
  await new Promise((resolveWait) => setTimeout(resolveWait, 900))
  assert.equal(testHooks.loginState().state, 'cancelled', 'login must not resurrect after cancellation')
  delete process.env.FAKE_LOGIN_TRANSIENT_FILE
  delete process.env.FAKE_LOGIN_TRANSIENT_COUNT
  process.env.DOUBAO_ACP_LOGIN_RETRY_MS = '60'

  // Real Doubao CLI 2.38.x `auth status` wording classification:
  // re-verification / lock / service warm-up -> 'unknown' (never clear identity);
  // confirmed logged-out / credential invalid -> 'failed' (clear identity),
  // even when mixed with transient words.
  const authOutCases = [
    ['当前无法确认登录状态', 'unknown'],
    ['当前会话无法在线复核，请稍后重试', 'unknown'],
    ['在线复核的会话已结束', 'unknown'],
    ['登录会话正被其他 CLI 进程使用，请等待该进程退出', 'unknown'],
    ['设备注册服务暂时不可用', 'unknown'],
    ['暂时无法确认登录状态', 'unknown'],
    ['当前未登录', 'failed'],
    ['已在本机退出登录', 'failed'],
    ['已退出登录', 'failed'],
    ['登录凭据或账号身份已失效', 'failed'],
    ['未找到通过验证的账号会话', 'failed'],
    ['登录凭据或账号身份已失效，当前无法确认登录状态', 'failed']
  ]
  const authOutFile = join(root, 'fake-auth-stdout.txt')
  process.env.FAKE_AUTH_STDOUT_FILE = authOutFile
  for (const [text, expectedState] of authOutCases) {
    writeFileSync(authOutFile, text, 'utf8')
    const a = await testHooks.readAuth(false)
    assert.equal(a.state, expectedState, `unexpected auth classification for "${text}": ${JSON.stringify(a)}`)
    assert.equal(a.userId, null, 'non-ok auth must never expose a userId')
  }
  delete process.env.FAKE_AUTH_STDOUT_FILE

  // Regression: already logged out -> switchAccount must NOT spawn redundant
  // `doubao logout`, and real session-lock exit code 1 (not 7) must auto-retry
  // until QR appears.
  const lockCounter = join(root, 'real-lock-counter.txt')
  const logoutCounter = join(root, 'logout-count.txt')
  rmSync(lockCounter, { force: true })
  rmSync(logoutCounter, { force: true })
  rmSync(auth, { force: true })
  process.env.FAKE_LOGOUT_COUNT_FILE = logoutCounter
  process.env.FAKE_LOGIN_SCENARIO = 'real_lock'
  process.env.FAKE_LOGIN_SCENARIO_FILE = lockCounter
  process.env.FAKE_LOGIN_SCENARIO_COUNT = '3'
  process.env.FAKE_LOGIN_MODE = 'wait'
  await testHooks.switchAccount()
  const lockQr = await waitFor(['qr'], 20000)
  assert.equal(lockQr.state, 'qr')
  assert.ok(lockQr.qrAsset && existsSync(resolve(lockQr.qrAsset)))
  assert.equal(existsSync(logoutCounter), false, 'redundant doubao logout must not run when already logged out')
  assert.ok(Number(readFileSync(lockCounter, 'utf8').trim()) >= 4, 'real-lock exit 1 attempts must have been retried')
  await testHooks.stopLogin('cancelled', 'real_lock regression done')
  delete process.env.FAKE_LOGOUT_COUNT_FILE
  delete process.env.FAKE_LOGIN_SCENARIO
  delete process.env.FAKE_LOGIN_SCENARIO_FILE
  delete process.env.FAKE_LOGIN_SCENARIO_COUNT

  // Regression: a QR that expires on the CLI side while displayed must be
  // replaced automatically with a NEW qrAsset filename, never stuck on
  // expired/failed, and never require a manual click.
  const expireCounter = join(root, 'qr-expire-counter.txt')
  rmSync(expireCounter, { force: true })
  rmSync(auth, { force: true })
  process.env.FAKE_LOGIN_SCENARIO = 'qr_expire_once'
  process.env.FAKE_LOGIN_SCENARIO_FILE = expireCounter
  process.env.FAKE_LOGIN_MODE = 'wait'
  await testHooks.startLogin()
  const firstQrState = await waitFor(['qr'], 8000)
  const firstAsset = firstQrState.qrAsset
  assert.ok(firstAsset)
  const refreshDeadline = Date.now() + 15000
  let refreshedQr = testHooks.loginState()
  while (!(refreshedQr.state === 'qr' && refreshedQr.qrAsset && refreshedQr.qrAsset !== firstAsset) && Date.now() < refreshDeadline) {
    await new Promise((r) => setTimeout(r, 50))
    refreshedQr = testHooks.loginState()
  }
  assert.equal(refreshedQr.state, 'qr', `expected refreshed qr state, got ${refreshedQr.state}: ${refreshedQr.message}`)
  assert.notEqual(refreshedQr.qrAsset, firstAsset, 'auto-refreshed QR must publish a brand-new asset filename')
  assert.ok(existsSync(resolve(refreshedQr.qrAsset)), 'refreshed QR asset exists on disk')
  assert.ok(!existsSync(resolve(firstAsset)), 'previous QR asset removed so panel cache cannot serve stale image')
  await testHooks.stopLogin('cancelled', 'qr_expire_once regression done')
  delete process.env.FAKE_LOGIN_SCENARIO
  delete process.env.FAKE_LOGIN_SCENARIO_FILE

  // --- Real CLI 2.38.x behavior: `login` while already signed in prints
  // `登录成功，账号已通过验证` and exits 0 WITHOUT emitting a QR image. ---
  const shimDir = process.platform === 'win32' ? join(root, 'doubao-acp', 'bin') : join(root, '.doubao-acp', 'bin')
  const generationFile = join(shimDir, 'doubao-acp-account-generation.txt')
  const userFile = join(root, 'fake-user-id.txt')
  const modelFile = join(root, 'models.json')
  writeFileSync(modelFile, JSON.stringify({
    type: 'result', subtype: 'success', is_error: false,
    result: { type: 'model_list', models: [{ id: 'm-1', name: 'Model One', is_default: true }] }
  }) + '\n', 'utf8')
  process.env.FAKE_MODEL_FILE = modelFile
  process.env.FAKE_AUTH_USER_FILE = userFile
  process.env.FAKE_AUTH_USER_ID = '111'
  writeFileSync(userFile, '111', 'utf8')
  writeFileSync(auth, 'signed-in', 'utf8')
  process.env.FAKE_REAL_LOGIN_RULE = '1'
  process.env.FAKE_LOGIN_MODE = 'wait'

  // A) Plain "登录 CLI" while already logged in: preserved session must be
  // reported accurately (never "未能获取登录二维码"), never logout, keep auth.
  const plainLogoutCounter = join(root, 'plain-logout-count.txt')
  rmSync(plainLogoutCounter, { force: true })
  process.env.FAKE_LOGOUT_COUNT_FILE = plainLogoutCounter
  await testHooks.startLogin()
  const preservedPlain = await waitFor(['signed-in', 'failed'], 30000)
  assert.equal(preservedPlain.state, 'signed-in', `plain login on signed-in account should keep session: ${preservedPlain.message}`)
  assert.match(preservedPlain.message, /已是登录状态|保留现有会话|未重复扫码/)
  assert.ok(!/未能获取登录二维码/.test(preservedPlain.message), `must not report missing QR for preserved session: ${preservedPlain.message}`)
  assert.equal(existsSync(plainLogoutCounter), false, 'plain login must never logout an active account')
  assert.ok(existsSync(auth), 'account session remains intact after plain login preserved')

  // B) Switch account when the background service restores the old session:
  // first login attempt returns 登录成功 without QR -> worker must automatically
  // re-run logout, confirm logged-out, and get a real QR (never return old account).
  rmSync(plainLogoutCounter, { force: true })
  const restoreScenarioCounter = join(root, 'restore-scenario-counter.txt')
  rmSync(restoreScenarioCounter, { force: true })
  rmSync(generationFile, { force: true })
  process.env.FAKE_LOGIN_SCENARIO = 'restore_session_once'
  process.env.FAKE_LOGIN_SCENARIO_FILE = restoreScenarioCounter
  process.env.FAKE_OLD_USER_ID = '111'
  await testHooks.checkActiveIdentity(true) // sets lastAuthUserId = '111'
  await testHooks.switchAccount()
  const restoredQr = await waitFor(['qr', 'failed'], 25000)
  assert.equal(restoredQr.state, 'qr', `expected real switch QR after session auto-restore, got ${restoredQr.state}: ${restoredQr.message}`)
  assert.ok(restoredQr.message.includes('换号登录'), `switch QR should be labeled as switch login: ${restoredQr.message}`)
  assert.ok(restoredQr.qrAsset && existsSync(resolve(restoredQr.qrAsset)), 'switch QR png exists on disk')
  const switchPng = PNG.sync.read(readFileSync(resolve(restoredQr.qrAsset)))
  assert.equal(jsQR(new Uint8ClampedArray(switchPng.data), switchPng.width, switchPng.height)?.data, 'doubao-login-test')
  assert.ok(Number(readFileSync(plainLogoutCounter, 'utf8').trim()) >= 2, 'session auto-restore must trigger at least one extra automatic logout')
  assert.ok(!existsSync(auth), 'account must be logged out when switch QR is shown (not bounced back to old account)')
  assert.ok(!existsSync(generationFile), 'MUST NOT fence sessions (kill chat bridge / refresh panel) before switch completes')

  // C) Clicking "手动换新码" during an in-flight switch must keep switch semantics
  // (not degrade to plain login that reports the restored old account). When the
  // phone scan then signs into a DIFFERENT account (222), only then may the worker
  // fence old sessions and refresh the model snapshot for the new account.
  writeFileSync(auth, 'signed-in', 'utf8')
  writeFileSync(userFile, '111', 'utf8')
  process.env.FAKE_LOGIN_MODE = 'success'
  process.env.FAKE_LOGIN_USER_ID = '222'
  process.env.FAKE_AUTH_USER_ID = '222'
  testHooks.startLoginInternal(true)
  const switchedIn = await waitFor(['signed-in', 'failed'], 20000)
  assert.equal(switchedIn.state, 'signed-in', `expected switch success for account 222, got ${switchedIn.state}: ${switchedIn.message}`)
  assert.ok(switchedIn.message.includes('换号成功') && switchedIn.message.includes('222'), `expected cross-account switch message, got: ${switchedIn.message}`)
  assert.equal(readFileSync(userFile, 'utf8').trim(), '222')
  // fenceAccountSessions runs fire-and-forget after publishing signed-in
  const genDeadline = Date.now() + 5000
  while (!existsSync(generationFile) && Date.now() < genDeadline) {
    await new Promise((r) => setTimeout(r, 50))
  }
  assert.ok(existsSync(generationFile), 'sessions must be fenced AFTER confirmed cross-account switch')
  const modelSnap = await testHooks.readAccountModelState()
  assert.ok(modelSnap && modelSnap.userId === '222', `model snapshot must be refreshed for new account 222: ${JSON.stringify(modelSnap)}`)

  delete process.env.FAKE_LOGIN_SCENARIO
  delete process.env.FAKE_LOGIN_SCENARIO_FILE
  delete process.env.FAKE_OLD_USER_ID
  delete process.env.FAKE_REAL_LOGIN_RULE
  delete process.env.FAKE_LOGIN_USER_ID
  delete process.env.FAKE_LOGOUT_COUNT_FILE
  process.env.FAKE_AUTH_USER_ID = '42'
  delete process.env.FAKE_AUTH_USER_FILE

  // Regression for Item #199 (v0.4.5 field report "二维码稳定 但是扫码登录不了一直请求卡死"):
  // official CLI exits non-zero quickly with "身份验证服务出错，请稍后重试" when passport
  // returns HTTP 403 in QR flow (phase=10). This is a passport rejection, NOT a local
  // service cold-start: it must do at most 1 polite retry, stop within seconds, surface
  // the real CLI error, and never respawn login in the background afterwards.
  assert.equal(testHooks.loginTransientOutput('身份验证服务出错，请稍后重试', 1), false)
  assert.equal(testHooks.loginTransientOutput('无法连接身份验证服务，请检查网络后重试', 1), false)
  assert.equal(testHooks.loginPassportFailureOutput('身份验证服务出错，请稍后重试'), true)
  assert.equal(testHooks.loginTransientOutput('登录会话正被其他 CLI 进程使用', 1), true)
  assert.equal(testHooks.loginTransientOutput('conflict: 正在切换账号，请稍后重试', 7), true)

  // Binary-verified HTTP 403 (phase=10, out_code=1) texts: no "身份验证服务", no
  // "http_status=403", and main line A alone has no "稍后重试" either. Exit code may
  // be 1 or 7; all variants must be passport=true and transient=false.
  const pTextA = '登录失败，请检查网络连接和本地存储权限后重试。若仍失败，请联系支持。'
  const pTextB = `${pTextA}\n登录服务返回了无法识别的结果，请稍后重试。若仍失败，请联系支持。`
  const pTextC = `${pTextA}请运行 \`doubao login\` 后重试。`
  for (const txt of [pTextA, pTextB, pTextC]) {
    for (const exitCode of [1, 7, null]) {
      assert.equal(testHooks.loginPassportFailureOutput(txt), true, `real 403 text must be passport: ${txt}`)
      assert.equal(testHooks.loginTransientOutput(txt, exitCode), false, `real 403 text must NOT be transient (code=${exitCode}): ${txt}`)
    }
  }
  assert.equal(testHooks.loginPassportFailureOutput('conflict: 正在切换账号，请稍后重试'), false)
  assert.equal(testHooks.loginTransientOutput('conflict: 正在切换账号，请稍后重试', 7), true)

  const p403Counter = join(root, 'passport-403-counter.txt')
  rmSync(p403Counter, { force: true })
  rmSync(auth, { force: true })
  process.env.FAKE_LOGIN_SCENARIO = 'passport_403_always'
  process.env.FAKE_LOGIN_SCENARIO_FILE = p403Counter
  process.env.FAKE_LOGIN_MODE = 'wait'
  process.env.DOUBAO_ACP_LOGIN_RETRY_MS = '200'
  const t403Start = Date.now()
  await testHooks.startLogin()
  const failed403 = await waitFor(['failed'], 8000)
  const elapsed403 = Date.now() - t403Start
  assert.equal(failed403.state, 'failed', `expected failed for persistent passport 403, got ${failed403.state}: ${failed403.message}`)
  assert.ok(failed403.message.includes('身份验证服务出错'), `message must surface real CLI error, got: ${failed403.message}`)
  assert.ok(failed403.message.includes('已停止自动重试'), `message must state auto-retry stopped, got: ${failed403.message}`)
  assert.ok(!/仍在恢复/.test(failed403.message), `must not claim background service is still recovering: ${failed403.message}`)
  assert.ok(elapsed403 < 7000, `passport 403 must stop within seconds, took ${elapsed403}ms`)
  assert.equal(Number(readFileSync(p403Counter, 'utf8').trim()), 2, 'exactly 1 initial attempt + 1 passport retry = 2 CLI spawns')
  await new Promise((r) => setTimeout(r, 1500))
  assert.equal(Number(readFileSync(p403Counter, 'utf8').trim()), 2, 'no background login respawns after passport 403 failure')
  assert.equal(testHooks.loginState().state, 'failed', 'state stays failed, never flips back to starting')
  delete process.env.FAKE_LOGIN_SCENARIO
  delete process.env.FAKE_LOGIN_SCENARIO_FILE
  rmSync(p403Counter, { force: true })
  process.env.DOUBAO_ACP_LOGIN_RETRY_MS = '60'

  // Real HTTP 403 main-text variants with exit code 7 (binary-verified phase=10 out_code=1):
  // attempt 1 emits main text A only, attempt 2 emits text C (with `doubao login` hint).
  // Must still be classified as passport 403 (exactly 2 spawns), NOT local transient (7 spawns).
  const p403Code7Counter = join(root, 'passport-403-code7-counter.txt')
  rmSync(p403Code7Counter, { force: true })
  rmSync(auth, { force: true })
  process.env.FAKE_LOGIN_SCENARIO = 'passport_403_code7'
  process.env.FAKE_LOGIN_SCENARIO_FILE = p403Code7Counter
  process.env.FAKE_LOGIN_MODE = 'wait'
  process.env.DOUBAO_ACP_LOGIN_RETRY_MS = '200'
  const t403C7Start = Date.now()
  await testHooks.startLogin()
  const failed403Code7 = await waitFor(['failed'], 10000)
  const elapsed403Code7 = Date.now() - t403C7Start
  assert.equal(failed403Code7.state, 'failed', `expected failed for code=7 passport 403, got ${failed403Code7.state}: ${failed403Code7.message}`)
  assert.ok(failed403Code7.message.includes('请检查网络连接和本地存储权限后重试'), `message must surface real CLI 403 main text, got: ${failed403Code7.message}`)
  assert.ok(failed403Code7.message.includes('限流') && failed403Code7.message.includes('已停止自动重试'), `message must explain gateway rate-limit cooldown and stopped retry, got: ${failed403Code7.message}`)
  assert.ok(failed403Code7.message.includes('冷却期未过同样会失败'), `message must clarify terminal login also fails during cooldown, got: ${failed403Code7.message}`)
  assert.ok(!/本地登录服务正在启动/.test(failed403Code7.message), `403 must never display local service starting message: ${failed403Code7.message}`)
  assert.ok(elapsed403Code7 < 8000, `code=7 passport 403 must stop within seconds, took ${elapsed403Code7}ms`)
  assert.equal(Number(readFileSync(p403Code7Counter, 'utf8').trim()), 2, 'code=7 passport 403 must do exactly 1 initial + 1 passport retry = 2 spawns, not transient retries')
  await new Promise((r) => setTimeout(r, 1200))
  assert.equal(Number(readFileSync(p403Code7Counter, 'utf8').trim()), 2, 'no background login respawns after code=7 passport 403 failure')
  assert.equal(testHooks.loginState().state, 'failed', 'state stays failed after code=7 passport 403')
  delete process.env.FAKE_LOGIN_SCENARIO
  delete process.env.FAKE_LOGIN_SCENARIO_FILE
  rmSync(p403Code7Counter, { force: true })
  process.env.DOUBAO_ACP_LOGIN_RETRY_MS = '60'

  // A single transient passport hiccup gets 1 polite retry and then stays on the live QR.
  const p403OnceCounter = join(root, 'passport-403-once-counter.txt')
  rmSync(p403OnceCounter, { force: true })
  rmSync(auth, { force: true })
  process.env.FAKE_LOGIN_SCENARIO = 'passport_403_once'
  process.env.FAKE_LOGIN_SCENARIO_FILE = p403OnceCounter
  process.env.FAKE_LOGIN_MODE = 'wait'
  await testHooks.startLogin()
  const recoveredQr = await waitFor(['qr'], 8000)
  assert.equal(recoveredQr.state, 'qr')
  assert.ok(recoveredQr.qrAsset && existsSync(resolve(recoveredQr.qrAsset)))
  assert.equal(Number(readFileSync(p403OnceCounter, 'utf8').trim()), 2, 'one retry after transient passport 403 then real QR')
  await testHooks.stopLogin('cancelled', 'passport_403_once regression done')
  await new Promise((r) => setTimeout(r, 500))
  assert.equal(testHooks.loginState().state, 'cancelled', 'state stays cancelled after stopping recovered QR')
  assert.equal(Number(readFileSync(p403OnceCounter, 'utf8').trim()), 2, 'no new login attempts after cancel')
  delete process.env.FAKE_LOGIN_SCENARIO
  delete process.env.FAKE_LOGIN_SCENARIO_FILE
  rmSync(p403OnceCounter, { force: true })

  // D) Persisted loginState recovery across worker reload: fresh live QR files
  // restore as `qr`; missing PNG files never restore as dead QR. Fresh `starting`
  // flows recover as tracked orphans (auto-resumed/monitored, NOT bogus idle), and
  // only genuinely aged-out `starting` windows settle to non-spinning states.
  const loginStateFile = join(dirname(shimDir), 'doubao-login-state.json')
  writeFileSync(loginStateFile, JSON.stringify({
    state: 'starting', message: '正在启动官方豆包 CLI 登录并获取二维码…', qrAsset: null, startedAt: Date.now(), afterSwitch: true, switchSourceUserId: '555'
  }), 'utf8')
  const freshStarting = testHooks.restorePersistedLoginState()
  assert.equal(freshStarting.state, 'starting', 'fresh starting flow must recover as tracked starting, not an idle interruption banner')
  assert.ok(!freshStarting.message.includes('后台重启中断'), 'must never claim background restart interrupted an active flow')
  await testHooks.stopLogin('cancelled', 'reset after fresh starting recovery check')
  writeFileSync(loginStateFile, JSON.stringify({
    state: 'starting', message: 'old starting before restart', qrAsset: null, startedAt: Date.now() - 3600_000, updatedAt: Date.now() - 3600_000, afterSwitch: false
  }), 'utf8')
  const staleStarting = testHooks.restorePersistedLoginState()
  assert.equal(staleStarting.state, 'idle', 'genuinely aged-out starting state must settle to non-spinning idle')
  assert.ok(!staleStarting.message.includes('后台重启中断'), 'stale starting message must not blame background restart interruption')
  writeFileSync(loginStateFile, JSON.stringify({
    state: 'qr', message: 'old dead qr', qrAsset: 'assets/nonexistent-doubao-login-qr-dead.png', startedAt: Date.now(), afterSwitch: true
  }), 'utf8')
  const deadQrRecovered = testHooks.restorePersistedLoginState()
  assert.equal(deadQrRecovered.state, 'expired', 'missing QR image on disk must never restore as a dead qr state')
  assert.ok(!existsSync(resolve(deadQrRecovered.qrAsset ?? '')) || deadQrRecovered.qrAsset === null)

  // E) Simulate Orca's dev-watcher plugin-host reload WHILE a switch QR is on screen
  // (v0.4.4 field bug: QR flashed twice then vanished because deactivate killed the
  // login child, deleted the PNG, and the next activate restored a dead 'expired').
  await testHooks.stopLogin('cancelled', 'prepare reload regression')
  testHooks.clearLoginQr()
  writeFileSync(auth, 'fake', 'utf8')
  writeFileSync(userFile, '555', 'utf8')
  process.env.FAKE_AUTH_USER_FILE = userFile
  process.env.FAKE_AUTH_USER_ID = '555'
  await testHooks.checkActiveIdentity(true) // sets lastAuthUserId = '555' (old account)
  rmSync(generationFile, { force: true })
  process.env.FAKE_LOGIN_MODE = 'wait'
  await testHooks.switchAccount() // logs out 555 -> real QR
  const liveSwitchQr = await waitFor(['qr'], 20000)
  assert.equal(liveSwitchQr.state, 'qr')
  const liveQrFile = resolve(liveSwitchQr.qrAsset)
  assert.ok(existsSync(liveQrFile), 'switch QR png written on disk')
  assert.ok(!existsSync(generationFile), 'no session fence before QR / reload')

  // Host fires deactivate() on reload: live QR PNG must NOT be deleted and disk state must stay `qr`.
  await workerModule.deactivate()
  assert.ok(existsSync(liveQrFile), 'deactivate must NOT delete the live QR PNG on reload')
  const persistedOnUnload = JSON.parse(readFileSync(loginStateFile, 'utf8'))
  assert.equal(persistedOnUnload.state, 'qr', 'deactivate must NOT overwrite persisted qr state with idle/expired')
  assert.equal(persistedOnUnload.afterSwitch, true, 'persisted QR keeps switch semantics (afterSwitch=true)')
  assert.equal(testHooks.loginState().state, 'qr', 'in-memory loginState stays qr across deactivate')
  await testHooks.stopLogin('cancelled', 'clean up surviving child from simulated old host')

  // Simulate a brand-new worker instance restoring from disk: loginProcess is null here.
  // Model logout cold-start taking 200s BEFORE the QR was issued (qrIssuedAt is fresh).
  const freshPng = testHooks.publishQr(source)
  const nowMs = Date.now()
  writeFileSync(loginStateFile, JSON.stringify({
    state: 'qr', message: '【换号登录】扫码中', qrAsset: freshPng, startedAt: nowMs - 200000,
    afterSwitch: true, switchSourceUserId: '555', qrIssuedAt: nowMs
  }), 'utf8')
  const restoredLive = testHooks.restorePersistedLoginState()
  assert.equal(restoredLive.state, 'qr', `live switch QR must restore as qr even 200s after flow start (got ${restoredLive.state}: ${restoredLive.message})`)
  assert.equal(restoredLive.qrAsset, freshPng)

  // Old account (555) bounces back into logged-in before user scans: must NOT settle as switch success!
  writeFileSync(auth, 'fake', 'utf8')
  writeFileSync(userFile, '555', 'utf8')
  await testHooks.checkActiveIdentity()
  assert.equal(testHooks.loginState().state, 'qr', 'old account bounce-back must NOT settle an orphan switch QR as signed-in')

  // Phone scans NEW account (666): identity probe settles as switch success for 666 and fences AFTER success.
  writeFileSync(userFile, '666', 'utf8')
  process.env.FAKE_AUTH_USER_ID = '666'
  await testHooks.checkActiveIdentity()
  assert.equal(testHooks.loginState().state, 'signed-in', `orphan switch QR should settle after new account login: ${testHooks.loginState().message}`)
  assert.ok(testHooks.loginState().message.includes('换号成功') && testHooks.loginState().message.includes('666'), `expected cross-account switch message for 666: ${testHooks.loginState().message}`)
  const genDeadline2 = Date.now() + 5000
  while (!existsSync(generationFile) && Date.now() < genDeadline2) {
    await new Promise((r) => setTimeout(r, 50))
  }
  assert.ok(existsSync(generationFile), 'cross-account switch after reload must fence old sessions only AFTER success')
  const snapAfterReload = await testHooks.readAccountModelState()
  assert.ok(snapAfterReload && snapAfterReload.userId === '666', `model snapshot after reload must target new account 666: ${JSON.stringify(snapAfterReload)}`)

  // Truly aged QR (issued 200s ago, not just a slow logout flow) must expire cleanly on restore.
  const oldPng = testHooks.publishQr(source)
  writeFileSync(loginStateFile, JSON.stringify({
    state: 'qr', message: 'old qr', qrAsset: oldPng, startedAt: Date.now() - 250000,
    afterSwitch: false, qrIssuedAt: Date.now() - 200000
  }), 'utf8')
  assert.equal(testHooks.restorePersistedLoginState().state, 'expired', 'a QR older than TTL must restore as expired, never as a dead code')

  // F) v0.4.9 root-cause regressions for "扫码后登录失败" and stale switch cards.
  await testHooks.stopLogin('cancelled', 'prepare v0.4.9 regressions')
  for (const k of ['FAKE_LOGIN_SCENARIO', 'FAKE_LOGIN_SCENARIO_FILE', 'FAKE_REAL_LOGIN_RULE', 'FAKE_AUTH_STDOUT_FILE', 'FAKE_LOGIN_TRANSIENT_FILE']) {
    delete process.env[k]
  }
  process.env.FAKE_AUTH_USER_FILE = userFile
  process.env.FAKE_LOGIN_MODE = 'success'
  rmSync(auth, { force: true })

  // F1) clearLoginQr never touches pluginDir()/assets (writing/deleting there trips dev-watcher).
  const assetsDir = join(pluginRoot, 'assets')
  mkdirSync(assetsDir, { recursive: true })
  const sentinelAsset = join(assetsDir, 'doubao-login-qr-devwatcher-sentinel.png')
  writeFileSync(sentinelAsset, 'sentinel-do-not-delete', 'utf8')
  testHooks.clearLoginQr()
  assert.ok(existsSync(sentinelAsset), 'clearLoginQr must NEVER delete files under pluginDir()/assets (avoids dev-watcher reload)')
  rmSync(sentinelAsset, { force: true })

  // F2) Post-QR exit 7 (non-passport, non-lock): NEVER trigger the 6x pre-QR transient loop,
  //     NEVER spawn a new QR right after the user scanned, NEVER say "未能获取登录二维码".
  const postQrCounter = join(root, 'post-qr-spawn-count')
  process.env.FAKE_LOGIN_SCENARIO = 'post_qr_code7_fail'
  process.env.FAKE_LOGIN_SCENARIO_FILE = postQrCounter
  process.env.DOUBAO_ACP_POST_QR_CONFIRM_MS = '1200'
  rmSync(postQrCounter, { force: true })
  rmSync(auth, { force: true })
  await testHooks.startLogin()
  const postQr7 = await waitFor(['failed'], 15000)
  assert.ok(!postQr7.message.includes('未能获取登录二维码'), `post-QR exit 7 must never be reported as missing QR: ${postQr7.message}`)
  assert.ok(postQr7.message.includes('扫码后登录未完成'), `post-QR exit 7 must report an accurate post-scan failure: ${postQr7.message}`)
  assert.equal(Number(readFileSync(postQrCounter, 'utf8').trim()), 1, 'post-QR exit 7 must NOT spawn repeated fresh QR attempts')
  await new Promise((r) => setTimeout(r, 1500))
  assert.equal(Number(readFileSync(postQrCounter, 'utf8').trim()), 1, 'no background retries may continue after post-QR failure settles')
  assert.equal(testHooks.loginState().state, 'failed')

  // F3) Post-QR non-zero exit (CLI says Login failed) BUT credentials are already written:
  //     post-QR confirmation window converges to signed-in without spawning another QR.
  rmSync(postQrCounter, { force: true })
  rmSync(auth, { force: true })
  process.env.FAKE_LOGIN_SCENARIO = 'post_qr_fail_but_authed'
  process.env.FAKE_LOGIN_USER_ID = '888'
  process.env.FAKE_AUTH_USER_ID = '888'
  process.env.DOUBAO_ACP_POST_QR_CONFIRM_MS = '4000'
  await testHooks.startLogin()
  const postQrAuthed = await waitFor(['signed-in'], 15000)
  assert.ok(postQrAuthed.message.includes('888'), `post-QR settle must recognize account 888: ${postQrAuthed.message}`)
  assert.ok(!postQrAuthed.message.includes('未能获取登录二维码'))
  assert.equal(Number(readFileSync(postQrCounter, 'utf8').trim()), 1)
  delete process.env.FAKE_LOGIN_USER_ID

  // F4) Explicit phone rejection after QR: immediate failed, zero auto-retry, zero QR churn.
  rmSync(postQrCounter, { force: true })
  rmSync(auth, { force: true })
  process.env.FAKE_LOGIN_SCENARIO = 'post_qr_rejected_phone'
  await testHooks.startLogin()
  const rejectedState = await waitFor(['failed'], 10000)
  assert.ok(rejectedState.message.includes('拒绝'), `phone rejection must mention rejection: ${rejectedState.message}`)
  assert.equal(Number(readFileSync(postQrCounter, 'utf8').trim()), 1, 'phone rejection must never auto-retry login')
  await new Promise((r) => setTimeout(r, 1200))
  assert.equal(testHooks.loginState().state, 'failed')

  // F5) Credentials become valid AFTER >8s of `failed` replies (old hard cap aborted at 8s
  //     and then misreported it as missing QR): finishLoginSuccess must wait the full grace.
  rmSync(postQrCounter, { force: true })
  rmSync(auth, { force: true })
  const failCounterFile = join(root, 'auth-fail-counter')
  rmSync(failCounterFile, { force: true })
  process.env.FAKE_LOGIN_SCENARIO = 'post_qr_delayed_verify'
  process.env.FAKE_AUTH_FAIL_COUNTER = failCounterFile
  process.env.FAKE_LOGIN_FAIL_PROBES = '8'
  process.env.FAKE_LOGIN_USER_ID = '999'
  process.env.FAKE_AUTH_USER_ID = '999'
  process.env.DOUBAO_ACP_LOGIN_FAILED_GRACE_MS = '20000'
  process.env.DOUBAO_ACP_LOGIN_VERIFY_TIMEOUT_MS = '30000'
  await testHooks.startLogin()
  const delayedVerified = await waitFor(['signed-in'], 30000)
  assert.ok(delayedVerified.message.includes('999'), `delayed credential settle (>8s) must succeed for 999: ${delayedVerified.message}`)
  assert.ok(!delayedVerified.message.includes('未能获取登录二维码'))
  delete process.env.FAKE_AUTH_FAIL_COUNTER
  delete process.env.FAKE_LOGIN_FAIL_PROBES
  delete process.env.FAKE_LOGIN_USER_ID
  delete process.env.DOUBAO_ACP_LOGIN_FAILED_GRACE_MS
  delete process.env.DOUBAO_ACP_LOGIN_VERIFY_TIMEOUT_MS

  // F6) Exact field reproduction (2026-12-25): on-disk JSON is the v0.4.7 "后台重启中断" idle
  //     with startedAt:null and afterSwitch:true, while CLI auth is ALREADY on the new account.
  const fieldJson = {
    state: 'idle',
    message: '上次换号准备因后台重启中断。可点击“刷新二维码”继续换号流程，或重新点击“引导换号”。',
    qrAsset: null,
    startedAt: null,
    afterSwitch: true,
    switchSourceUserId: '54349476678044',
    qrIssuedAt: null
  }
  writeFileSync(loginStateFile, JSON.stringify(fieldJson), 'utf8')
  writeFileSync(auth, 'fake', 'utf8')
  writeFileSync(userFile, '1124143425920211', 'utf8')
  process.env.FAKE_AUTH_USER_ID = '1124143425920211'
  const restoredField = testHooks.restorePersistedLoginState()
  assert.equal(restoredField.state, 'idle')
  assert.equal(restoredField.startedAt, null, 'restore must preserve startedAt:null instead of fabricating Date.now()')
  await testHooks.checkActiveIdentity()
  assert.equal(testHooks.loginState().state, 'signed-in', `field interruption card must self-heal to signed-in: ${testHooks.loginState().message}`)
  assert.ok(testHooks.loginState().message.includes('换号成功') && testHooks.loginState().message.includes('1124143425920211'), `expected switch success for 1124143425920211: ${testHooks.loginState().message}`)
  assert.equal(JSON.parse(readFileSync(loginStateFile, 'utf8')).state, 'signed-in', 'healed signed-in state must be persisted to disk')

  // F6b) Same interrupted leftover but user is NOT logged in: clear the scary "后台重启中断"
  //      banner into an honest actionable state (never fabricate signed-in).
  rmSync(auth, { force: true })
  writeFileSync(loginStateFile, JSON.stringify(fieldJson), 'utf8')
  testHooks.restorePersistedLoginState()
  await testHooks.checkActiveIdentity()
  assert.notEqual(testHooks.loginState().state, 'signed-in')
  assert.ok(!testHooks.loginState().message.includes('后台重启中断'), `unlogged interrupted banner must be cleaned up: ${testHooks.loginState().message}`)

  // F7) Fresh switch `starting` interrupted during QR request, then user finishes login:
  //     orphan tracking settles to signed-in for the NEW account without repeating logout.
  writeFileSync(loginStateFile, JSON.stringify({
    state: 'starting', message: '正在请求二维码…', qrAsset: null, startedAt: Date.now() - 5000,
    afterSwitch: true, switchSourceUserId: '54349476678044', loginPid: null
  }), 'utf8')
  assert.equal(testHooks.restorePersistedLoginState().state, 'starting')
  writeFileSync(auth, 'fake', 'utf8')
  writeFileSync(userFile, '123456789', 'utf8')
  process.env.FAKE_AUTH_USER_ID = '123456789'
  await testHooks.checkActiveIdentity()
  assert.equal(testHooks.loginState().state, 'signed-in', `orphan starting must settle on new account login: ${testHooks.loginState().message}`)
  assert.ok(testHooks.loginState().message.includes('123456789'))

  // F7b) Inherited `starting` whose recorded child PID is DEFINITELY dead: bounded auto-resume
  //      restarts QR acquisition automatically (no manual click) into an isolated QR asset.
  await testHooks.stopLogin('cancelled', 'reset before dead-pid auto-resume test')
  delete process.env.FAKE_LOGIN_SCENARIO
  delete process.env.FAKE_LOGIN_SCENARIO_FILE
  rmSync(auth, { force: true })
  const deadProc = spawn(process.execPath, ['-e', 'process.exit(0)'], { stdio: 'ignore' })
  await new Promise((r) => deadProc.once('exit', r))
  const deadPid = deadProc.pid
  writeFileSync(loginStateFile, JSON.stringify({
    state: 'starting', message: '正在启动官方豆包 CLI 登录并获取二维码…', qrAsset: null, startedAt: Date.now() - 30000,
    afterSwitch: false, loginPid: deadPid
  }), 'utf8')
  process.env.FAKE_LOGIN_MODE = 'wait'
  process.env.DOUBAO_ACP_ORPHAN_RESUME_MS = '50'
  assert.equal(testHooks.restorePersistedLoginState().state, 'starting')
  await testHooks.checkActiveIdentity()
  assert.equal(testHooks.loginState().state, 'starting', 'first dead-PID probe must allow grace, not immediately churn')
  await new Promise((r) => setTimeout(r, 150))
  await testHooks.checkActiveIdentity()
  const resumedQr = await waitFor(['qr'], 15000)
  assert.ok(resumedQr.qrAsset && resumedQr.qrAsset.startsWith('node_modules/.doubao-acp-qr/'), `auto-resumed QR must use isolated path: ${resumedQr.qrAsset}`)
  assert.ok(existsSync(resolve(resumedQr.qrAsset)), 'auto-resumed QR PNG must exist on disk')
  await testHooks.stopLogin('cancelled', 'cleanup auto-resumed login child')
  delete process.env.DOUBAO_ACP_ORPHAN_RESUME_MS
  delete process.env.FAKE_LOGIN_SCENARIO
  delete process.env.FAKE_LOGIN_SCENARIO_FILE
  delete process.env.DOUBAO_ACP_POST_QR_CONFIRM_MS

  delete process.env.FAKE_AUTH_USER_FILE
  process.env.FAKE_AUTH_USER_ID = '42'

  console.log('login QR format/IO retry, unique assets, transient retry, stale-ok switch, backoff cancel, real-string classification, real-lock retry, skip redundant logout, auto QR expiry refresh, preserved-session handling, auto-relogout on session restore, no-fence-before-QR, cross-account fence+model after scan, manual QR refresh switch semantics, loginState persistence recovery, reload-survives-QR-and-no-old-account-settle, and failure simulations passed')
} finally {
  try { await testHooks.stopLogin('cancelled', 'test cleanup') } catch {}
  testHooks.clearLoginQr()
  rmSync(root, { recursive: true, force: true })
}
