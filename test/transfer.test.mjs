import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { Store } from '../src/store.js'
import { createTransferJobs } from '../src/transfer-jobs.js'
import { recoverLocalTransfer, writeTransferFile } from '../src/transfer-local.js'
import { legacySyncId, mergeTransfer } from '../src/transfer-merge.js'

async function untilDone(jobs) {
  for (let i = 0; i < 100; i += 1) {
    const state = await jobs.status()
    if (state.state !== 'running') return state
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  throw new Error('background operation timed out')
}

test('upload and download preserve same-name contacts, origin and personal chat', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-transfer-test-'))
  try {
    const store = await new Store(root).load()
    const local = await store.upsert({ name: '同名' })
    await store.addNote(local.id, { text: 'DSH interaction' })
    await store.appendChat(local.id, { role: 'user', text: 'DSH chat' })
    await store.saveMe({ identity: { name: '我' } })
    await store.appendChat('me', { role: 'user', text: '我的档案聊天' })
    const remote = await new Store(join(root, 'remote-fixture')).load()
    await remote.upsert({ name: '同名' })
    let snapshot = {
      revision: 0,
      waterline: '0',
      data: {
        categories: remote.publicTypes(),
        contacts: remote.list().map(person => ({ ...person, origin: 'app' })),
        profile: remote.publicMe(),
      },
      messages: [],
    }
    const user = randomUUID()
    const receipts = new Map()
    let loseResponse = true
    const cloud = {
      userId: () => user,
      requestFor: async (owner, path, body) => {
        assert.equal(owner, user)
        if (path.includes('/snapshot')) return structuredClone(snapshot)
        if (path.includes('/receipt/')) return { receipt: receipts.get(path.split('/').at(-1)) }
        assert.ok(path.endsWith('/commit'))
        assert.equal(body.revision, snapshot.revision)
        const previous = snapshot.messages
        snapshot = {
          data: body.data,
          revision: snapshot.revision + 1,
          messages: [...previous, ...body.messages.map((item, index) =>
            ({ ...item, seq: String(previous.length + index + 1) }))],
          waterline: String(previous.length + body.messages.length),
        }
        const receipt = { operation: body.operation, revision: snapshot.revision }
        receipts.set(body.operation, receipt)
        if (loseResponse) {
          loseResponse = false
          throw new Error('simulated connection loss after commit')
        }
        return receipt
      },
    }
    const jobs = createTransferJobs(store, cloud)
    const up = await jobs.prepare('upload')
    assert.deepEqual(up.conflicts, [])
    assert.equal((await jobs.confirm(up.id, {})).state, 'running')
    assert.equal((await untilDone(jobs)).state, 'succeeded')
    assert.equal(snapshot.data.contacts.length, 2)
    assert.equal(snapshot.messages.length, 2)

    const down = await jobs.prepare('download')
    assert.deepEqual(down.conflicts, [])
    await jobs.confirm(down.id, {})
    const result = await untilDone(jobs)
    assert.equal(result.state, 'succeeded', JSON.stringify(result))
    const reloaded = await new Store(root).load()
    assert.equal(reloaded.list().length, 2)
    assert.equal(reloaded.find(local.id).origin, 'dsh')
    assert.equal(reloaded.list().find(item => item.id !== local.id).origin, 'app')
    assert.equal((await reloaded.chat(local.id)).entries[0].text, 'DSH chat')
    assert.equal((await reloaded.chat('me')).entries[0].text, '我的档案聊天')

    const repeat = await jobs.prepare('upload')
    await jobs.confirm(repeat.id, {})
    assert.equal((await untilDone(jobs)).state, 'succeeded')
    assert.equal(snapshot.data.contacts.length, 2)
    assert.equal(snapshot.messages.length, 2)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('no comparable name matching, three-way field merging and origin conflict', () => {
  const a = legacySyncId('a', 'contact', 'name')
  const b = legacySyncId('b', 'contact', 'name')
  const baseline = [{ syncId: a, name: '同名', company: '原公司', notes: '原备注', origin: 'dsh' }]
  const from = [{ ...baseline[0], notes: '新备注' }, { syncId: b, name: '同名' }]
  const to = [{ ...baseline[0], company: '新公司' }]
  const merged = mergeTransfer(from, to, baseline)
  assert.deepEqual(merged.conflicts, [])
  assert.equal(merged.data.length, 2)
  assert.equal(merged.data[0].company, '新公司')
  assert.equal(merged.data[0].notes, '新备注')
  const clash = mergeTransfer(from, [{ ...to[0], notes: '另一条备注', origin: 'app' }], baseline)
  assert.ok(clash.conflicts.some(item => item.reason === 'origin_mismatch' && !item.selectable))
  assert.ok(clash.conflicts.some(item => item.path.at(-1) === 'notes' && item.selectable))
})

test('an interrupted local multi-file write restores the original files on startup', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-transfer-recovery-'))
  try {
    const store = await new Store(root).load()
    await store.upsert({ name: '原名片' })
    const previous = await readFile(store.file, 'utf8')
    const before = { 'contacts.json': previous, 'me.json': null }
    const checksum = createHash('sha256').update(JSON.stringify(before)).digest('hex')
    await writeTransferFile(join(root, 'transfer', 'applying.json'), JSON.stringify({
      operation: randomUUID(), before, checksum,
    }))
    await writeTransferFile(store.file, JSON.stringify({ contacts: [] }))
    await writeTransferFile(store.meFile, '{}')
    await recoverLocalTransfer(store)
    assert.equal(await readFile(store.file, 'utf8'), previous)
    await assert.rejects(readFile(store.meFile), { code: 'ENOENT' })
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
