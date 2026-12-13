import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'
import { SessionHeader } from './SessionHeader'
import type { ClubSession } from './SessionCard'

const session: ClubSession = {
  id: 2, type: 'club-session', name: 'Unused Club Night',
  createdAt: '2026-10-22T13:00:00.000Z', active: false,
  closedAt: '2026-10-22T15:00:00.000Z', playerCount: 0, gameCount: 0,
  activeGameCount: 0, pairingMode: 'club-session-pairing-1',
}

describe('SessionHeader', () => {
  it('places configuration beside trash, retaining it for a populated active session', async () => {
    const onConfigure = vi.fn()
    const props = { session: { ...session, active: true }, onDelete: vi.fn(), onConfigure }
    const view = render(<SessionHeader {...props} />)
    const configure = screen.getByRole('button', { name: `Configure ${session.name}` })
    expect(configure.parentElement).toContainElement(screen.getByRole('button', { name: 'Delete empty session' }))
    await userEvent.click(configure)
    expect(onConfigure).toHaveBeenCalledOnce()
    view.rerender(<SessionHeader {...props} session={{ ...props.session, playerCount: 1 }} />)
    expect(configure).toBeVisible()
    expect(screen.queryByRole('button', { name: 'Delete empty session' })).not.toBeInTheDocument()
    view.rerender(<SessionHeader {...props} canWrite={false} />)
    expect(screen.queryByRole('button')).not.toBeInTheDocument()
  })

  it('does not expose active-session settings for a closed session', () => {
    render(<SessionHeader session={session} onDelete={vi.fn()} onConfigure={vi.fn()} />)
    expect(screen.queryByRole('button', { name: `Configure ${session.name}` })).not.toBeInTheDocument()
    expect(screen.getByText(/Closed session. Results are read-only/)).toBeVisible()
  })

  it.each([true, false])('hides empty-session deletion and any open confirmation for User access (active=%s)', async (active) => {
    const props = { session: { ...session, active }, onDelete: vi.fn() }
    const view = render(<SessionHeader {...props} />)
    await userEvent.click(screen.getByRole('button', { name: 'Delete empty session' }))
    view.rerender(<SessionHeader {...props} canWrite={false} />)
    expect(screen.queryByRole('button', { name: 'Delete empty session' })).not.toBeInTheDocument()
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    expect(screen.getByRole('heading', { name: session.name })).toBeVisible()
  })

  it.each([true, false])('provides an accessible trash icon for an empty session (active=%s)', (active) => {
    render(<SessionHeader session={{ ...session, active }} onDelete={vi.fn()} />)
    const trash = screen.getByRole('button', { name: 'Delete empty session' })
    expect(trash.querySelector('svg')).toHaveAttribute('aria-hidden', 'true')
    expect(trash).toHaveAttribute('title', 'Delete empty session')
  })

  it.each([{ playerCount: 1, gameCount: 0 }, { playerCount: 0, gameCount: 1 }, { playerCount: 1, gameCount: 1 }])(
    'does not offer deletion for a populated session (%j)', (counts) => {
      render(<SessionHeader session={{ ...session, ...counts }} onDelete={vi.fn()} />)
      expect(screen.queryByRole('button', { name: 'Delete empty session' })).not.toBeInTheDocument()
    },
  )

  it('requires confirmation and allows cancelling with restored focus', async () => {
    const onDelete = vi.fn().mockResolvedValue(undefined)
    render(<SessionHeader session={session} onDelete={onDelete} />)
    const trigger = screen.getByRole('button', { name: 'Delete empty session' })
    await userEvent.click(trigger)
    expect(screen.getByRole('dialog', { name: 'Delete empty session?' })).toHaveTextContent('retained in the database')
    expect(onDelete).not.toHaveBeenCalled()
    await userEvent.click(screen.getByRole('button', { name: 'Keep Session' }))
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    expect(trigger).toHaveFocus()
    await userEvent.click(trigger)
    await userEvent.click(screen.getByRole('button', { name: 'Delete Session' }))
    expect(onDelete).toHaveBeenCalledOnce()
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  })

  it('surfaces stale eligibility and request errors without claiming success', async () => {
    const onDelete = vi.fn().mockRejectedValue(new Error('Session now has check-ins.'))
    render(<SessionHeader session={session} onDelete={onDelete} />)
    await userEvent.click(screen.getByRole('button', { name: 'Delete empty session' }))
    await userEvent.click(screen.getByRole('button', { name: 'Delete Session' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('Session now has check-ins.')
    expect(screen.getByRole('dialog')).toBeVisible()
    expect(screen.getByRole('button', { name: 'Delete Session' })).toBeEnabled()
  })
})
