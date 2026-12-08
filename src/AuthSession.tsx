import { useEffect, useState } from 'react'

/** Local sign-out never handles Microsoft credentials or changes tenant MFA policy. */
export function AuthSession() {
  const [expiresAt, setExpiresAt] = useState<number | null>(null)
  const [expired, setExpired] = useState(false)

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
      <aside role="alert" aria-label="Microsoft session expired">
        Your session expired. Changes cannot be saved until you{' '}
        <a href="/auth/login">sign in with Microsoft again</a>.
      </aside>
    )
  }
  if (expiresAt === null) return null
  return (
    <form method="post" action="/auth/logout" aria-label="Microsoft session">
      <button type="submit" className="secondary">Sign out</button>
    </form>
  )
}
