import { useEffect, useState } from 'react'
import { HeaderMenu } from './HeaderMenu'

/** Local sign-out never handles Microsoft credentials or changes tenant MFA policy. */
export function AuthSession({
  onCanReviewAccessChange,
  onCanWriteChange,
}: {
  onCanReviewAccessChange?: (canReviewAccess: boolean) => void
  onCanWriteChange?: (canWrite: boolean) => void
}) {
  const [expiresAt, setExpiresAt] = useState<number | null>(null)
  const [expired, setExpired] = useState(false)
  const [signingOut, setSigningOut] = useState(false)
  const [signOutError, setSignOutError] = useState('')
  const [canReviewAccess, setCanReviewAccess] = useState(false)
  const [accessError, setAccessError] = useState('')
  const [canWrite, setCanWrite] = useState(false)
  const [permissionError, setPermissionError] = useState('')
  const [displayName, setDisplayName] = useState<string | null>(null)
  const [requiresFreshSignIn, setRequiresFreshSignIn] = useState(false)
  const canReviewCurrentSession = canReviewAccess && !expired && !accessError && !signingOut
  const canWriteCurrentSession = canWrite && !expired && !accessError && !signingOut && !permissionError

  useEffect(() => {
    onCanReviewAccessChange?.(canReviewCurrentSession)
    return () => onCanReviewAccessChange?.(false)
  }, [canReviewCurrentSession, onCanReviewAccessChange])

  useEffect(() => {
    onCanWriteChange?.(canWriteCurrentSession)
    return () => onCanWriteChange?.(false)
  }, [canWriteCurrentSession, onCanWriteChange])

  const signOut = async () => {
    if (signingOut) return
    setSigningOut(true)
    setSignOutError('')
    try {
      const response = await fetch('/auth/logout', {
        method: 'POST',
        // CORS mode preserves Origin under no-referrer, even for this same-origin URL.
        mode: 'cors',
        credentials: 'same-origin',
        cache: 'no-store',
        redirect: 'follow',
      })
      if (!response.ok || response.url !== new URL('/auth/signed-out', location.origin).href) {
        throw new Error('Sign-out was not confirmed.')
      }
      setDisplayName(null)
      location.assign('/auth/signed-out')
    } catch {
      setSignOutError('Could not sign out. Please try again.')
      setSigningOut(false)
    }
  }

  useEffect(() => {
    const controller = new AbortController()
    let checking = false
    const check = async () => {
      if (checking) return
      checking = true
      try {
        const response = await fetch('/auth/session', {
          headers: { accept: 'application/json' },
          cache: 'no-store',
          signal: controller.signal,
        })
        if (controller.signal.aborted) return
        if (response.status === 401) {
          setExpired(true)
          setExpiresAt(null)
          setCanReviewAccess(false)
          setCanWrite(false)
          setDisplayName(null)
        } else if (response.status === 403) {
          setCanReviewAccess(false)
          setCanWrite(false)
          setDisplayName(null)
          const result = await response.json() as { code?: string }
          const messages: Record<string, string> = {
            access_pending: 'Your access request is awaiting approval.',
            access_denied: 'Your access request was denied.',
            access_revoked: 'Your access has been revoked.',
            access_not_requested: 'Access has not been requested.',
          }
          if (!controller.signal.aborted) {
            setAccessError(result.code && messages[result.code]
              ? messages[result.code] : 'Your access could not be verified.')
            setExpiresAt(null)
          }
        } else if (response.ok) {
          const session = await response.json() as {
            authenticated?: boolean; expiresAt?: number; accessRequestsUrl?: string
            role?: string; canWrite?: boolean
            displayName?: string; requiresFreshSignIn?: boolean
          }
          if (!controller.signal.aborted && session.authenticated
            && typeof session.expiresAt === 'number' && Number.isFinite(session.expiresAt)) {
            setExpiresAt(session.expiresAt)
            setExpired(session.expiresAt <= Date.now())
            setCanReviewAccess(session.accessRequestsUrl === '/auth/access-requests')
            setCanWrite(session.role === 'admin' && session.canWrite === true)
            setPermissionError('')
            setAccessError('')
            const name = typeof session.displayName === 'string' && session.displayName.trim()
              ? session.displayName.trim() : null
            setDisplayName(name ?? 'Microsoft account')
            setRequiresFreshSignIn(session.requiresFreshSignIn === true || name === null)
          } else if (!controller.signal.aborted) {
            setCanReviewAccess(false)
            setCanWrite(false)
            setDisplayName(null)
            setExpiresAt(null)
            setPermissionError('Could not verify your session. Please sign in again.')
          }
        } else {
          setCanReviewAccess(false)
          setCanWrite(false)
          setPermissionError('Could not verify permissions. Editing is disabled until the next successful session check.')
        }
      } catch {
        // A network outage is not proof of logout, but cannot confirm editing permission.
        if (!controller.signal.aborted) {
          setCanReviewAccess(false)
          setCanWrite(false)
          setPermissionError('Could not verify permissions. Editing is disabled until the next successful session check.')
        }
      } finally {
        checking = false
      }
    }
    void check()
    const interval = window.setInterval(() => { void check() }, 30_000)
    window.addEventListener('focus', check)
    return () => {
      controller.abort()
      window.clearInterval(interval)
      window.removeEventListener('focus', check)
    }
  }, [])

  useEffect(() => {
    if (expiresAt === null) return
    const timeout = window.setTimeout(() => setExpired(true), Math.max(0, expiresAt - Date.now()))
    return () => window.clearTimeout(timeout)
  }, [expiresAt])

  if (accessError) {
    return (
      <aside className="auth-session auth-session-notice" role="alert" aria-label="Microsoft access status">
        {accessError}{' '}<a href="/auth/access-status">Check access status</a>.
      </aside>
    )
  }
  if (expired) {
    return (
      <aside className="auth-session auth-session-notice" role="alert" aria-label="Microsoft session expired">
        Your session expired. Changes cannot be saved until you{' '}
        <a href="/auth/login">sign in with Microsoft again</a>.
      </aside>
    )
  }
  if (expiresAt === null) return permissionError
    ? <aside className="auth-session auth-session-notice" role="status">{permissionError}</aside> : null
  return (
    <div className="auth-session" role="group" aria-label="Microsoft session">
      <HeaderMenu label={signingOut ? 'Account' : displayName ?? 'Microsoft account'}>
        <p className="account-name">Signed in as <strong>{signingOut ? 'Signing out...' : displayName}</strong></p>
        {requiresFreshSignIn && !signingOut && (
          <p className="identity-notice">Your name is unavailable. Sign in again to refresh your profile.</p>
        )}
        <button type="button" className="secondary" disabled={signingOut}
          aria-busy={signingOut} onClick={() => void signOut()}>
          {signingOut ? 'Signing out...' : 'Sign out'}
        </button>
        {signOutError && <p className="auth-session-message" role="alert">{signOutError}</p>}
        {permissionError && <p className="auth-session-message" role="status">{permissionError}</p>}
      </HeaderMenu>
    </div>
  )
}
