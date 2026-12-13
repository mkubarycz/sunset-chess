import * as React from 'react'
import { SunsetChessLogo } from './SunsetChessLogo.js'

/** The same brand and navigation shell is rendered by React and the auth pages. */
export function PageHeader({ settings, account }: { settings?: React.ReactNode; account?: React.ReactNode }) {
  return (
    <header className="brand-header">
      <a className="brand-home" href="/" aria-label="Sunset Chess home">
        <SunsetChessLogo compact decorative />
        <span className="brand-copy">
          <span className="eyebrow">Club play</span>
          <span className="brand-name">Sunset Chess</span>
        </span>
      </a>
      {(settings || account) && (
        <nav className="header-actions page-nav" aria-label="Main navigation">
          {settings}
          {account}
        </nav>
      )}
    </header>
  )
}

export function ServerNavigation({
  displayName,
  requiresFreshSignIn,
  approved,
  canReviewAccess,
}: {
  displayName: string
  requiresFreshSignIn: boolean
  approved: boolean
  canReviewAccess: boolean
}) {
  return (
    <PageHeader
      settings={approved && (
        <details className="nav-menu">
          <summary className="nav-trigger" aria-label="Settings">Settings</summary>
          <div className="nav-menu-panel">
            <a href="/">Dashboard settings</a>
            {canReviewAccess && <a href="/auth/access-requests">Review access requests</a>}
          </div>
        </details>
      )}
      account={
        <details className="nav-menu auth-session">
          <summary className="nav-trigger" aria-label={displayName}>{displayName}</summary>
          <div className="nav-menu-panel">
            <p className="account-name">Signed in as <strong>{displayName}</strong></p>
            {requiresFreshSignIn && (
              <p className="identity-notice">Your name is unavailable. Sign in again to refresh your profile.</p>
            )}
            <form method="post" action="/auth/logout">
              <button type="submit" className="secondary">Sign out</button>
            </form>
          </div>
        </details>
      }
    />
  )
}
