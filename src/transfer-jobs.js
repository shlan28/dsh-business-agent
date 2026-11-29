// Host 持有后台传输任务和已确认的同步基线，面板只读取进度。
import { createHash, randomUUID } from 'node:crypto'
import { promises as fs } from 'node:fs'
import { join } from 'node:path'
import { HttpError } from './store.js'
import { commonTransfer, legacySyncId, mergeTransfer } from './transfer-merge.js'
import { materialize, portable } from './transfer-data.js'
import { applyLocalTransfer, hasLocalReceipt, readLocalTransfer, writeTransferFile } from './transfer-local.js'

const cloud = '/v1/desktop-transfer'
const read = async file => {
  try {
    return JSON.parse(await fs.readFile(file, 'utf8'))
  } catch (error) {
    if (error.code === 'ENOENT') return null
    throw error
  }
}
const write = (file, value) => writeTransferFile(file, JSON.stringify(value))
const failure = error => ({ error: error?.message || '同步失败' })
const statesInProgress = new Set(['preparing', 'running'])

export function createTransferJobs(store, auth, { canApply = () => true } = {}) {
  const dir = join(store.dir, 'transfer')
  const active = new Map()
  const records = new Map()
  let preview = null
  let queued = Promise.resolve()
  let preparing = false

  function exclusive(task) {
    const result = queued.then(task, task)
    queued = result.catch(() => {})
    return result
  }

  function account() {
    const user = auth.userId()
    if (!user || !/^[a-f0-9-]{36}$/.test(user)) throw new HttpError(401, '请先登录')
    return user
  }

  const accountPath = user => join(dir, user + '.json')
  const visible = record => record && ({
    id: record.id, direction: record.direction, state: record.state, deferred: record.deferred,
    error: record.error, counts: record.counts,
  })

  async function localWorkspace() {
    const file = join(dir, 'workspace.json')
    const existing = await read(file)
    if (existing) return existing
    const created = randomUUID()
    await write(file, created)
    return created
  }

  async function readAccountRecord(user) {
    if (!records.has(user)) records.set(user, await read(accountPath(user)))
    return records.get(user)
  }

  async function setJob(user, job, baseline) {
    const record = { job, baseline }
    await write(accountPath(user), record)
    records.set(user, record)
  }

  async function complete(user, job, receipt) {
    const baseline = job.nextBaseline
    const done = { id: job.id, direction: job.direction, counts: job.counts, deferred: job.deferred, state: 'succeeded', receipt }
    await setJob(user, done, baseline)
    return visible(done)
  }

  async function readRemote(user) {
    const snapshot = await auth.requestFor(user, `${cloud}/snapshot`)
    let cursor = snapshot.next
    while (cursor) {
      const query = new URLSearchParams({
        after: cursor, revision: String(snapshot.revision), waterline: snapshot.waterline,
      })
      const page = await auth.requestFor(user, `${cloud}/snapshot?${query}`)
      if (page.revision !== snapshot.revision || page.waterline !== snapshot.waterline ||
          (page.next && BigInt(page.next) <= BigInt(cursor))) {
        throw new HttpError(409, '云端资料已变化，请重新预览')
      }
      for (const message of page.messages) snapshot.messages.push(message)
      cursor = page.next
    }
    if (snapshot.total !== undefined && String(snapshot.messages.length) !== snapshot.total) {
      throw new HttpError(409, '会话历史数量校验失败，请重新预览')
    }
    return snapshot
  }

  async function upload(user, job) {
    const bytes = Buffer.from(JSON.stringify(job.payload))
    const partSize = 1024 * 1024
    if (bytes.length <= partSize) return auth.requestFor(user, `${cloud}/commit`, job.payload)
    const parts = Math.ceil(bytes.length / partSize)
    if (parts > 64) throw new HttpError(413, '数据超过单次上传容量')
    for (let sequence = 0; sequence < parts; sequence += 1) {
      const content = bytes.subarray(sequence * partSize, (sequence + 1) * partSize).toString('base64')
      await auth.requestFor(user, `${cloud}/part`, { operation: job.id, sequence, content })
    }
    return auth.requestFor(user, `${cloud}/commit`, {
      operation: job.id, parts, sha256: createHash('sha256').update(bytes).digest('hex'),
    })
  }

  async function execute(user, job, baseline) {
    let attempted = false
    try {
      if (auth.userId() !== user) throw new HttpError(401, '请登录原账号以继续同步')
      if (job.direction === 'upload') {
        const current = await readLocalTransfer(store, job.local.workspace)
        if (current.revision !== job.local.revision) throw new HttpError(409, '本地资料已变化，请重新预览')
        attempted = true
        const receipt = await upload(user, job)
        return await complete(user, job, receipt)
      }
      if (!canApply()) throw new HttpError(409, '请等待当前会话结束后重新预览')
      const remote = await auth.requestFor(user, `${cloud}/snapshot?head=1`)
      if (remote.revision !== job.remote.revision || remote.waterline !== job.remote.waterline) {
        throw new HttpError(409, '云端资料已变化，请重新预览')
      }
      attempted = true
      await applyLocalTransfer(store, job.local, job.payload, job.id, user, () => auth.userId() === user)
      return await complete(user, job, { operation: job.id })
    } catch (error) {
      const terminalResponse = [400, 401, 403, 409, 413, 422].includes(error?.status)
      const state = attempted && !terminalResponse ? 'unconfirmed' : 'failed'
      const failed = { ...job, ...failure(error), state }
      await setJob(user, failed, baseline)
      return visible(failed)
    }
  }

  function start(user, job, baseline) {
    const pending = Promise.resolve()
      .then(() => execute(user, job, baseline))
      .catch(error => ({ ...visible(job), ...failure(error), state: 'unconfirmed' }))
      .finally(() => active.delete(user))
    active.set(user, pending)
  }

  function describe(prepared, choices) {
    const { source, target, baseline } = prepared
    const sourceProfile = source.records.profile
    const targetProfile = target.records.profile
    const deferred = Boolean(sourceProfile && targetProfile && sourceProfile.syncId !== targetProfile.syncId)
    const incoming = deferred ? {
      ...source.records, profile: undefined,
      messages: source.records.messages.filter(item => item.parent !== sourceProfile.syncId),
    } : source.records
    const result = mergeTransfer(incoming, target.records, baseline, choices)
    const changed = ['categories', 'contacts', 'messages'].map(key => [
      key, result.data[key].filter(item => !target.records[key].some(previous =>
        previous.syncId === item.syncId && JSON.stringify(previous) === JSON.stringify(item))).length,
    ])
    const conflicts = result.conflicts.map(item => {
      const [group, id] = item.path
      const record = Array.isArray(target.records[group])
        ? target.records[group].find(value => value.syncId === id) ?? source.records[group].find(value => value.syncId === id)
        : null
      return { ...item, label: record?.name ?? record?.label }
    })
    return { ...result, conflicts, deferred, counts: Object.fromEntries(changed) }
  }

  return {
    isApplying: () => active.size > 0,
    invalidate: () => { preview = null },
    status: () => exclusive(async () => {
      const user = account()
      const record = await readAccountRecord(user)
      const job = record?.job
      if (!job || active.has(user) || (!statesInProgress.has(job.state) && job.state !== 'unconfirmed')) return visible(job)
      if (job.direction === 'upload') {
        const { receipt } = await auth.requestFor(user, `${cloud}/receipt/${job.id}`)
        if (receipt) return complete(user, job, receipt)
      } else if (store.transferRecoveryRequired) {
        return { ...visible(job), state: 'unconfirmed', error: '恢复待处理，请重启 DSH 以重试恢复' }
      } else if (await hasLocalReceipt(store, job.id)) {
        return complete(user, job, { operation: job.id })
      }
      const interrupted = { ...job, state: 'interrupted' }
      await setJob(user, interrupted, record.baseline)
      return visible(interrupted)
    }),
    prepare: async direction => {
      const user = account()
      if (preparing || active.size) throw new HttpError(409, '已有同步任务在运行')
      if (!['upload', 'download'].includes(direction)) throw new HttpError(400, '无效的同步方向')
      preparing = true
      preview = null
      try {
        const previous = await readAccountRecord(user)
        if (statesInProgress.has(previous?.job?.state) || previous?.job?.state === 'unconfirmed') {
          throw new HttpError(409, '请先查询上一次同步结果')
        }
        const workspace = await localWorkspace()
        const [local, remote] = await Promise.all([
          readLocalTransfer(store, workspace), readRemote(user),
        ])
        if (auth.userId() !== user) throw new HttpError(401, '请登录原账号以继续同步')
        if (local.boundAccount && local.boundAccount !== user) {
          throw new HttpError(409, '本地同步资料已关联另一个账号')
        }
        const desktop = portable(local, `dsh:${workspace}`)
        const app = portable({ ...remote, allowPrivateConversations: true }, `app:${user}`)
        const [source, target] = direction === 'upload' ? [desktop, app] : [app, desktop]
        const prepared = { id: randomUUID(), direction, user, source, target, local, remote, baseline: previous?.baseline }
        const result = describe(prepared)
        preview = prepared
        return { id: prepared.id, direction, counts: result.counts, deferred: result.deferred, conflicts: result.conflicts }
      } finally {
        preparing = false
      }
    },
    confirm: (id, choices) => exclusive(async () => {
      const user = account()
      if (active.size || !preview || preview.id !== id || preview.user !== user) {
        throw new HttpError(409, '预览已过期，请重新预览')
      }
      if (!choices || typeof choices !== 'object' || Array.isArray(choices)) throw new HttpError(400, '无效的冲突选择')
      const result = describe(preview, choices)
      if (result.conflicts.length) return { id, direction: preview.direction, counts: result.counts, deferred: result.deferred, conflicts: result.conflicts }
      const { direction, source, target, local, remote, baseline } = preview
      const mapped = materialize(result.data, target)
      const payload = direction === 'upload' ? {
        operation: id, revision: remote.revision, waterline: remote.waterline, data: {
          ...remote.data, contacts: mapped.data.contacts, categories: mapped.data.categories, profile: mapped.data.profile,
        }, messages: mapped.newMessages,
      } : mapped
      const job = { id, direction, state: 'running', counts: result.counts, deferred: result.deferred,
        local: { workspace: local.workspace, revision: local.revision },
        remote: { revision: remote.revision, waterline: remote.waterline },
        nextBaseline: commonTransfer(source.records, result.data, baseline), payload }
      await setJob(user, job, baseline)
      preview = null
      start(user, job, baseline)
      return visible(job)
    }),
    retry: id => exclusive(async () => {
      const user = account()
      const record = await readAccountRecord(user)
      const job = record?.job
      if (active.size || job?.id !== id || job.state !== 'interrupted') {
        throw new HttpError(409, '当前任务不能续传，请重新预览')
      }
      const running = { ...job, state: 'running' }
      await setJob(user, running, record.baseline)
      start(user, running, record.baseline)
      return visible(running)
    }),
  }
}
