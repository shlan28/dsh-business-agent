// 读取磁盘原始记录，并以可恢复的提交日志协调多文件写入。
import { createHash, randomUUID } from 'node:crypto'
import { promises as fs } from 'node:fs'
import { dirname, join, relative } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { HttpError, LIMITS, Store, legacyResearchId } from './store.js'

const read = file => fs.readFile(file, 'utf8').catch(error => {
  if (error.code === 'ENOENT') return null
  throw error
})
const digest = data => createHash('sha256').update(JSON.stringify(data)).digest('hex')

export async function writeTransferFile(file, content) {
  await fs.mkdir(dirname(file), { recursive: true, mode: 0o700 })
  const tmp = file + '.' + randomUUID() + '.tmp'
  try {
    const handle = await fs.open(tmp, 'wx', 0o600)
    try {
      await handle.writeFile(content)
      await handle.sync()
    } finally {
      await handle.close()
    }
    await fs.rename(tmp, file)
  } finally {
    await fs.rm(tmp, { force: true })
  }
}

function parse(text, fallback, name) {
  if (text == null) return fallback
  try {
    return JSON.parse(text)
  } catch {
    throw new HttpError(422, `${name} 无法读取，请先恢复本地数据`)
  }
}

function journalPath(store) {
  return join(store.dir, 'transfer', 'applying.json')
}

function validateRelative(name) {
  if (!/^(contacts\.json|types\.json|me\.json|transfer-owner\.json|chats\/[a-zA-Z0-9_-]+\.json(\.bak)?)$/.test(name)) {
    throw new Error('无效的同步恢复路径')
  }
}

async function restoreFiles(store, files) {
  for (const [name, content] of Object.entries(files)) {
    validateRelative(name)
    const file = join(store.dir, name)
    if (content === null) await fs.rm(file, { force: true })
    else await writeTransferFile(file, content)
  }
}

export async function recoverLocalTransfer(store) {
  const path = journalPath(store)
  const content = await read(path)
  if (content == null) return
  const journal = parse(content, null, '同步日志')
  if (digest(journal.before) !== journal.checksum) throw new Error('同步恢复点校验失败')
  if (!/^[a-f0-9-]{36}$/.test(journal.operation)) throw new Error('无效的同步操作编号')
  if (!await hasLocalReceipt(store, journal.operation)) await restoreFiles(store, journal.before)
  await fs.rm(path, { force: true })
}

export async function hasLocalReceipt(store, operation) {
  return await read(join(store.dir, 'transfer', 'recovery', operation, 'committed')) === operation
}

export async function readLocalTransfer(store, workspace) {
  if (store.transferRecoveryRequired) throw new HttpError(409, '恢复待处理，请重启 DSH 以重试恢复')
  const writeQueue = store.queue
  await writeQueue
  const files = {}
  async function capture(file) {
    const name = relative(store.dir, file)
    validateRelative(name)
    return files[name] = await read(file)
  }
  const boundAccount = parse(await capture(join(store.dir, 'transfer-owner.json')), null, '同步账号')
  const rawContacts = parse(await capture(store.file), { contacts: [] }, '联系人')
  const rawTypes = parse(await capture(store.typesFile), { types: store.publicTypes() }, '分类')
  const profile = parse(await capture(store.meFile), store.publicMe(), '个人档案')
  const categories = Array.isArray(rawTypes) ? rawTypes : rawTypes.types
  if (!Array.isArray(rawContacts.contacts) || !Array.isArray(categories) || !profile?.identity) {
    throw new HttpError(422, '本地业务文件格式不完整')
  }
  const contacts = rawContacts.contacts.map(item => {
    if (Array.isArray(item.research?.entries)) return item
    const history = item.research
    if (!history?.summary && !history?.sources?.length) return {
      ...item, timeline: item.timeline ?? [], research: { updatedAt: null, entries: [] },
    }
    const stamp = Date.parse(history.at ?? history.updatedAt ?? item.updatedAt)
    if (!Number.isFinite(stamp)) throw new HttpError(422, '旧版研究缺少可验证时间')
    const at = new Date(stamp).toISOString()
    const sources = (history.sources ?? []).map(source => {
      const link = new URL(typeof source === 'string' ? source : source.url)
      return {
        title: source.title || link.hostname, url: link.href,
        site: source.site || link.hostname.replace(/^www\./, ''),
      }
    })
    return { ...item, timeline: item.timeline ?? [], research: {
      updatedAt: at,
      entries: [{
        id: legacyResearchId(history), at, sources,
        title: history.title || history.summary?.split(/\n/).find(line => line.trim())?.trim().slice(0, 42) || '研究记录',
        focus: history.focus ?? '', summary: history.summary ?? '',
        ...(history.origin ? { origin: history.origin } : {}),
      }],
    } }
  })
  const messages = []
  const owners = contacts.map(item => [item.id, item.sessionId])
  owners.push(['me', profile.sessionId])
  for (const [id, sessionId] of owners) {
    if (!/^[a-zA-Z0-9_-]{1,80}$/.test(id)) throw new HttpError(422, '无效的本地会话编号')
    const file = store.chatFile(id)
    const primary = await capture(file)
    const backup = await capture(file + '.bak')
    let chat
    try {
      chat = parse(primary, null, '会话')
    } catch (error) {
      if (!backup) throw error
    }
    chat ??= parse(backup, { entries: [] }, '会话备份')
    const restored = chat?.entries?.some(entry => entry.role === 'system' &&
      entry.text === '已从 DSH 会话恢复这段对话的历史记录。')
    if (!Array.isArray(chat?.entries) || restored ||
        (sessionId && !chat.complete && (!chat.entries.length || chat.entries.length >= LIMITS.chatEntries))) {
      throw new HttpError(422, `无法确认会话历史完整：${id}`)
    }
    if (chat.entries.some(entry => !Number.isSafeInteger(entry.seq) || entry.seq < 1)) {
      throw new HttpError(422, `无效的本地消息序号：${id}`)
    }
    for (const entry of chat.entries) {
      const owner = id === 'me' ? 'profile' : id
      messages.push({ ...entry, id: String(entry.seq), conversation: entry.remoteKind === 'research' ? `research:${owner}` : owner })
    }
  }
  if (store.queue !== writeQueue) throw new HttpError(409, '本地资料已变化，请重新预览')
  return {
    workspace, boundAccount, revision: digest(files), files,
    data: { contacts, categories, profile },
    messages,
  }
}

const contactFieldErrors = {
  tags: '联系人标签的数量、长度或格式超出 DSH 支持范围，未写入本地资料',
  nextStep: '联系人下次跟进的内容或时间无法完整保存，未写入本地资料',
  lastContactAt: '联系人的最近联系时间格式或精度不受支持，未写入本地资料',
  timeline: '互动记录的数量、正文格式或时间无法完整保存，未写入本地资料',
  research: '研究记录的数量、正文、来源或时间无法完整保存，未写入本地资料',
}

function validateMaterialized(expected, staged) {
  const fields = ['tags', 'nextStep', 'lastContactAt', 'timeline', 'research', 'name', 'nameEn', 'type', 'role', 'company',
    'city', 'accent', 'contact', 'notes', 'origin', 'syncId']
  const pick = (item, keys) => Object.fromEntries(keys.map(key => [key, item[key]]))
  const contacts = new Map(staged.list().map(item => [item.id, item]))
  if (expected.data.contacts.length > LIMITS.contacts) {
    throw new HttpError(422, '联系人数量超出 DSH 容量，未写入本地资料')
  }
  if (contacts.size !== expected.data.contacts.length || expected.data.contacts.some(item => !contacts.has(item.id))) {
    throw new HttpError(422, '联系人姓名或编号无法完整保存，未写入本地资料')
  }
  for (const item of expected.data.contacts) {
    const actual = contacts.get(item.id)
    const field = fields.find(key => !isDeepStrictEqual(item[key], actual[key]))
    if (field) throw new HttpError(422, contactFieldErrors[field] ?? '联系人名片字段的格式或长度不受支持，未写入本地资料')
  }
  if (!isDeepStrictEqual(staged.publicTypes(), expected.data.categories)) {
    throw new HttpError(422, '分类超出当前 DSH 支持的格式或容量')
  }
  const profileKeys = ['identity', 'needs', 'offers', 'goals', 'preferences', 'sources', 'origin', 'syncId']
  if (!isDeepStrictEqual(pick(staged.publicMe(), profileKeys), pick(expected.data.profile, profileKeys))) {
    throw new HttpError(422, '个人档案超出当前 DSH 支持的格式或容量')
  }
}

export async function applyLocalTransfer(store, expected, data, operation, user, isAuthorized) {
  const recoveryDir = join(store.dir, 'transfer', 'recovery', operation)
  const staging = join(recoveryDir, 'staging')
  const staged = new Store(staging)
  const files = {
    'contacts.json': JSON.stringify({ schema: 1, revision: store.revision + 1, contacts: data.data.contacts }),
    'types.json': JSON.stringify({ types: data.data.categories }),
    'me.json': JSON.stringify(data.data.profile),
    'transfer-owner.json': JSON.stringify(user),
  }
  const chats = new Map()
  for (const message of data.messages) {
    const research = message.conversation.startsWith('research:')
    const parent = research ? message.conversation.slice(9) : message.conversation
    const id = parent === 'profile' ? 'me' : parent
    if (!chats.has(id)) chats.set(id, [])
    const entries = chats.get(id)
    entries.push({
      seq: typeof message.seq === 'number' ? message.seq : ((entries.at(-1)?.seq ?? 0) + 1), syncId: message.syncId, role: message.role, text: message.text,
      at: message.at, ...(message.origin ? { origin: message.origin } : {}),
      ...(message.name ? { name: message.name } : {}), ...(research ? { remoteKind: 'research' } : {}),
    })
  }
  for (const [id, entries] of chats) {
    const name = relative(store.dir, store.chatFile(id))
    files[name] = JSON.stringify({ complete: true, seq: entries.at(-1)?.seq ?? 0, entries })
    files[name + '.bak'] = files[name]
  }
  await restoreFiles(staged, files)
  await staged.load()
  validateMaterialized(data, staged)
  for (const [id, entries] of chats) {
    if (!isDeepStrictEqual((await staged.chat(id)).entries, entries)) {
      throw new HttpError(422, '会话消息超出当前 DSH 支持的格式或容量')
    }
  }
  if (!isAuthorized()) throw new HttpError(401, '请登录原账号以继续同步')
  store.assertWritable()
  store.transferApplying = true
  let applied = false
  try {
    const current = await readLocalTransfer(store, expected.workspace)
    if (current.boundAccount && current.boundAccount !== user) throw new HttpError(409, '本地同步资料已关联另一个账号')
    if (current.revision !== expected.revision) throw new HttpError(409, '本地资料已变化，请重新预览')
    const before = Object.fromEntries(Object.keys(files).map(key => [key, current.files[key] ?? null]))
    const journal = JSON.stringify({ operation, before, checksum: digest(before) })
    await writeTransferFile(join(recoveryDir, 'before.json'), journal)
    await writeTransferFile(journalPath(store), journal)
    try {
      await restoreFiles(store, files)
      store.chatCache.clear()
      await store.load()
      await writeTransferFile(join(recoveryDir, 'committed'), operation)
      await fs.rm(journalPath(store), { force: true })
      applied = true
    } catch (error) {
      try {
        await recoverLocalTransfer(store)
        store.chatCache.clear()
        await store.load()
      } catch {
        store.transferRecoveryRequired = true
        throw new Error('恢复待处理，请重启 DSH 以重试恢复')
      }
      if (!await hasLocalReceipt(store, operation)) {
        throw new HttpError(422, '本地写入失败，已恢复同步前的资料')
      }
      throw error
    }
  } finally {
    store.transferApplying = Boolean(store.transferRecoveryRequired)
    if (applied) await fs.rm(staging, { recursive: true, force: true }).catch(() => {})
  }
}
