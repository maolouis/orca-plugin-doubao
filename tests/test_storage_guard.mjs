import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const worker = await import('../src/worker.ts')
const { testHooks } = worker
const { analyzeCliStorage, repairCliStorage, cliStorageConstants } = testHooks
const limits = cliStorageConstants()

const root = mkdtempSync(join(tmpdir(), 'doubao-storage-test-'))
const storage = join(root, 'db_storage.json')
const OLD_AT = Date.UTC(2026, 11, 20, 8, 0, 0)
const NEW_AT = Date.UTC(2027, 0, 1, 10, 0, 0)

function turn(at, contentLength) {
  const record = {
    receipts: [{
      messageId: 'm-' + String(at),
      at,
      operation: 'write',
      call: {
        toolCallId: 't-' + String(at),
        title: 'Write',
        kind: 'edit',
        rawInput: { content: 'x'.repeat(contentLength) }
      }
    }],
    messageIds: ['m-' + String(at)]
  }
  // The CLI stores mutation-turn values as double-encoded JSON strings.
  return JSON.stringify(JSON.stringify(record))
}

try {
  const oldBig = turn(OLD_AT, 3_800_000)
  const oldSmall = turn(OLD_AT + 1000, 2_300_000)
  const recent = turn(NEW_AT, 64)
  const originalValues = {
    'acp:session:s-old': JSON.stringify({ cwd: '/tmp' }),
    'acp:session:s-new': JSON.stringify({ cwd: '/tmp' }),
    'acp:choices:s-old': JSON.stringify({ mode: 'default' }),
    'acp:choices:s-new': JSON.stringify({ mode: 'default' }),
    'acp:choices:orphan-a': JSON.stringify({ mode: 'default' }),
    'acp:choices:orphan-b': JSON.stringify({ mode: 'default' }),
    'acp:mutation-turn:s-old:t1': oldBig,
    'acp:mutation-turn:s-old:t2': oldSmall,
    'acp:mutation-turn:s-new:t3': recent,
    'cli:unrelated': JSON.stringify({ keep: true })
  }
  const originalDoc = { values: originalValues, version: 1 }
  writeFileSync(storage, JSON.stringify(originalDoc), 'utf8')
  const originalBytes = readFileSync(storage)
  assert.ok(originalBytes.length >= limits.limit, 'fixture must reach the 4 MiB storage cap')

  const before = analyzeCliStorage(storage)
  assert.equal(before.exists, true)
  assert.equal(before.state, 'full')
  assert.equal(before.path, storage)
  assert.equal(before.limitBytes, limits.limit)
  assert.equal(before.orphanChoices, 2)
  assert.equal(before.turnRecords, 3)
  assert.equal(before.keys, Object.keys(originalValues).length)
  assert.match(before.note, /invalid argument/)

  const result = repairCliStorage(storage, limits.target)
  assert.equal(result.ok, true, result.steps.join('\n'))
  assert.equal(result.data.droppedChoices, 2)
  assert.equal(result.data.droppedTurns, 2, 'the two oldest turn receipts are trimmed to meet the target')
  const backup = result.data.backup
  assert.ok(backup && existsSync(backup), 'backup file exists')
  assert.deepEqual(readFileSync(backup), originalBytes, 'backup is byte-identical to the original storage')
  assert.ok(backup.startsWith(storage + '.bak-agent-'))
  assert.ok(statSync(storage).size <= limits.target + 1024, 'repaired file fits the target budget')

  const repaired = JSON.parse(readFileSync(storage, 'utf8'))
  assert.equal(repaired.version, 1)
  assert.equal(repaired.values['acp:choices:orphan-a'], undefined)
  assert.equal(repaired.values['acp:choices:orphan-b'], undefined)
  assert.equal(repaired.values['acp:choices:s-old'], originalValues['acp:choices:s-old'])
  assert.equal(repaired.values['acp:choices:s-new'], originalValues['acp:choices:s-new'])
  assert.equal(repaired.values['acp:mutation-turn:s-old:t1'], undefined)
  assert.equal(repaired.values['acp:mutation-turn:s-old:t2'], undefined)
  assert.equal(repaired.values['acp:mutation-turn:s-new:t3'], originalValues['acp:mutation-turn:s-new:t3'])
  assert.equal(repaired.values['cli:unrelated'], originalValues['cli:unrelated'])

  const after = analyzeCliStorage(storage)
  assert.equal(after.state, 'ok')
  assert.equal(after.orphanChoices, 0)
  assert.equal(after.turnRecords, 1)
  assert.ok(after.bytes < before.bytes)

  // A clean, small storage is left untouched: no backup, no rewrite.
  const cleanDir = join(root, 'clean')
  const clean = join(cleanDir, 'db_storage.json')
  const cleanDoc = {
    values: {
      'acp:session:s1': JSON.stringify({ cwd: '/tmp' }),
      'acp:choices:s1': JSON.stringify({ mode: 'default' }),
      'acp:mutation-turn:s1:t1': recent
    },
    version: 1
  }
  mkdirSync(cleanDir, { recursive: true })
  const cleanText = JSON.stringify(cleanDoc)
  writeFileSync(clean, cleanText, 'utf8')
  const noop = repairCliStorage(clean, limits.target)
  assert.equal(noop.ok, true)
  assert.equal(noop.data.backup, null)
  assert.equal(noop.data.droppedChoices, 0)
  assert.equal(noop.data.droppedTurns, 0)
  assert.equal(readFileSync(clean, 'utf8'), cleanText)
  assert.deepEqual(readdirSync(cleanDir), ['db_storage.json'])
  const cleanStatus = analyzeCliStorage(clean)
  assert.equal(cleanStatus.state, 'ok')
  assert.equal(cleanStatus.orphanChoices, 0)

  // Missing or unreadable storage never throws and never creates files.
  const missing = analyzeCliStorage(join(root, 'nope', 'db_storage.json'))
  assert.equal(missing.exists, false)
  assert.equal(missing.state, 'ok')
  const missingRepair = repairCliStorage(join(root, 'nope', 'db_storage.json'), limits.target)
  assert.equal(missingRepair.ok, false)

  console.log('test_storage_guard.mjs: OK')
} finally {
  rmSync(root, { recursive: true, force: true })
}
