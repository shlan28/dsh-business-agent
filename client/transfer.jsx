import React from 'react'
import { api } from './api.js'

const post = body => api('/transfer', { method: 'POST', body })
const states = {
  running: '同步中…', succeeded: '同步完成', failed: '同步失败',
  unconfirmed: '待确认', interrupted: '同步已中断',
}
const metrics = [['contacts', '名片'], ['categories', '分类'], ['messages', '消息']]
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

  const visibleJob = direction ? null : job
  const action = preview?.direction ?? direction ?? visibleJob?.direction
  const title = t(action === 'download' ? '从远程下载数据' : '上传数据到远程')
  const counts = preview?.counts ?? visibleJob?.counts
  const conflicts = preview?.conflicts ?? []
  const canConfirm = preview && conflicts.every(item => item.selectable && choices[item.key])
  const state = visibleJob?.state ?? (working ? 'preparing' : null)
  const status = state === 'preparing' ? (preview ? '正在提交…' : '正在准备预览…') : states[state]
  const running = state === 'running'
  const errorText = error || visibleJob?.error
  return (
    <div className="bc-editor-backdrop bc-panel-dialog-backdrop" onMouseDown={event => {
      if (event.target === event.currentTarget) onClose()
    }}>
      <div className="bc-editor bc-transfer" role="dialog" aria-modal="true" aria-label={title}
        onKeyDown={event => { if (event.key === 'Escape') onClose() }}>
        <header className="bc-transfer-head">
          <div className="bc-transfer-heading">
            <h2 className="bc-editor-title">{title}</h2>
            <p className="bc-transfer-account">{email}</p>
          </div>
          <button type="button" className="bc-editor-close" onClick={onClose} aria-label={t('关闭')}>×</button>
        </header>
        <div className="bc-transfer-body">
          {status ? (
            <div className="bc-transfer-status" data-state={state} role="status">
              <p><span aria-hidden="true" />{t(status)}</p>
              {running ? <div className="bc-transfer-progress" aria-hidden="true" /> : null}
            </div>
          ) : null}
          {counts ? (
            <dl className="bc-transfer-metrics">
              {metrics.map(([key, label]) => (
                <div key={key}><dt>{t(label)}</dt><dd>{counts[key]}</dd></div>
              ))}
            </dl>
          ) : null}
          {preview?.deferred || visibleJob?.deferred ? (
            <div className="bc-transfer-note">
              <strong>{t('个人档案保留在原端')}</strong>
              <p>{t('两端档案编号不同，相关聊天也各自保留。')}</p>
            </div>
          ) : null}
          {errorText ? <div role="alert" className="bc-transfer-error">{t(errorText)}</div> : null}
          {conflicts.map((item, index) => (
            <fieldset key={item.key} className="bc-transfer-conflict">
              <legend>{item.label ? `${item.label} · ${item.path[1]?.slice(0, 8)} · ${item.path.at(-1)}` : item.path.join(' / ')}</legend>
              {!item.selectable ? <p>{t('这条记录的编号或来源需要核对，已暂停同步。')}</p> : null}
              <div className="bc-transfer-options">
                {['source', 'target'].map(side => (
                  <label key={side} className="bc-transfer-option">
                    <span>
                      {item.selectable ? <input type="radio" name={`sync-choice-${index}`} checked={choices[item.key] === side}
                        onChange={() => setChoices({ ...choices, [item.key]: side })} /> : null}
                      {t(side === 'source' ? (action === 'upload' ? '本机' : '云端') : (action === 'upload' ? '云端' : '本机'))}
                    </span>
                    <pre>{valueText(item[side], t)}</pre>
                  </label>
                ))}
              </div>
            </fieldset>
          ))}
        </div>
        <footer className="bc-transfer-footer">
          <button type="button" className={running || state === 'succeeded' ? 'bc-btn primary' : 'bc-btn'} onClick={onClose}>
            {t(running ? '收起至后台' : state === 'succeeded' ? '完成' : preview ? '取消' : '关闭')}
          </button>
          {preview ? <button type="button" className="bc-btn primary" disabled={!canConfirm || working}
            onClick={() => send('confirm')}>{t('确认同步')}</button> : null}
          {state === 'interrupted' ? <button type="button" className="bc-btn primary" disabled={working}
            onClick={() => send('retry')}>{t('继续同步')}</button> : null}
        </footer>
      </div>
    </div>
  )
}
