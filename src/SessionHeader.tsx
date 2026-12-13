import { useRef, useState, type RefObject } from 'react'
import { ModalDialog } from './ModalDialog'
import type { ClubSession } from './SessionCard'

export function SessionHeader({ session, onDelete, canWrite = true, onConfigure, configureButtonRef }: {
  session: ClubSession
  onDelete: () => Promise<void>
  canWrite?: boolean
  onConfigure?: () => void
  configureButtonRef?: RefObject<HTMLButtonElement | null>
}) {
  const [confirming, setConfirming] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const triggerRef = useRef<HTMLButtonElement>(null)
  const cancelRef = useRef<HTMLButtonElement>(null)

  const remove = async () => {
    setBusy(true)
    setError('')
    try {
      await onDelete()
      setConfirming(false)
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Could not delete this session.')
    } finally {
      setBusy(false)
    }
  }

  return (
    <header className="session-page-header">
      <div>
        <h2>{session.name}</h2>
        <p>Started <time dateTime={session.createdAt}>{new Date(session.createdAt).toLocaleString()}</time>
          {session.closedAt && <> · Closed <time dateTime={session.closedAt}>
            {new Date(session.closedAt).toLocaleString()}
          </time></>}
          {' · '}{session.playerCount} participants · {session.gameCount} games</p>
        {!session.active && <p>Closed session. Results are read-only; Elo and overall records show current club totals.</p>}
      </div>
      {canWrite && <div className="session-header-actions">
        {session.active && onConfigure && (
          <button type="button" className="session-configure-button secondary" ref={configureButtonRef}
            aria-label={`Configure ${session.name}`} title={`Configure ${session.name}`} onClick={onConfigure}>
            <svg aria-hidden="true" viewBox="0 0 24 24">
              <circle cx="12" cy="12" r="3.25" />
              <path d="M12 2.75v3M12 18.25v3M2.75 12h3M18.25 12h3M5.46 5.46l2.12 2.12M16.42 16.42l2.12 2.12M18.54 5.46l-2.12 2.12M7.58 16.42l-2.12 2.12" />
            </svg>
          </button>
        )}
        {session.playerCount === 0 && session.gameCount === 0 && (
          <button type="button" className="session-delete-button secondary" ref={triggerRef}
            aria-label="Delete empty session" title="Delete empty session"
            onClick={() => { setError(''); setConfirming(true) }}>
            <svg aria-hidden="true" viewBox="0 0 24 24">
              <path d="M3 6h18M9 6V3h6v3M5 6l1 15h12l1-15M10 10v7M14 10v7" />
            </svg>
          </button>
        )}
      </div>}
      {canWrite && confirming && <ModalDialog title="Delete empty session?"
        className=" session-delete-dialog" returnFocusRef={triggerRef} initialFocusRef={cancelRef}
        onClose={() => { if (!busy) setConfirming(false) }}>
        <p>Delete <strong>{session.name}</strong>? This hides the empty session from Club Sessions.
          Its record is retained in the database.</p>
        {error && <p role="alert" className="form-error">{error}</p>}
        <div className="dialog-actions">
          <button type="button" className="secondary" ref={cancelRef} disabled={busy}
            onClick={() => setConfirming(false)}>Keep Session</button>
          <button type="button" className="danger" disabled={busy} onClick={() => void remove()}>
            {busy ? 'Deleting Session...' : 'Delete Session'}
          </button>
        </div>
      </ModalDialog>}
    </header>
  )
}
