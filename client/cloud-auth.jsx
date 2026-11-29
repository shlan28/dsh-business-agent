import React from 'react'
import { api } from './api.js'

export function CloudAuth({ t, onClose, onLogin }) {
  const [busy, setBusy] = React.useState(false)
  const [error, setError] = React.useState('')

  async function submit(event) {
    event.preventDefault()
    if (busy) return
    const { email, password } = Object.fromEntries(new FormData(event.currentTarget))
    setError('')
    setBusy(true)
    try {
      onLogin(await api('/account/login', { method: 'POST', body: { email, password } }))
    } catch (failure) {
      setError(failure.message)
      setBusy(false)
    }
  }

  return (
    <div className="bc-editor-backdrop" onMouseDown={event => {
      if (!busy && event.target === event.currentTarget) onClose()
    }}>
      <form className="bc-editor bc-cloud-auth" onSubmit={submit} role="dialog" aria-modal="true"
        aria-label={t('邮箱登录')} onKeyDown={event => {
          if (!busy && event.key === 'Escape') onClose()
        }}>
        <div className="bc-editor-head">
          <div className="bc-editor-title">{t('邮箱登录')}</div>
          <button type="button" className="bc-editor-close" disabled={busy} onClick={onClose} aria-label={t('关闭')}>×</button>
        </div>
        <label className="bc-field">
          <span>{t('邮箱')}</span>
          <input name="email" type="email" autoComplete="username" maxLength={254} autoFocus required />
        </label>
        <label className="bc-field">
          <span>{t('密码')}</span>
          <input name="password" type="password" autoComplete="current-password" required />
        </label>
        {error ? <div className="bc-editor-error" role="alert">{t(error)}</div> : null}
        <div className="bc-editor-foot">
          <button type="submit" className="new" disabled={busy}>{t(busy ? '登录中…' : '登录')}</button>
        </div>
      </form>
    </div>
  )
}
