import React from 'react'
import { api } from './api.js'

const post = body => api('/transfer', { method: 'POST', body })
const states = {
  running: '同步中…', succeeded: '同步完成', failed: '同步失败',
  unconfirmed: '待确认', interrupted: '同步已中断',
}
const valueText = (value, t) => value === undefined ? t('空') : typeof value === 'string' ? value : JSON.stringify(value, null, 2)

export function Transfer({ t, direction, email, job, onJob, onClose }) {
  const [preview, setPreview] = React.useState(null)
  const [working, setWorking] = React.useState(Boolean(direction))
  const [choices, setChoices] = React.useState({})
  const [error, setError] = React.useState('')
  React.useEffect(() => {
    if (!direction) return
    let current = true
    post({ action: 'prepare', direction }).then(result => {
      if (current) setPreview(result)
    }, failure => {
      if (current) setError(failure.message)
    }).finally(() => {
      if (current) setWorking(false)
    })
    return () => { current = false }
  }, [direction])

  async function send(action) {
    setWorking(true)
    setError('')
    try {
      const result = await post({ action, id: preview?.id ?? job?.id, choices })
      if (result.conflicts?.length) setPreview(result)
      else {
        setPreview(null)
        onJob(result)
      }
    } catch (failure) {
      setError(failure.message)
    } finally {
      setWorking(false)
    }
  }

  const action = preview?.direction ?? direction ?? job?.direction
  const title = t(action === 'download' ? '从远程下载数据' : '上传数据到远程')
  const counts = preview?.counts ?? job?.counts
  const conflicts = preview?.conflicts ?? []
  const canConfirm = preview && conflicts.every(item => item.selectable && choices[item.key])
  return (
    <div className="bc-editor-backdrop" onMouseDown={event => {
      if (event.target === event.currentTarget) onClose()
    }}>
      <div className="bc-editor bc-transfer" role="dialog" aria-modal="true" aria-label={title}>
        <div className="bc-editor-head">
          <div className="bc-editor-title">{title}</div>
          <button type="button" className="bc-editor-close" onClick={onClose} aria-label={t('关闭')}>×</button>
        </div>
        <p className="bc-account-email">{email}</p>
        {working ? <p role="status">{t('加载中')}</p> : null}
        {counts ? <p>{t('名片')} {counts.contacts} · {t('分类')} {counts.categories} · {t('消息')} {counts.messages}</p> : null}
        {preview?.deferred || job?.deferred ? <p>{t('两端档案编号不同，各自保留。此任务未传输个人档案及其聊天。')}</p> : null}
        {job?.state && !preview ? <p role="status">{t(states[job.state] ?? job.state)}</p> : null}
        {error || (!preview && job?.error) ? <div role="alert" className="bc-editor-error">{t(error || job.error)}</div> : null}
        {conflicts.map((item, index) => (
          <fieldset key={item.key} className="bc-transfer-conflict">
            <legend>{item.label ? `${item.label} · ${item.path[1]?.slice(0, 8)} · ${item.path.at(-1)}` : item.path.join(' / ')}</legend>
            {!item.selectable ? <p>{t('这条记录的编号或来源需要核对，已暂停同步。')}</p> : null}
            {['source', 'target'].map(side => (
              <label key={side}>
                {item.selectable ? <input type="radio" name={`sync-choice-${index}`} checked={choices[item.key] === side}
                  onChange={() => setChoices({ ...choices, [item.key]: side })} /> : null}
                {t(side === 'source' ? (action === 'upload' ? '本机' : '云端') : (action === 'upload' ? '云端' : '本机'))}
                <pre>{valueText(item[side], t)}</pre>
              </label>
            ))}
          </fieldset>
        ))}
        <div className="bc-editor-foot">
          <button type="button" className="ghost" onClick={onClose}>{t('关闭')}</button>
          {preview ? <button type="button" className="new" disabled={!canConfirm || working}
            onClick={() => send('confirm')}>{t('确认同步')}</button> : null}
          {!preview && job?.state === 'interrupted' ? <button type="button" className="new" disabled={working}
            onClick={() => send('retry')}>{t('继续同步')}</button> : null}
        </div>
      </div>
    </div>
  )
}
