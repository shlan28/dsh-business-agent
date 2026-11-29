import React from 'react'
import { api } from './api.js'
import { CloudAuth } from './cloud-auth.jsx'
import { Transfer } from './transfer.jsx'

export function AccountMenu({ t, onToast }) {
  const [account, setAccount] = React.useState(null)
  const [open, setOpen] = React.useState(false)
  const [login, setLogin] = React.useState(false)
  const [busy, setBusy] = React.useState(false)
  const [error, setError] = React.useState('')
  const [job, setJob] = React.useState(null)
  const [transfer, setTransfer] = React.useState(null)
  const root = React.useRef(null)
  const trigger = React.useRef(null)
  const menuId = React.useId()

  React.useEffect(() => {
    if (!open) return
    function closeOutside(event) {
      if (!root.current?.contains(event.target)) setOpen(false)
    }
    document.addEventListener('pointerdown', closeOutside)
    return () => document.removeEventListener('pointerdown', closeOutside)
  }, [open])

  React.useEffect(() => {
    if (!account?.email) return
    let mounted = true
    async function refreshJob() {
      try {
        const result = await api('/transfer')
        if (mounted) setJob(result.job)
      } catch {
        // 下次轮询继续核对任务状态。
      }
    }
    void refreshJob()
    const timer = setInterval(refreshJob, 1500)
    return () => { mounted = false; clearInterval(timer) }
  }, [account?.email])

  async function readAccount() {
    setBusy(true)
    setError('')
    try {
      setAccount(await api('/account'))
    } catch (failure) {
      setError(failure.message)
    } finally {
      setBusy(false)
    }
  }

  async function logout() {
    setBusy(true)
    try {
      const result = await api('/account/logout', { method: 'POST', body: {} })
      setAccount(result)
      setJob(null)
      setTransfer(null)
      setOpen(false)
      trigger.current?.focus()
      if (!result.revoked) onToast(t('已退出本机，云端退出未确认'), { error: true })
    } catch (failure) {
      setError(failure.message)
    } finally {
      setBusy(false)
    }
  }

  return (
    <>
      <div className="bc-account" ref={root} onKeyDown={event => {
        if (open && event.key === 'Escape') {
          setOpen(false)
          trigger.current?.focus()
        }
      }}>
        <button type="button" className="bc-account-trigger" ref={trigger} aria-label={t('账号')}
          aria-expanded={open} aria-controls={open ? menuId : undefined} onClick={() => {
            setOpen(!open)
            if (!open && !busy) void readAccount()
          }}>
          <svg aria-hidden="true" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6">
            <circle cx="12" cy="8" r="3.4" />
            <path d="M4.5 20c0-3.5 3.3-6 7.5-6s7.5 2.5 7.5 6" strokeLinecap="round" />
          </svg>
          {job?.state === 'running' ? <span className="bc-account-progress" aria-label={t('同步中…')} /> : null}
        </button>
        {open ? <div className="bc-account-menu" id={menuId}>
          {account?.email ? <div className="bc-account-email">{account.email}</div> : null}
          {error ? <div className="bc-account-error" role="alert">{t(error)}</div> : null}
          {busy ? <span role="status">{t('加载中')}</span> : account?.email ? (
            <>
              <button type="button" disabled={job?.state === 'running'} onClick={() => { setOpen(false); setTransfer({ direction: 'download' }) }}>{t('从远程下载数据')}</button>
              <button type="button" disabled={job?.state === 'running'} onClick={() => { setOpen(false); setTransfer({ direction: 'upload' }) }}>{t('上传数据到远程')}</button>
              {job ? <button type="button" onClick={() => { setOpen(false); setTransfer({}) }}>{t('同步进度与结果')}</button> : null}
              <button type="button" onClick={logout}>{t('退出登录')}</button>
            </>
          ) : error ? (
            <button type="button" onClick={readAccount}>{t('重试')}</button>
          ) : account ? (
            <button type="button" onClick={() => { setOpen(false); setLogin(true) }}>{t('邮箱登录')}</button>
          ) : null}
        </div> : null}
      </div>
      {transfer ? <Transfer t={t} direction={transfer.direction} email={account?.email}
        job={job} onJob={result => { setJob(result); setTransfer({}) }}
        onClose={() => { setTransfer(null); trigger.current?.focus() }} /> : null}
      {login ? <CloudAuth t={t} onClose={() => { setLogin(false); trigger.current?.focus() }} onLogin={result => {
        setAccount(result)
        setLogin(false)
        trigger.current?.focus()
        onToast(t('已登录'))
      }} /> : null}
    </>
  )
}
