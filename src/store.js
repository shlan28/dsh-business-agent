// 人脉档案的本地存储：contacts.json + 每人一份 chats/<id>.json + 自己的 me.json。
// 只写 $DSH_HOME/business-cards/，原子写 + 最近 3 份备份。
import { promises as fs } from 'node:fs'
import { dirname, join } from 'node:path'
import { createHash, randomUUID } from 'node:crypto'

/** 默认分类：用户可以改名、增删，但 other 永远保留做兜底。 */
export const DEFAULT_TYPES = [
  { id: 'investor', label: '投资人' },
  { id: 'partner', label: '合作伙伴' },
  { id: 'client', label: '客户' },
  { id: 'advisor', label: '顾问' },
  { id: 'other', label: '其他' },
]
export const FALLBACK_TYPE = 'other'
export const MAX_TYPES = 24
export const ACCENTS = ['orchid', 'peach', 'butter', 'rose', 'sage', 'sky', 'blue']
export const NOTE_KINDS = ['wechat', 'meeting', 'call', 'email', 'note']
export const CHAT_ROLES = ['user', 'assistant', 'tool', 'system', 'error']
export const NEED_KINDS = ['funding', 'clients', 'partners', 'hiring', 'info', 'other']

export const LIMITS = {
  contacts: 500,
  tags: 35,
  tag: 500,
  notes: 20_000,
  note: 4_000,
  timeline: 200,
  research: 8_000,
  researchEntries: 40,
  researchTitle: 120,
  sources: 30,
  chatEntries: 2000,
  chatText: 8_000,
}

export const ME_LIMITS = {
  name: 60,
  oneLiner: 200,
  field: 160,
  item: 240,
  items: 12,
  redLines: 8,
  sourceNote: 300,
  sources: 50,
}

export class HttpError extends Error {
  constructor(status, message) {
    super(message)
    this.status = status
  }
}


const ACCENT_SET = new Set(ACCENTS)
const NOTE_SET = new Set(NOTE_KINDS)
const CHAT_ROLE_SET = new Set(CHAT_ROLES)
const NEED_SET = new Set(NEED_KINDS)

const text = (value, max = 500) => (typeof value === 'string' ? value.trim().slice(0, max) : '')
const iso = value => {
  if (!value) return null
  const stamp = Date.parse(value)
  return Number.isFinite(stamp) ? new Date(stamp).toISOString() : null
}
const nowIso = () => new Date().toISOString()
const clone = value => (value === undefined ? undefined : JSON.parse(JSON.stringify(value)))
const originOf = value => value === 'app' || value === 'dsh' ? { origin: value } : {}
const metadataOf = item => ({
  ...originOf(item?.origin),
  ...(typeof item?.syncId === 'string' ? { syncId: item.syncId } : {}),
})
const pickAccent = id => ACCENTS[[...id].reduce((sum, ch) => sum + ch.charCodeAt(0), 0) % ACCENTS.length]

const typeId = value => text(value, 40).toLowerCase().replace(/[^a-z0-9_-]/g, '-').replace(/-+/g, '-').replace(/^-|-$/g, '')

/** 分类规整：id 只留小写 slug，label 必填；other 永远存在且排在最后。 */
export function normalizeTypes(value) {
  const list = []
  const seen = new Set()
  for (const entry of Array.isArray(value) ? value : []) {
    const label = text(entry?.label, 16)
    if (!label) continue
    // 中文标签无法做 slug 时，自动给一个稳定 id，别让用户的分类凭空消失。
    const id = typeId(entry?.id) || `t_${randomUUID().slice(0, 8)}`
    if (seen.has(id)) continue
    seen.add(id)
    list.push({ id, label, ...metadataOf(entry) })
    if (list.length >= MAX_TYPES) break
  }
  const other = list.find(item => item.id === FALLBACK_TYPE)
  const rest = list.filter(item => item.id !== FALLBACK_TYPE).slice(0, MAX_TYPES - 1)
  return [...rest, { id: FALLBACK_TYPE, label: other?.label || '其他', ...metadataOf(other) }]
}

function normalizeTags(value) {
  const raw = Array.isArray(value) ? value : typeof value === 'string' ? value.split(/[,，、]/) : []
  const out = []
  for (const entry of raw) {
    const tag = text(entry, LIMITS.tag)
    if (tag && !out.includes(tag)) out.push(tag)
    if (out.length >= LIMITS.tags) break
  }
  return out
}

function normalizeSource(value) {
  const url = text(typeof value === 'string' ? value : value?.url, 2048)
  if (!url) return null
  try {
    const parsed = new URL(url)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null
    return {
      title: text(value?.title, 200) || parsed.hostname,
      url: parsed.toString(),
      site: text(value?.site, 120) || parsed.hostname.replace(/^www\./, ''),
    }
  } catch {
    return null
  }
}

function titleFromSummary(summary) {
  const line = String(summary || '')
    .split(/\n/)
    .map(part => part.trim().replace(/^[#>\-*\s]+/, ''))
    .find(Boolean) || ''
  return line.length > 42 ? `${line.slice(0, 42)}…` : line
}

/** 一条研究记录：一次检索 = 一份带日期与来源的文档。 */
function normalizeResearchEntry(value) {
  const summary = text(value?.summary, LIMITS.research)
  const sources = Array.isArray(value?.sources)
    ? value.sources.map(normalizeSource).filter(Boolean).slice(0, LIMITS.sources)
    : []
  if (!summary && !sources.length) return null
  return {
    id: text(value?.id, 80) || `r_${randomUUID()}`,
    ...metadataOf(value),
    at: iso(value?.at) || iso(value?.updatedAt) || nowIso(),
    title: text(value?.title, LIMITS.researchTitle) || titleFromSummary(summary) || '研究记录',
    summary,
    focus: text(value?.focus, 200),
    sources,
  }
}

export function legacyResearchId(value) {
  const text = JSON.stringify([value?.summary, value?.sources, value?.updatedAt, value?.at])
  return value?.id || 'legacy_' + createHash('sha256').update(text).digest('hex').slice(0, 32)
}

/** 研究是一组文档（最新在前）；旧的单份 { summary, sources } 折算成 1 条。 */
function normalizeResearch(value) {
  const entries = []
  const seen = new Set()
  const add = raw => {
    const entry = normalizeResearchEntry(raw)
    if (!entry || seen.has(entry.id)) return
    seen.add(entry.id)
    entries.push(entry)
  }
  if (Array.isArray(value?.entries)) value.entries.forEach(add)
  else if (value) add({ ...value, id: legacyResearchId(value) })
  entries.sort((a, b) => Date.parse(b.at) - Date.parse(a.at))
  const kept = entries.slice(0, LIMITS.researchEntries)
  return {
    updatedAt: kept[0]?.at || iso(value?.updatedAt) || null,
    entries: kept,
  }
}

function normalizeTimeline(value) {
  if (!Array.isArray(value)) return []
  const out = []
  for (const entry of value) {
    const body = text(entry?.text, LIMITS.note)
    if (!body) continue
    out.push({
      id: text(entry?.id, 80) || `t_${randomUUID()}`,
      ...metadataOf(entry),
      at: iso(entry?.at) || nowIso(),
      kind: NOTE_SET.has(entry?.kind) ? entry.kind : 'note',
      text: body,
    })
  }
  out.sort((a, b) => Date.parse(b.at) - Date.parse(a.at))
  return out.slice(0, LIMITS.timeline)
}

/** 「我」的档案：只收能改变建议的字段，缺失一律留空。 */
function normalizeMeItem(value, prefix, kind = null) {
  const textValue = text(typeof value === 'string' ? value : value?.text, ME_LIMITS.item)
  if (!textValue) return null
  const item = {
    id: text(value?.id, 80) || `${prefix}_${randomUUID()}`,
    text: textValue,
  }
  if (kind) item.kind = NEED_SET.has(value?.kind) ? value.kind : 'other'
  const dueAt = iso(value?.dueAt)
  if (dueAt) item.dueAt = dueAt
  return item
}

function normalizeMeList(value, prefix, kind = false) {
  if (!Array.isArray(value)) return []
  const out = []
  for (const entry of value) {
    const item = normalizeMeItem(entry, prefix, kind)
    if (item) out.push(item)
    if (out.length >= ME_LIMITS.items) break
  }
  return out
}

function normalizeRedLines(value) {
  const raw = Array.isArray(value) ? value : typeof value === 'string' ? value.split(/\n/) : []
  const out = []
  for (const entry of raw) {
    const line = text(entry, 80)
    if (line && !out.includes(line)) out.push(line)
    if (out.length >= ME_LIMITS.redLines) break
  }
  return out
}

const emptyMe = () => ({
  updatedAt: null,
  sessionId: null,
  identity: { name: '', nameEn: '', title: '', company: '', oneLiner: '', city: '', stage: '' },
  needs: [],
  offers: [],
  goals: [],
  preferences: { tone: '', channel: '', cadence: '', redLines: [] },
  sources: [],
})

/** 规范化「我」的档案；任何坏字段都退化成空，不抛错。 */
export function normalizeMe(raw) {
  const source = raw && typeof raw === 'object' ? raw : {}
  const identity = source.identity && typeof source.identity === 'object' ? source.identity : {}
  const preferences = source.preferences && typeof source.preferences === 'object' ? source.preferences : {}
  const sources = []
  if (Array.isArray(source.sources)) {
    for (const entry of source.sources) {
      const note = text(entry?.note, ME_LIMITS.sourceNote)
      if (!note) continue
      sources.push({
        kind: text(entry?.kind, 20) || 'form',
        at: iso(entry?.at) || nowIso(),
        field: text(entry?.field, 60),
        note,
      })
      if (sources.length >= ME_LIMITS.sources) break
    }
  }
  return {
    ...metadataOf(source),
    updatedAt: iso(source.updatedAt),
    sessionId: text(source.sessionId, 200) || null,
    identity: {
      name: text(identity.name, ME_LIMITS.name),
      nameEn: text(identity.nameEn, ME_LIMITS.name),
      title: text(identity.title, ME_LIMITS.field),
      company: text(identity.company, ME_LIMITS.field),
      oneLiner: text(identity.oneLiner, ME_LIMITS.oneLiner),
      city: text(identity.city, ME_LIMITS.field),
      stage: text(identity.stage, ME_LIMITS.field),
    },
    needs: normalizeMeList(source.needs, 'n', true),
    offers: normalizeMeList(source.offers, 'o'),
    goals: normalizeMeList(source.goals, 'g'),
    preferences: {
      tone: text(preferences.tone, ME_LIMITS.field),
      channel: text(preferences.channel, ME_LIMITS.field),
      cadence: text(preferences.cadence, ME_LIMITS.field),
      redLines: normalizeRedLines(preferences.redLines),
    },
    sources,
  }
}

/** 有没有可用的「我」：至少填了姓名或一句话。 */
export function hasMe(me) {
  if (!me) return false
  return Boolean(
    me.identity?.name ||
      me.identity?.oneLiner ||
      me.needs?.length ||
      me.goals?.length ||
      me.offers?.length,
  )
}

/** 把外部输入规整成可落盘的档案；缺姓名的新联系人会抛 400。 */
export function normalizeContact(raw, previous = null) {
  const source = raw && typeof raw === 'object' ? raw : {}
  const has = key => Object.prototype.hasOwnProperty.call(source, key) && source[key] !== undefined
  const name = text(has('name') ? source.name : previous?.name, 120)
  if (!name) throw new HttpError(400, '姓名不能为空')

  const base = previous || {
    id: `c_${randomUUID()}`,
    no: 0,
    timeline: [],
    research: { updatedAt: null, entries: [] },
    sessionId: null,
    createdAt: nowIso(),
  }

  const next = {
    id: base.id,
    no: Number.isFinite(base.no) && base.no > 0 ? base.no : 0,
    name,
    nameEn: text(has('nameEn') ? source.nameEn : previous?.nameEn, 120),
    type: text(has('type') ? source.type : previous?.type, 40) || FALLBACK_TYPE,
    role: text(has('role') ? source.role : previous?.role, 120),
    company: text(has('company') ? source.company : previous?.company, 160),
    city: text(has('city') ? source.city : previous?.city, 120),
    accent: ACCENT_SET.has(source.accent) ? source.accent : previous?.accent || pickAccent(base.id),
    tags: has('tags') ? normalizeTags(source.tags) : normalizeTags(previous?.tags),
    contact: {
      email: text(
        has('contact') && source.contact?.email !== undefined ? source.contact.email : previous?.contact?.email,
        200,
      ),
      wechat: text(
        has('contact') && source.contact?.wechat !== undefined ? source.contact.wechat : previous?.contact?.wechat,
        120,
      ),
      phone: text(
        has('contact') && source.contact?.phone !== undefined ? source.contact.phone : previous?.contact?.phone,
        80,
      ),
    },
    nextStep: has('nextStep')
      ? source.nextStep && text(source.nextStep.text, 400)
        ? { at: iso(source.nextStep.at), text: text(source.nextStep.text, 400) }
        : null
      : previous?.nextStep || null,
    notes: text(has('notes') ? source.notes : previous?.notes, LIMITS.notes),
    lastContactAt: iso(has('lastContactAt') ? source.lastContactAt : previous?.lastContactAt),
    timeline: previous?.timeline ? clone(previous.timeline) : [],
    research: previous?.research ? clone(previous.research) : { updatedAt: null, entries: [] },
    sessionId: previous?.sessionId || null,
    createdAt: previous?.createdAt || base.createdAt,
    updatedAt: nowIso(),
  }
  return next
}

/** 交给浏览器的安全副本。 */
export function publicContact(contact) {
  return clone(contact)
}

function emptyChat() {
  return { seq: 0, entries: [] }
}

function normalizeChat(raw) {
  if (!raw || !Array.isArray(raw.entries)) return emptyChat()
  let seq = 0
  const entries = []
  const complete = raw.complete === true
  for (const entry of raw.entries) {
    const body = complete && typeof entry?.text === 'string' ? entry.text : text(entry?.text, LIMITS.chatText)
    const role = CHAT_ROLE_SET.has(entry?.role) ? entry.role : 'system'
    if (!body) continue
    const value = {
      ...metadataOf(entry),
      seq: Number.isFinite(entry?.seq) ? entry.seq : seq + 1,
      role,
      text: body,
      at: iso(entry?.at) || nowIso(),
    }
    if (entry?.name) value.name = text(entry.name, 120)
    if (entry?.remoteKind === 'research') value.remoteKind = 'research'
    seq = Math.max(seq, value.seq)
    entries.push(value)
  }
  entries.sort((a, b) => a.seq - b.seq)
  return complete ? { seq, entries, complete } : { seq, entries: entries.slice(-LIMITS.chatEntries) }
}

export class Store {
  constructor(dir) {
    this.dir = dir
    this.file = join(dir, 'contacts.json')
    this.meFile = join(dir, 'me.json')
    this.typesFile = join(dir, 'types.json')
    this.chatDir = join(dir, 'chats')
    this.backupDir = join(dir, 'backups')
    this.contacts = []
    this.types = normalizeTypes(DEFAULT_TYPES)
    this.me = emptyMe()
    this.revision = 0
    this.chatCache = new Map()
    this.queue = Promise.resolve()
    this.transferApplying = false
  }

  assertWritable() {
    if (this.transferApplying) throw new HttpError(409, '正在应用同步，请稍后重试')
  }

  enqueue(task) {
    const run = this.queue.then(task, task)
    this.queue = run.catch(() => {})
    return run
  }

  async load() {
    await fs.mkdir(this.chatDir, { recursive: true })
    await fs.mkdir(this.backupDir, { recursive: true })
    await this.loadTypes()
    try {
      const raw = JSON.parse(await fs.readFile(this.file, 'utf8'))
      const list = Array.isArray(raw?.contacts) ? raw.contacts : []
      const contacts = []
      for (const entry of list) {
        try {
          const normalized = normalizeContact(entry, null)
          Object.assign(normalized, metadataOf(entry))
          normalized.id = text(entry?.id, 80) || normalized.id
          normalized.no = Number.isFinite(entry?.no) && entry.no > 0 ? entry.no : contacts.length + 1
          normalized.createdAt = iso(entry?.createdAt) || normalized.createdAt
          normalized.sessionId = text(entry?.sessionId, 200) || null
          normalized.timeline = normalizeTimeline(entry?.timeline)
          normalized.research = normalizeResearch(entry?.research)
          normalized.lastContactAt = iso(entry?.lastContactAt)
          if (!this.types.some(item => item.id === normalized.type)) normalized.type = FALLBACK_TYPE
          contacts.push(normalized)
        } catch {
          // 单条坏数据跳过，别让整个面板打不开。
        }
      }
      this.contacts = contacts
      this.revision = Number.isFinite(raw?.revision) ? raw.revision : 0
    } catch (error) {
      if (error?.code !== 'ENOENT') {
        // 文件损坏：先备份原文，随后以空列表继续；不覆盖用户原文件。
        try {
          await fs.copyFile(this.file, join(this.backupDir, `broken-${Date.now()}.json`))
        } catch {
          // 备份失败也不阻断启动。
        }
      }
      this.contacts = []
    }
    await this.loadMe()
    return this
  }

  /** 读分类；没有文件就用默认分类，坏文件先备份再降级。 */
  async loadTypes() {
    try {
      const raw = JSON.parse(await fs.readFile(this.typesFile, 'utf8'))
      const list = Array.isArray(raw?.types) ? raw.types : raw
      this.types = normalizeTypes(Array.isArray(list) && list.length ? list : DEFAULT_TYPES)
    } catch (error) {
      if (error?.code !== 'ENOENT') {
        try {
          await fs.copyFile(this.typesFile, join(this.backupDir, `broken-types-${Date.now()}.json`))
        } catch {
          // 备份失败也不挡启动。
        }
      }
      this.types = normalizeTypes(DEFAULT_TYPES)
    }
    return this.types
  }

  async writeTypes() {
    const tmp = `${this.typesFile}.${process.pid}.${Date.now()}.tmp`
    await fs.mkdir(dirname(this.typesFile), { recursive: true })
    await fs.writeFile(tmp, JSON.stringify({ types: this.types }, null, 2))
    try {
      await fs.copyFile(this.typesFile, join(this.backupDir, `types-${Date.now()}.json`))
      const backups = (await fs.readdir(this.backupDir)).filter(name => name.startsWith('types-')).sort()
      for (const stale of backups.slice(0, Math.max(0, backups.length - 3))) {
        await fs.rm(join(this.backupDir, stale), { force: true })
      }
    } catch {
      // 第一次写入没有旧文件可备份。
    }
    await fs.rename(tmp, this.typesFile)
  }

  publicTypes() {
    return clone(this.types)
  }

  typeLabel(id) {
    return this.types.find(item => item.id === id)?.label || id || FALLBACK_TYPE
  }

  /** 保存分类：删掉的分类下的人自动并入「其他」，并返回迁移人数。 */
  async saveTypes(value) {
    this.assertWritable()
    const next = normalizeTypes(Array.isArray(value) ? value.map(item => {
      const previous = this.types.find(category => category.id === typeId(item?.id))
      return { id: item?.id, label: item?.label, ...metadataOf(previous || { origin: 'dsh' }) }
    }) : value)
    this.types = next
    let moved = 0
    for (const contact of this.contacts) {
      if (!next.some(item => item.id === contact.type)) {
        contact.type = FALLBACK_TYPE
        contact.updatedAt = nowIso()
        moved += 1
      }
    }
    this.revision += 1
    await this.enqueue(async () => {
      await this.writeTypes()
      if (moved) await this.writeContacts()
    })
    return { types: this.publicTypes(), moved }
  }

  /** 读「我」的档案；没有文件就是空档案，坏文件先备份再降级。 */
  async loadMe() {
    try {
      this.me = normalizeMe(JSON.parse(await fs.readFile(this.meFile, 'utf8')))
    } catch (error) {
      if (error?.code !== 'ENOENT') {
        try {
          await fs.copyFile(this.meFile, join(this.backupDir, `broken-me-${Date.now()}.json`))
        } catch {
          // 备份失败也继续，别挡住面板。
        }
      }
      this.me = emptyMe()
    }
    return this.me
  }

  async writeMe() {
    const tmp = `${this.meFile}.${process.pid}.${Date.now()}.tmp`
    await fs.mkdir(dirname(this.meFile), { recursive: true })
    await fs.writeFile(tmp, JSON.stringify(this.me, null, 2))
    try {
      await fs.copyFile(this.meFile, join(this.backupDir, `me-${Date.now()}.json`))
      const backups = (await fs.readdir(this.backupDir)).filter(name => name.startsWith('me-')).sort()
      for (const stale of backups.slice(0, Math.max(0, backups.length - 3))) {
        await fs.rm(join(this.backupDir, stale), { force: true })
      }
    } catch {
      // 第一次写入没有旧文件可备份。
    }
    await fs.rename(tmp, this.meFile)
  }

  publicMe() {
    return clone(this.me)
  }

  /** 部分更新：identity / preferences 合并，needs / offers / goals 整体替换。 */
  async saveMe(input = {}) {
    this.assertWritable()
    const source = input && typeof input === 'object' ? input : {}
    const current = this.me || emptyMe()
    const merge = (base, patch) => ({ ...base, ...(patch && typeof patch === 'object' ? patch : {}) })
    const given = key => Object.prototype.hasOwnProperty.call(source, key) && source[key] !== undefined
    const next = normalizeMe({
      ...current,
      origin: current.origin ?? (current.updatedAt ? undefined : 'dsh'),
      identity: merge(current.identity, source.identity),
      preferences: merge(current.preferences, source.preferences),
      needs: given('needs') ? source.needs : current.needs,
      offers: given('offers') ? source.offers : current.offers,
      goals: given('goals') ? source.goals : current.goals,
      sources: current.sources,
    })
    const note = text(source.source?.note, ME_LIMITS.sourceNote)
    if (note) {
      next.sources.unshift({
        kind: text(source.source?.kind, 20) || 'form',
        at: nowIso(),
        field: text(source.source?.field, 60),
        note,
      })
      next.sources = next.sources.slice(0, ME_LIMITS.sources)
    }
    next.updatedAt = nowIso()
    this.me = next
    this.revision += 1
    await this.enqueue(() => this.writeMe())
    return this.publicMe()
  }

  /** 绑定「我的名片」专用的 DSH 会话（补全问题用，互不复用）。 */
  async bindMeSession(sessionId) {
    this.assertWritable()
    this.me.sessionId = text(sessionId, 200) || null
    await this.enqueue(() => this.writeMe())
    return this.me.sessionId
  }

  /** 清空「我」的档案（设置页的「清空」）。 */
  async resetMe() {
    this.assertWritable()
    const next = emptyMe()
    next.updatedAt = nowIso()
    this.me = next
    this.revision += 1
    await this.enqueue(() => this.writeMe())
    return this.publicMe()
  }

  list() {
    return this.contacts
      .map(publicContact)
      .sort((a, b) => Date.parse(b.lastContactAt || b.updatedAt) - Date.parse(a.lastContactAt || a.updatedAt))
  }

  snapshot() {
    return { revision: this.revision, contacts: this.list() }
  }

  find(idOrName) {
    const value = typeof idOrName === 'string' ? idOrName.trim() : ''
    if (!value) return null
    return (
      this.contacts.find(contact => contact.id === value) ||
      this.contacts.find(contact => contact.name === value) ||
      this.contacts.find(contact => contact.nameEn && contact.nameEn.toLowerCase() === value.toLowerCase()) ||
      null
    )
  }

  bySession(sessionId) {
    if (!sessionId) return null
    return this.contacts.find(contact => contact.sessionId === sessionId) || null
  }

  async writeContacts() {
    const payload = { schema: 1, revision: this.revision, contacts: this.contacts }
    const tmp = `${this.file}.${process.pid}.${Date.now()}.tmp`
    await fs.mkdir(dirname(this.file), { recursive: true })
    await fs.writeFile(tmp, JSON.stringify(payload, null, 2))
    try {
      await fs.copyFile(this.file, join(this.backupDir, `contacts-${Date.now()}.json`))
      const backups = (await fs.readdir(this.backupDir)).filter(name => name.startsWith('contacts-')).sort()
      for (const stale of backups.slice(0, Math.max(0, backups.length - 3))) {
        await fs.rm(join(this.backupDir, stale), { force: true })
      }
    } catch {
      // 第一次写入没有旧文件可备份。
    }
    await fs.rename(tmp, this.file)
  }

  async persist() {
    this.revision += 1
    await this.enqueue(() => this.writeContacts())
  }

  async upsert(raw, createNote) {
    this.assertWritable()
    const id = text(raw?.id, 80)
    const previous = id ? this.find(id) : null
    if (id && !previous) throw new HttpError(404, '找不到这张名片')
    if (!previous && this.contacts.length >= LIMITS.contacts) {
      throw new HttpError(409, `联系人已达上限 ${LIMITS.contacts}`)
    }
    const contact = normalizeContact(raw, previous)
    Object.assign(contact, metadataOf(previous || { origin: 'dsh' }))
    if (!this.types.some(item => item.id === contact.type)) {
      throw new HttpError(400, `没有这个分类：${contact.type}（可用：${this.types.map(item => item.id).join(' / ')}）`)
    }
    if (!contact.no) contact.no = this.contacts.reduce((max, entry) => Math.max(max, entry.no || 0), 0) + 1
    const intake = !previous ? text(createNote, LIMITS.note) : ''
    if (intake) {
      const at = nowIso()
      contact.timeline = [{ id: `t_${randomUUID()}`, origin: 'dsh', at, kind: 'note', text: intake }]
      contact.lastContactAt = at
    }
    if (previous) {
      const index = this.contacts.indexOf(previous)
      this.contacts[index] = contact
    } else {
      this.contacts.push(contact)
    }
    await this.persist()
    return publicContact(contact)
  }

  async remove(id) {
    this.assertWritable()
    const contact = this.find(id)
    if (!contact) throw new HttpError(404, '找不到这张名片')
    this.contacts = this.contacts.filter(entry => entry !== contact)
    await this.persist()
    this.chatCache.delete(contact.id)
    await fs.rm(this.chatFile(contact.id), { force: true }).catch(() => {})
    return publicContact(contact)
  }

  async addNote(id, input) {
    this.assertWritable()
    const contact = this.find(id)
    if (!contact) throw new HttpError(404, '找不到这张名片')
    const body = text(input?.text, LIMITS.note)
    if (!body) throw new HttpError(400, '记点什么再保存')
    const at = iso(input?.at) || nowIso()
    const entry = {
      id: `t_${randomUUID()}`,
      origin: 'dsh',
      at,
      kind: NOTE_SET.has(input?.kind) ? input.kind : 'note',
      text: body,
    }
    contact.timeline = normalizeTimeline([entry, ...contact.timeline]).slice(0, LIMITS.timeline)
    contact.lastContactAt = iso(at)
    contact.updatedAt = nowIso()
    await this.persist()
    return publicContact(contact)
  }

  async setNextStep(id, input) {
    this.assertWritable()
    const contact = this.find(id)
    if (!contact) throw new HttpError(404, '找不到这张名片')
    const body = text(input?.text, 400)
    contact.nextStep = body ? { at: iso(input?.at), text: body } : null
    contact.updatedAt = nowIso()
    await this.persist()
    return publicContact(contact)
  }

  /** 追加一条研究记录：一次检索一份文档，带上日期与来源。 */
  async appendResearch(id, input) {
    this.assertWritable()
    const contact = this.find(id)
    if (!contact) throw new HttpError(404, '找不到这张名片')
    const entry = normalizeResearchEntry({ ...(input || {}), origin: 'dsh', at: input?.at || nowIso() })
    if (!entry || !entry.summary) throw new HttpError(400, '研究内容为空')
    if (!entry.sources.length) throw new HttpError(400, '研究必须附上来源：请联网检索后重试')
    const previous = Array.isArray(contact.research?.entries) ? contact.research.entries : []
    contact.research = normalizeResearch({ entries: [entry, ...previous] })
    contact.updatedAt = nowIso()
    await this.persist()
    return publicContact(contact)
  }

  async bindSession(id, sessionId) {
    this.assertWritable()
    const contact = this.find(id)
    if (!contact) throw new HttpError(404, '找不到这张名片')
    contact.sessionId = text(sessionId, 200) || null
    await this.persist()
    return publicContact(contact)
  }

  chatFile(id) {
    const safe = text(id, 80).replace(/[^a-zA-Z0-9_-]/g, '')
    return join(this.chatDir, `${safe}.json`)
  }

  async chat(id) {
    if (this.chatCache.has(id)) return this.chatCache.get(id)
    let value = emptyChat()
    try {
      value = normalizeChat(JSON.parse(await fs.readFile(this.chatFile(id), 'utf8')))
    } catch {
      // 主文件坏了/丢了：先试同目录的 .bak，再退回空。
      try {
        value = normalizeChat(JSON.parse(await fs.readFile(`${this.chatFile(id)}.bak`, 'utf8')))
      } catch {
        value = emptyChat()
      }
    }
    this.chatCache.set(id, value)
    return value
  }

  async appendChat(id, entry) {
    this.assertWritable()
    const chat = await this.chat(id)
    this.assertWritable()
    const body = text(entry?.text, LIMITS.chatText)
    if (!body) return null
    chat.seq += 1
    const value = {
      seq: chat.seq,
      ...originOf(entry?.origin ?? (entry?.recovered ? undefined : 'dsh')),
      role: CHAT_ROLE_SET.has(entry?.role) ? entry.role : 'system',
      text: body,
      at: iso(entry?.at) || nowIso(),
    }
    if (entry?.name) value.name = text(entry.name, 120)
    chat.entries.push(value)
    if (!chat.complete && chat.entries.length > LIMITS.chatEntries) chat.entries.splice(0, chat.entries.length - LIMITS.chatEntries)
    this.chatCache.set(id, chat)
    await this.enqueue(async () => {
      const file = this.chatFile(id)
      const tmp = `${file}.${process.pid}.${Date.now()}.tmp`
      await fs.writeFile(tmp, JSON.stringify(chat))
      await fs.rename(tmp, file)
      try {
        // 写成功后留一份同内容备份：主文件以后坏了还能回读。
        await fs.copyFile(file, `${file}.bak`)
      } catch {
        // 备份失败不影响本次写入。
      }
    })
    return value
  }

  async chatDelta(id, after = 0) {
    const chat = await this.chat(id)
    const cursor = Number.isFinite(after) ? Math.max(0, after) : 0
    return {
      entries: clone(chat.entries.filter(entry => entry.seq > cursor)),
      lastSeq: chat.seq,
    }
  }

  async resetChat(id) {
    this.assertWritable()
    const chat = await this.chat(id)
    this.assertWritable()
    chat.entries = []
    chat.seq = 0
    await this.enqueue(async () => {
      await fs.rm(this.chatFile(id), { force: true })
      await fs.rm(`${this.chatFile(id)}.bak`, { force: true })
    })
    return chat
  }
}
