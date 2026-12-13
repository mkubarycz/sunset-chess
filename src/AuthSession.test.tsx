import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { AuthSession } from './AuthSession'

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

async function openAccount(name = 'Microsoft account') {
  fireEvent.click(await screen.findByRole('button', { name }))
  return screen.getByRole('button', { name: 'Sign out' })
}

describe('Microsoft browser session controls', () => {
  it('shows the verified name in an account dropdown, never signs out on the trigger, and clears it on revocation', async () => {
    const request = vi.fn().mockResolvedValueOnce({
      ok: true, status: 200,
      json: async () => ({
        authenticated: true, expiresAt: Date.now() + 120_000,
        displayName: 'Synthetic <teacher>', requiresFreshSignIn: false,
        role: 'user', canWrite: false,
      }),
    }).mockResolvedValue({ ok: false, status: 403, json: async () => ({ code: 'access_revoked' }) })
    vi.stubGlobal('fetch', request)
    render(<AuthSession />)
    const trigger = await screen.findByRole('button', { name: 'Synthetic <teacher>' })
    expect(screen.queryByRole('button', { name: 'Sign out' })).not.toBeInTheDocument()
    fireEvent.click(trigger)
    expect(screen.getByRole('menu', { name: 'Synthetic <teacher>' })).toHaveTextContent('Signed in as Synthetic <teacher>')
    expect(screen.getByRole('button', { name: 'Sign out' })).toHaveFocus()
    expect(document.querySelector('teacher')).toBeNull()
    expect(request).toHaveBeenCalledOnce()
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(trigger).toHaveFocus()
    expect(screen.queryByRole('menu')).not.toBeInTheDocument()
    fireEvent.focus(window)
    expect(await screen.findByRole('alert')).toHaveTextContent('revoked')
    expect(screen.queryByText('Synthetic <teacher>')).not.toBeInTheDocument()
  })

  it('gives an honest refresh notice for an older nameless session rather than inventing a username', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
      ok: true, status: 200,
      json: async () => ({
        authenticated: true, expiresAt: Date.now() + 120_000,
        displayName: 'Microsoft account', requiresFreshSignIn: true,
      }),
    }))
    render(<AuthSession />)
    await openAccount()
    expect(screen.getByRole('menu')).toHaveTextContent('Your name is unavailable. Sign in again to refresh your profile.')
    expect(screen.queryByText(/Admin|Owner/)).not.toBeInTheDocument()
  })

  it('updates write capability from the existing session poller on promotion, demotion and revocation', async () => {
    const onCanWriteChange = vi.fn()
    let role = 'user'
    let revoked = false
    const request = vi.fn().mockImplementation(async () => ({
      ok: !revoked, status: revoked ? 403 : 200,
      json: async () => revoked ? { code: 'access_revoked' } : {
        authenticated: true, expiresAt: Date.now() + 120_000,
        role, canWrite: role === 'admin',
      },
    }))
    vi.stubGlobal('fetch', request)
    render(<AuthSession onCanWriteChange={onCanWriteChange} />)
    await openAccount()
    expect(onCanWriteChange).toHaveBeenLastCalledWith(false)
    role = 'admin'
    fireEvent.focus(window)
    await waitFor(() => expect(onCanWriteChange).toHaveBeenLastCalledWith(true))
    role = 'user'
    fireEvent.focus(window)
    await waitFor(() => expect(onCanWriteChange).toHaveBeenLastCalledWith(false))
    role = 'admin'
    fireEvent.focus(window)
    await waitFor(() => expect(onCanWriteChange).toHaveBeenLastCalledWith(true))
    revoked = true
    fireEvent.focus(window)
    expect(await screen.findByRole('alert')).toHaveTextContent('revoked')
    expect(onCanWriteChange).toHaveBeenLastCalledWith(false)
    expect(request).toHaveBeenCalledTimes(5)
  })

  it.each([true, false])('reports review capability only when the server identifies the owner: %s', async (owner) => {
    const onCanReviewAccessChange = vi.fn()
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
      ok: true, status: 200,
      json: async () => ({
        authenticated: true, expiresAt: Date.now() + 120_000,
        ...(owner ? { accessRequestsUrl: '/auth/access-requests' } : {}),
      }),
    }))
    render(<AuthSession onCanReviewAccessChange={onCanReviewAccessChange} />)
    await openAccount()
    await waitFor(() => expect(onCanReviewAccessChange).toHaveBeenLastCalledWith(owner))
    expect(screen.queryByText('Review access requests')).not.toBeInTheDocument()
  })

  it.each(['expired', 'revoked', 'nonowner', 'unauthenticated'])(
    'removes previously reported owner capability when the next session check is %s', async (status) => {
      const onCanReviewAccessChange = vi.fn()
      const request = vi.fn().mockResolvedValueOnce({
        ok: true, status: 200,
        json: async () => ({
          authenticated: true, expiresAt: Date.now() + 120_000,
          accessRequestsUrl: '/auth/access-requests',
        }),
      }).mockResolvedValue({
        ok: status === 'nonowner' || status === 'unauthenticated',
        status: status === 'expired' ? 401 : status === 'revoked' ? 403 : 200,
        json: async () => status === 'revoked' ? { code: 'access_revoked' } : {
          authenticated: status !== 'unauthenticated', expiresAt: Date.now() + 120_000,
        },
      })
      vi.stubGlobal('fetch', request)
      render(<AuthSession onCanReviewAccessChange={onCanReviewAccessChange} />)
      await waitFor(() => expect(onCanReviewAccessChange).toHaveBeenLastCalledWith(true))
      fireEvent.focus(window)
      await waitFor(() => expect(onCanReviewAccessChange).toHaveBeenLastCalledWith(false))
      expect(request).toHaveBeenCalledTimes(2)
    },
  )

  it('clears owner capability on unmount and ignores an in-flight session check afterward', async () => {
    const onCanReviewAccessChange = vi.fn()
    const ownerSession = {
      ok: true, status: 200,
      json: async () => ({
        authenticated: true, expiresAt: Date.now() + 120_000,
        accessRequestsUrl: '/auth/access-requests',
      }),
    }
    let finishCheck: ((response: typeof ownerSession) => void) | undefined
    const request = vi.fn().mockResolvedValueOnce(ownerSession)
      .mockReturnValueOnce(new Promise((resolve) => { finishCheck = resolve }))
    vi.stubGlobal('fetch', request)
    const view = render(<AuthSession onCanReviewAccessChange={onCanReviewAccessChange} />)
    await waitFor(() => expect(onCanReviewAccessChange).toHaveBeenLastCalledWith(true))
    fireEvent.focus(window)
    view.unmount()
    expect(onCanReviewAccessChange).toHaveBeenLastCalledWith(false)
    onCanReviewAccessChange.mockClear()
    await act(async () => { finishCheck?.(ownerSession) })
    expect(onCanReviewAccessChange).not.toHaveBeenCalled()
  })

  it('distinguishes revoked access from an expired Microsoft session', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
      ok: false, status: 403, json: async () => ({ code: 'access_revoked' }),
    }))
    render(<AuthSession />)
    expect(await screen.findByRole('alert')).toHaveTextContent('Your access has been revoked.')
    expect(screen.getByRole('link', { name: 'Check access status' }))
      .toHaveAttribute('href', '/auth/access-status')
    expect(screen.queryByText('Your session expired')).not.toBeInTheDocument()
  })

  it('posts sign-out with same-origin credentials, prevents duplicates, and navigates only after confirmation', async () => {
    const onCanReviewAccessChange = vi.fn()
    const origin = location.origin
    const navigate = vi.fn()
    vi.stubGlobal('location', { origin, assign: navigate })
    let confirmLogout: (() => void) | undefined
    const pending = new Promise((resolve) => {
      confirmLogout = () => resolve({ ok: true, status: 200, url: `${origin}/auth/signed-out` })
    })
    const request = vi.fn().mockResolvedValueOnce({
      ok: true, status: 200,
      json: async () => ({
        authenticated: true, expiresAt: Date.now() + 120_000,
        accessRequestsUrl: '/auth/access-requests',
      }),
    }).mockReturnValueOnce(pending)
    vi.stubGlobal('fetch', request)
    render(<AuthSession onCanReviewAccessChange={onCanReviewAccessChange} />)
    const button = await openAccount()
    await waitFor(() => expect(onCanReviewAccessChange).toHaveBeenLastCalledWith(true))
    expect(button.closest('form')).toBeNull()
    expect(request).toHaveBeenCalledWith('/auth/session', expect.objectContaining({ cache: 'no-store' }))
    fireEvent.click(button)
    expect(screen.getByRole('button', { name: 'Signing out...' })).toBeDisabled()
    expect(button).toHaveAttribute('aria-busy', 'true')
    expect(onCanReviewAccessChange).toHaveBeenLastCalledWith(false)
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
      fireEvent.click(await openAccount())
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
    const onCanReviewAccessChange = vi.fn()
    const request = vi.fn().mockResolvedValue({
      ok: true, status: 200,
      json: async () => ({
        authenticated: true, expiresAt: Date.now() + 1000,
        accessRequestsUrl: '/auth/access-requests',
      }),
    })
    vi.stubGlobal('fetch', request)
    await act(async () => {
      render(<AuthSession onCanReviewAccessChange={onCanReviewAccessChange} />)
    })
    fireEvent.click(screen.getByRole('button', { name: 'Microsoft account' }))
    expect(screen.getByRole('button', { name: 'Sign out' })).toBeInTheDocument()
    expect(onCanReviewAccessChange).toHaveBeenLastCalledWith(true)
    await act(async () => { vi.advanceTimersByTime(1001) })
    expect(screen.getByRole('alert')).toHaveTextContent('Your session expired')
    expect(onCanReviewAccessChange).toHaveBeenLastCalledWith(false)
    expect(request).toHaveBeenCalledOnce()
  })

  it('does not report owner capability from an already expired session', async () => {
    const onCanReviewAccessChange = vi.fn()
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
      ok: true, status: 200,
      json: async () => ({
        authenticated: true, expiresAt: Date.now() - 1000,
        accessRequestsUrl: '/auth/access-requests',
      }),
    }))
    render(<AuthSession onCanReviewAccessChange={onCanReviewAccessChange} />)
    expect(await screen.findByRole('alert')).toHaveTextContent('Your session expired')
    expect(onCanReviewAccessChange).not.toHaveBeenCalledWith(true)
  })
})
