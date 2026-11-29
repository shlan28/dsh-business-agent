import React from 'react'
import { api } from './api.js'

export function CloudAuth({ t, onClose, onLogin }) {
  const [busy, setBusy] = React.useState(false)
  const [error, setError] = React.useState('')
  const [showPassword, setShowPassword] = React.useState(false)
  const noteId = React.useId()
  const passwordId = React.useId()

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
    <div className="bc-editor-backdrop bc-panel-dialog-backdrop" onMouseDown={event => {
      if (!busy && event.target === event.currentTarget) onClose()
    }}>
      <form className="bc-editor bc-cloud-auth" onSubmit={submit} role="dialog" aria-modal="true"
        aria-label={t('邮箱登录')} aria-describedby={noteId} onKeyDown={event => {
          if (!busy && event.key === 'Escape') onClose()
        }}>
        <div className="bc-editor-head">
          <div className="bc-editor-title">{t('邮箱登录')}</div>
          <button type="button" className="bc-editor-close" disabled={busy} onClick={onClose} aria-label={t('关闭')}>×</button>
        </div>
        <p id={noteId} className="bc-cloud-auth-note">{t('云端账号需要下载 Acho App 进行注册。')}</p>
        <label className="bc-field">
          <span>{t('邮箱')}</span>
          <input name="email" type="email" autoComplete="username" maxLength={254} autoFocus required />
        </label>
        <div className="bc-field bc-cloud-password">
          <label htmlFor={passwordId}>{t('密码')}</label>
          <div className="bc-cloud-password-row">
            <input id={passwordId} name="password" type={showPassword ? 'text' : 'password'}
              autoComplete="current-password" autoCapitalize="none" spellCheck={false} required />
            <button type="button" className="bc-cloud-password-toggle" aria-controls={passwordId}
              aria-label={t(showPassword ? '隐藏密码' : '显示密码')}
              onClick={() => setShowPassword(value => !value)}>
              {t(showPassword ? '隐藏' : '显示')}
            </button>
          </div>
        </div>
        {error ? <div className="bc-editor-error" role="alert">{t(error)}</div> : null}
        <div className="bc-editor-foot">
          <button type="submit" className="new" disabled={busy}>{t(busy ? '登录中…' : '登录')}</button>
        </div>
      </form>
    </div>
  )
}
