import type { ReactNode } from 'react'
import { version } from '../package.json'
import { HeaderMenu } from './HeaderMenu'

export function SettingsMenu({
  canWrite,
  showDebugTools,
  onDebugChange,
  error,
  canReviewAccess = false,
  cameraAction,
}: {
  canWrite: boolean
  showDebugTools: boolean
  onDebugChange: (value: boolean) => void
  error: string
  canReviewAccess?: boolean
  cameraAction?: ReactNode
}) {
  return (
    <HeaderMenu label="Settings" className="settings-root">
      <p className="menu-version">Sunset Chess {version}</p>
      {cameraAction}
      {canWrite && <label>
        <input
          type="checkbox"
          checked={showDebugTools}
          onChange={(event) => onDebugChange(event.target.checked)}
        />
        Show diagnostics/debug tools
      </label>}
      {canReviewAccess && (
        <a role="menuitem" href="/auth/access-requests">Review access requests</a>
      )}
      {error && <p role="alert">{error}</p>}
    </HeaderMenu>
  )
}
