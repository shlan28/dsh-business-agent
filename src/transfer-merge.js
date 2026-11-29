// 用统一编号匹配记录，并以已确认的共同版本判断字段修改。
import { createHash } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
const isRecord = value => value != null && typeof value === 'object' && !Array.isArray(value)
const ids = items => Array.isArray(items) && items.every(item => isRecord(item) && UUID.test(item.syncId))

/** 稳定补号：来源工作区中的旧标识仅参与首次赋号。 */
export function legacySyncId(workspace, kind, ...keys) {
  const value = createHash('sha256').update(JSON.stringify([workspace, kind, ...keys])).digest('hex')
  return `${value.slice(0, 8)}-${value.slice(8, 12)}-8${value.slice(13, 16)}-8${value.slice(17, 20)}-${value.slice(20, 32)}`
}

function indexRecords(items) {
  const index = new Map()
  for (const item of items) {
    if (!UUID.test(item.syncId) || index.has(item.syncId)) throw new Error('统一编号缺失或重复')
    index.set(item.syncId, item)
  }
  return index
}

/** 以目标数据为底，仅应用预览中可无歧义确认的变更。 */
export function mergeTransfer(source, target, baseline, choices = {}) {
  const conflicts = []
  const equal = isDeepStrictEqual

  function conflict(path, from, to, reason, selectable = true) {
    const key = JSON.stringify(path)
    const selected = Object.hasOwn(choices, key) ? choices[key] : null
    if (selectable && selected === 'source') return from
    if (selectable && selected === 'target') return to
    conflicts.push({ key, path, source: from, target: to, reason, selectable })
    return to
  }

  function collection(from, to, base, path) {
    const incoming = indexRecords(from)
    const existing = indexRecords(to)
    const common = indexRecords(base ?? [])
    const result = to.map(item => incoming.has(item.syncId)
      ? merge(incoming.get(item.syncId), item, common.get(item.syncId), [...path, item.syncId])
      : item)
    for (const item of from) {
      if (existing.has(item.syncId)) continue
      if (!common.has(item.syncId)) {
        result.push(item)
        continue
      }
      const restored = conflict([...path, item.syncId], item, undefined, 'missing_on_target')
      if (restored !== undefined) result.push(restored)
    }
    return result
  }

  function merge(from, to, base, path) {
    if (path.length === 3 && path[0] === 'messages' &&
        ['parent', 'kind', 'role', 'text', 'at'].includes(path[2]) && !equal(from, to)) {
      return conflict(path, from, to, 'message_mismatch', false)
    }
    if (equal(from, to) || from === undefined) return to
    const key = path.at(-1)
    if (key === 'origin') {
      if (!to) return from
      return conflict(path, from, to, 'origin_mismatch', false)
    }
    if (isRecord(from) && isRecord(to)) {
      if (from.syncId && to.syncId && from.syncId !== to.syncId) {
        return conflict(path, from, to, 'different_record', false)
      }
      return Object.fromEntries([...new Set([...Object.keys(to), ...Object.keys(from)])].map(field => [
        field, merge(from[field], to[field], base?.[field], [...path, field]),
      ]))
    }
    if (ids(from) && ids(to)) return collection(from, to, ids(base) ? base : [], path)
    if (to === undefined || (base !== undefined && equal(to, base))) return from
    if (equal(from, base)) return to
    return conflict(path, from, to, 'field_changed')
  }

  return { data: merge(source, target, baseline, []), conflicts }
}

/** 只有两端已经一致的值才成为新的共同版本，独有数据继续等待反向同步。 */
export function commonTransfer(source, target, previous) {
  if (isDeepStrictEqual(source, target)) return source
  if (ids(source) && ids(target)) {
    const from = indexRecords(source)
    const to = indexRecords(target)
    const base = indexRecords(ids(previous) ? previous : [])
    for (const [key, value] of from) {
      if (to.has(key)) base.set(key, commonTransfer(value, to.get(key), base.get(key)))
    }
    return [...base.values()]
  }
  if (isRecord(source) && isRecord(target)) {
    return Object.fromEntries([...new Set([...Object.keys(previous ?? {}), ...Object.keys(source), ...Object.keys(target)])]
      .map(key => [key, commonTransfer(source[key], target[key], previous?.[key])])
      .filter(([, value]) => value !== undefined))
  }
  return previous
}
