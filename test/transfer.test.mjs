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

test('download preserves App tags and equivalent times across reload, edit and upload', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-app-snapshot-'))
  try {
    const store = await new Store(root).load()
    const fixture = await new Store(join(root, 'fixture')).load()
    const item = await fixture.upsert({ name: '测试联系人' })
    const tags = ['甲，乙', '第二个', '第三个', '第四个', '第五个']
    const at = '2026-12-08T09:00:00+08:00'
    const utc = '2026-12-08T01:00:00.000Z'
    const interaction = { id: 'note-1', kind: 'note', text: '测试互动', at, origin: 'app' }
    const research = {
      id: 'research-1', at, title: '测试研究', focus: '', summary: '合成正文',
      sources: Array.from({ length: 9 }, (_, i) => ({
        url: `https://example.com/${i}`, title: `来源 ${i}`, site: 'example.com',
      })),
    }
    const remote = {
      revision: 1, waterline: '0', total: '0', messages: [],
      data: {
        categories: fixture.publicTypes(), profile: fixture.publicMe(),
        contacts: [{
          ...item, tags, origin: 'app', lastContactAt: at,
          nextStep: { text: '测试跟进', at: '2026-12-08T01:00:00Z' },
          timeline: [interaction], research: { updatedAt: at, entries: [research] },
        }],
      },
    }
    const user = randomUUID()
    let upload
    const auth = {
      userId: () => user,
      requestFor: async (_user, path, body) => {
        if (path.includes('/snapshot')) return structuredClone(remote)
        assert.ok(path.endsWith('/commit'))
        upload = body
        return { operation: body.operation }
      },
    }
    const run = async (jobs, direction) => {
      const preview = await jobs.prepare(direction)
      assert.deepEqual(preview.conflicts, [])
      await jobs.confirm(preview.id, {})
      return untilDone(jobs)
    }
    const jobs = createTransferJobs(store, auth)
    const card = remote.data.contacts[0]
    const localBefore = await store.upsert({ name: '本地测试联系人' })
    const fileBefore = await readFile(store.file, 'utf8')
    for (const rejected of ['2026-12-08T01:00:00.0001Z', '2026-02-30T01:00:00Z']) {
      card.timeline = [{ ...interaction, at: rejected }]
      const result = await run(jobs, 'download')
      assert.equal(result.state, 'failed')
      assert.match(result.error, /互动记录.*未写入/)
      assert.equal(await readFile(store.file, 'utf8'), fileBefore)
      const savedJob = JSON.parse(await readFile(join(root, 'transfer', user + '.json'), 'utf8'))
      assert.equal(savedJob.baseline, undefined)
    }
    card.timeline = [{ ...interaction, at }]
    card.research.entries[0].summary = '字'.repeat(8001)
    const tooLong = await run(jobs, 'download')
    assert.equal(tooLong.state, 'failed')
    assert.match(tooLong.error, /研究记录.*未写入/)
    assert.equal(await readFile(store.file, 'utf8'), fileBefore)
    card.research.entries[0].summary = '合成正文'
    const sources = card.research.entries[0].sources
    card.research.entries[0].sources = [...sources, ...Array.from({ length: 22 }, (_, i) => ({
      url: `https://example.com/extra-${i}`, title: `额外来源 ${i}`, site: 'example.com',
    }))]
    const tooManySources = await run(jobs, 'download')
    assert.equal(tooManySources.state, 'failed')
    assert.match(tooManySources.error, /研究记录.*未写入/)
    assert.equal(await readFile(store.file, 'utf8'), fileBefore)
    const rejectedJob = JSON.parse(await readFile(join(root, 'transfer', user + '.json'), 'utf8'))
    assert.equal(rejectedJob.baseline, undefined)
    card.research.entries[0].sources = sources
    const downloaded = await run(jobs, 'download')
    assert.equal(downloaded.state, 'succeeded', JSON.stringify(downloaded))

    const reloaded = await new Store(root).load()
    const person = reloaded.find('测试联系人')
    assert.ok(reloaded.find(localBefore.id))
    assert.deepEqual(person.tags, tags)
    assert.equal(person.origin, 'app')
    assert.equal(person.lastContactAt, utc)
    assert.equal(person.nextStep.at, utc)
    assert.equal(person.timeline[0].at, utc)
    assert.equal(person.timeline[0].text, interaction.text)
    assert.equal(person.timeline[0].origin, 'app')
    assert.equal(person.research.entries[0].at, utc)
    assert.deepEqual(person.research.entries[0].sources, sources)
    await reloaded.upsert({ id: person.id, company: '测试公司' })
    const uploaded = await run(createTransferJobs(reloaded, auth), 'upload')
    assert.equal(uploaded.state, 'succeeded', JSON.stringify(uploaded))
    const returned = upload.data.contacts.find(entry => entry.id === item.id)
    assert.deepEqual(returned.tags, tags)
    assert.deepEqual(returned.research.entries[0].sources, sources)
    assert.deepEqual(returned.timeline[0], { ...interaction, at: utc, syncId: person.timeline[0].syncId })
    assert.equal(returned.company, '测试公司')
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
