// 将两端的原生标识映射为统一编号，并用目标端的原生标识还原关联。
import { legacySyncId } from './transfer-merge.js'
import { HttpError, hasMe } from './store.js'

const defaultLabels = new Map([
  ['investor', '投资人'], ['partner', '合作伙伴'], ['client', '客户'], ['advisor', '顾问'], ['other', '其他'],
])
const contactsFields = ['name', 'nameEn', 'role', 'company', 'city', 'accent', 'tags', 'contact', 'notes', 'nextStep', 'lastContactAt']
const profileFields = ['identity', 'needs', 'offers', 'goals', 'preferences', 'sources']
const pick = (value, keys) => Object.fromEntries(keys.map(key => [key, value[key]]))
const originOf = item => item.origin == null ? {} : { origin: item.origin }
const dateSort = (a, b) => Date.parse(b.at) - Date.parse(a.at)
const bad = message => new HttpError(422, message)

// 统一两端可无损表示的 ISO 时间，避免格式变化在下次同步时被当成编辑。
function transferInstant(value) {
  if (typeof value !== 'string') return value
  const match = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.(\d+))?(?:Z|[+-]\d{2}:\d{2})$/.exec(value)
  if (!match || /[1-9]/.test(match[2]?.slice(3) ?? '')) return value
  const stamp = Date.parse(value)
  const wallTime = new Date(match[1] + 'Z')
  if (!Number.isFinite(stamp) || !Number.isFinite(wallTime.getTime()) ||
      wallTime.toISOString().slice(0, 19) !== match[1]) return value
  return new Date(stamp).toISOString()
}

function nativeId(index, syncId) {
  return index.get(syncId)?.id ?? syncId
}

export function portable(snapshot, workspace) {
  snapshot.workspace = workspace
  const mappings = { contacts: new Map(), categories: new Map(), messages: new Map() }
  const byName = { contacts: new Map(), categories: new Map() }
  const parents = new Set()

  function sync(item, kind, ...scope) {
    const syncId = item.syncId ?? legacySyncId(workspace, kind, ...scope, item.id)
    if (parents.has(syncId)) throw bad('统一编号重复或归属冲突')
    parents.add(syncId)
    return { syncId, ...originOf(item) }
  }

  function mapRecord(group, item, meta) {
    mappings[group].set(meta.syncId, item)
    byName[group]?.set(item.id, meta.syncId)
  }

  const categories = snapshot.data.categories.map(item => {
    const knownDefault = !item.origin && defaultLabels.get(item.id) === item.label
    const entry = knownDefault || item.id === 'other' ? {
      ...item, syncId: item.syncId ?? legacySyncId('defaults', 'category', item.id),
    } : item
    const meta = sync(entry, 'category')
    mapRecord('categories', item, meta)
    return { ...meta, label: item.label }
  })

  const contacts = snapshot.data.contacts.map(item => {
    const meta = sync(item, 'contact')
    mapRecord('contacts', item, meta)
    const type = byName.categories.get(item.type)
    if (!type) throw bad('联系人分类无法对应')
    if (!/^[a-zA-Z0-9_:-]{1,100}$/.test(item.id) ||
        ['me', 'profile', 'assistant', '__proto__', 'constructor', 'prototype'].includes(item.id) ||
        item.id.startsWith('research:')) throw bad('联系人编号无法安全对应')
    if (!Array.isArray(item.timeline) || !Array.isArray(item.research?.entries)) {
      throw bad('旧版联系人档案格式需要迁移后再同步')
    }
    const timeline = item.timeline.map(entry => ({
      ...pick(entry, ['kind', 'text']), at: transferInstant(entry.at), ...sync(entry, 'interaction', item.id),
    }))
    const research = item.research.entries.map(entry => ({
      ...pick(entry, ['title', 'focus', 'summary', 'sources']), at: transferInstant(entry.at), ...sync(entry, 'research', item.id),
    }))
    return {
      ...pick(item, contactsFields), ...meta, type, timeline, research,
      lastContactAt: transferInstant(item.lastContactAt),
      nextStep: item.nextStep && { ...item.nextStep, at: transferInstant(item.nextStep.at) },
    }
  })

  const rawProfile = snapshot.data.profile
  const profile = rawProfile && (rawProfile.syncId || rawProfile.origin || snapshot.messages.some(item => item.conversation === 'profile')
    || hasMe(rawProfile) || Object.values(rawProfile.identity).some(Boolean)
    || Object.values(rawProfile.preferences).some(value => value?.length) || rawProfile.sources.length)
    ? { ...pick(rawProfile, profileFields), ...sync({ ...rawProfile, id: 'profile' }, 'profile') } : undefined

  const messages = []
  for (const item of snapshot.messages) {
    const research = item.conversation.startsWith('research:')
    const native = research ? item.conversation.slice(9) : item.conversation
    const parent = native === 'profile' ? profile?.syncId : byName.contacts.get(native)
    if (!parent) {
      if (snapshot.allowPrivateConversations) continue
      throw bad('本地存在归属不明的会话')
    }
    const meta = sync(item, 'message', item.conversation)
    mapRecord('messages', item, meta)
    messages.push({ ...pick(item, ['role', 'text', 'at']), ...meta, parent, kind: research ? 'research' : 'chat' })
  }
  return { records: { categories, contacts, profile, messages }, mappings, snapshot }
}

export function materialize(records, target) {
  const { mappings, snapshot } = target
  let no = Math.max(0, ...snapshot.data.contacts.map(item => item.no))
  const categories = records.categories.map(item => ({
    id: nativeId(mappings.categories, item.syncId),
    ...item,
  })).sort((a, b) => Number(a.id === 'other') - Number(b.id === 'other'))
  const contacts = records.contacts.map(({ timeline, research, ...item }) => {
    const old = mappings.contacts.get(item.syncId)
    const record = (value, values) => ({
      id: values?.find(existing => (existing.syncId ?? legacySyncId(
        snapshot.workspace, values === old?.timeline ? 'interaction' : 'research', old.id, existing.id,
      )) === value.syncId)?.id ?? value.syncId,
      ...value,
    })
    const entries = research.map(entry => record(entry, old?.research.entries)).sort(dateSort)
    return {
      ...old, ...item,
      id: old?.id ?? item.syncId,
      no: old?.no ?? ++no,
      type: nativeId(mappings.categories, item.type),
      timeline: timeline.map(entry => record(entry, old?.timeline)).sort(dateSort),
      research: { updatedAt: entries[0]?.at ?? transferInstant(old?.research.updatedAt) ?? null, entries },
    }
  })
  const profile = records.profile ? { ...snapshot.data.profile, ...records.profile } : snapshot.data.profile
  const parentIds = new Map(contacts.map(item => [item.syncId, item.id]))
  if (records.profile) parentIds.set(records.profile.syncId, 'profile')
  const messages = records.messages.map(({ parent, kind, ...item }) => {
    const owner = parentIds.get(parent)
    if (!owner) throw bad('会话没有可用的联系人或个人档案')
    const conversation = kind === 'research' ? `research:${owner}` : owner
    const old = mappings.messages.get(item.syncId)
    if (old && old.conversation !== conversation) throw bad('同一消息编号对应了不同会话')
    return { ...old, ...item, conversation, id: old?.id ?? item.syncId }
  })
  return { data: { ...snapshot.data, contacts, categories, profile }, messages,
    newMessages: messages.filter(item => {
      const old = mappings.messages.get(item.syncId)
      return !old || (item.origin && !old.origin)
    }) }
}
