import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { AuthSession } from './AuthSession'

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

describe('Microsoft browser session controls', () => {
  it('posts sign-out with same-origin credentials, prevents duplicates, and navigates only after confirmation', async () => {
    const origin = location.origin
    const navigate = vi.fn()
    vi.stubGlobal('location', { origin, assign: navigate })
    let confirmLogout: (() => void) | undefined
    const pending = new Promise((resolve) => {
      confirmLogout = () => resolve({ ok: true, status: 200, url: `${origin}/auth/signed-out` })
    })
    const request = vi.fn().mockResolvedValueOnce({
      ok: true, status: 200,
      json: async () => ({ authenticated: true, expiresAt: Date.now() + 120_000 }),
    }).mockReturnValueOnce(pending)
    vi.stubGlobal('fetch', request)
    render(<AuthSession />)
    const button = await screen.findByRole('button', { name: 'Sign out' })
    expect(button.closest('form')).toBeNull()
    expect(request).toHaveBeenCalledWith('/auth/session', expect.objectContaining({ cache: 'no-store' }))
    fireEvent.click(button)
    expect(screen.getByRole('button', { name: 'Signing out...' })).toBeDisabled()
    expect(button).toHaveAttribute('aria-busy', 'true')
    fireEvent.click(button)
    expect(request).toHaveBeenCalledTimes(2)
    expect(request).toHaveBeenLastCalledWith('/auth/logout', {
      method: 'POST', mode: 'cors', credentials: 'same-origin',
      cache: 'no-store', redirect: 'follow',
    })
    expect(navigate).not.toHaveBeenCalled()
    await act(async () => { confirmLogout?.() })
    expect(navigate).toHaveBeenCalledExactlyOnceWith('/auth/signed-out')
  })

  it.each(['HTTP error', 'network error', 'unexpected redirect'])(
    'reports a %s without navigating and allows sign-out to be retried', async (failure) => {
      const origin = location.origin
      const navigate = vi.fn()
      vi.stubGlobal('location', { origin, assign: navigate })
      const request = vi.fn().mockResolvedValueOnce({
        ok: true, status: 200,
        json: async () => ({ authenticated: true, expiresAt: Date.now() + 120_000 }),
      })
      if (failure === 'network error') request.mockRejectedValueOnce(new Error('Offline'))
      else request.mockResolvedValueOnce({
        ok: failure === 'unexpected redirect',
        status: failure === 'HTTP error' ? 403 : 200,
        url: `${origin}/auth/login`,
      })
      request.mockResolvedValueOnce({ ok: true, status: 200, url: `${origin}/auth/signed-out` })
      vi.stubGlobal('fetch', request)
      render(<AuthSession />)
      fireEvent.click(await screen.findByRole('button', { name: 'Sign out' }))
      expect(await screen.findByRole('alert')).toHaveTextContent('Could not sign out. Please try again.')
      expect(navigate).not.toHaveBeenCalled()
      const retry = screen.getByRole('button', { name: 'Sign out' })
      expect(retry).toBeEnabled()
      fireEvent.click(retry)
      await waitFor(() => expect(navigate).toHaveBeenCalledExactlyOnceWith('/auth/signed-out'))
      expect(screen.queryByRole('alert')).not.toBeInTheDocument()
      expect(request).toHaveBeenCalledTimes(3)
    },
  )

  it('renders no controls or expiry warning when authentication is unavailable locally', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: false, status: 404 }))
    await act(async () => { render(<AuthSession />) })
    expect(screen.queryByRole('group', { name: 'Microsoft session' })).not.toBeInTheDocument()
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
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
