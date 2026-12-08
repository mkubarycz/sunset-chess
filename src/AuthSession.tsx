import { useEffect, useState } from 'react'

/** Local sign-out never handles Microsoft credentials or changes tenant MFA policy. */
export function AuthSession() {
  const [expiresAt, setExpiresAt] = useState<number | null>(null)
  const [expired, setExpired] = useState(false)
  const [signingOut, setSigningOut] = useState(false)
  const [signOutError, setSignOutError] = useState('')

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
        } else if (response.ok) {
          const session = await response.json() as { authenticated?: boolean; expiresAt?: number }
          if (!controller.signal.aborted && session.authenticated
            && typeof session.expiresAt === 'number' && Number.isFinite(session.expiresAt)) {
            setExpiresAt(session.expiresAt)
            setExpired(session.expiresAt <= Date.now())
          }
        }
      } catch {
        // A network outage is not proof of logout. APIs independently enforce authentication.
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

  if (expired) {
    return (
      <aside className="auth-session auth-session-notice" role="alert" aria-label="Microsoft session expired">
        Your session expired. Changes cannot be saved until you{' '}
        <a href="/auth/login">sign in with Microsoft again</a>.
      </aside>
    )
  }
  if (expiresAt === null) return null
  return (
    <div className="auth-session" role="group" aria-label="Microsoft session">
      <button type="button" className="secondary" disabled={signingOut}
        aria-busy={signingOut} onClick={() => void signOut()}>
        {signingOut ? 'Signing out...' : 'Sign out'}
      </button>
      {signOutError && <p className="auth-session-message" role="alert">{signOutError}</p>}
    </div>
  )
}
