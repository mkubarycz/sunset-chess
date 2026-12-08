import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { AuthSession } from './AuthSession'

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

describe('Microsoft browser session controls', () => {
  it('uses a same-origin POST form for local sign-out', async () => {
    const request = vi.fn().mockResolvedValue({
      ok: true, status: 200,
      json: async () => ({ authenticated: true, expiresAt: Date.now() + 120_000 }),
    })
    vi.stubGlobal('fetch', request)
    render(<AuthSession />)
    const button = await screen.findByRole('button', { name: 'Sign out' })
    expect(button.closest('form')).toHaveAttribute('method', 'post')
    expect(button.closest('form')).toHaveAttribute('action', '/auth/logout')
    expect(request).toHaveBeenCalledWith('/auth/session', expect.objectContaining({ cache: 'no-store' }))
  })

  it('offers explicit reauthentication when the session endpoint returns 401', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: false, status: 401 }))
    render(<AuthSession />)
    expect(await screen.findByRole('alert')).toHaveTextContent('Your session expired')
    expect(screen.getByRole('link')).toHaveAttribute('href', '/auth/login')
    expect(screen.queryByRole('button', { name: 'Sign out' })).not.toBeInTheDocument()
  })

  it('rechecks on window focus without treating a network failure as logout', async () => {
    const request = vi.fn().mockRejectedValueOnce(new Error('Offline')).mockResolvedValueOnce({
      ok: false, status: 401,
    })
    vi.stubGlobal('fetch', request)
    render(<AuthSession />)
    await waitFor(() => expect(request).toHaveBeenCalledOnce())
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    fireEvent.focus(window)
    expect(await screen.findByRole('alert')).toHaveTextContent('Your session expired')
  })

  it('shows expiration at the known deadline without waiting for another API request', async () => {
    vi.useFakeTimers()
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
      ok: true, status: 200,
      json: async () => ({ authenticated: true, expiresAt: Date.now() + 1000 }),
    }))
    await act(async () => { render(<AuthSession />) })
    expect(screen.getByRole('button', { name: 'Sign out' })).toBeInTheDocument()
    await act(async () => { vi.advanceTimersByTime(1001) })
    expect(screen.getByRole('alert')).toHaveTextContent('Your session expired')
  })
})
