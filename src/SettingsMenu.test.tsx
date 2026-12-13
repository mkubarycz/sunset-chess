import '@testing-library/jest-dom/vitest'
import { fireEvent, render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'
import { version } from '../package.json'
import { SettingsMenu } from './SettingsMenu'

describe('SettingsMenu', () => {
  it('contains the existing camera action and supports keyboard, focus-leave, and outside dismissal', async () => {
    const onCamera = vi.fn()
    render(<><SettingsMenu canWrite showDebugTools={false} onDebugChange={vi.fn()} error=""
      canReviewAccess cameraAction={<button type="button" onClick={onCamera}>Start Camera</button>} />
      <button type="button">Outside</button></>)
    const trigger = screen.getByRole('button', { name: 'Settings' })
    expect(screen.queryByRole('button', { name: 'Start Camera' })).not.toBeInTheDocument()
    trigger.focus()
    await userEvent.keyboard('{ArrowDown}')
    expect(screen.getByRole('button', { name: 'Start Camera' })).toHaveFocus()
    await userEvent.keyboard('{Enter}')
    expect(onCamera).toHaveBeenCalledOnce()
    expect(screen.getByRole('button', { name: 'Start Camera' })).toHaveFocus()
    await userEvent.keyboard('{End}')
    expect(screen.getByRole('menuitem', { name: 'Review access requests' })).toHaveFocus()
    await userEvent.keyboard('{Home}')
    expect(screen.getByRole('button', { name: 'Start Camera' })).toHaveFocus()
    await userEvent.keyboard('{Escape}')
    expect(trigger).toHaveFocus()
    await userEvent.click(trigger)
    await userEvent.tab({ shift: true })
    await userEvent.tab({ shift: true })
    expect(screen.queryByRole('menu')).not.toBeInTheDocument()
    await userEvent.click(trigger)
    await userEvent.click(screen.getByRole('button', { name: 'Outside' }))
    expect(screen.queryByRole('menu')).not.toBeInTheDocument()
  })

  it('toggles diagnostics, contains no camera setup action, and dismisses with Escape', async () => {
    const onDebugChange = vi.fn()
    render(<SettingsMenu canWrite showDebugTools={false} onDebugChange={onDebugChange}
      error="" />)
    const trigger = screen.getByRole('button', { name: 'Settings' })
    await userEvent.click(trigger)
    expect(screen.getByText(`Sunset Chess ${version}`)).toBeInTheDocument()
    await userEvent.click(screen.getByRole('checkbox', { name: /Show diagnostics/ }))
    expect(onDebugChange).toHaveBeenCalledWith(true)
    expect(screen.queryByRole('menuitem')).not.toBeInTheDocument()
    expect(screen.queryByText('Review access requests')).not.toBeInTheDocument()
    expect(screen.queryByText(/camera setup/i)).not.toBeInTheDocument()
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(trigger).toHaveFocus()
    expect(screen.queryByRole('menu')).not.toBeInTheDocument()
  })

  it('shows owner review only inside the open Settings menu and preserves dismissal', async () => {
    render(<SettingsMenu canWrite showDebugTools={false} onDebugChange={vi.fn()}
      error="" canReviewAccess />)
    const trigger = screen.getByRole('button', { name: 'Settings' })
    expect(trigger).toHaveAttribute('aria-expanded', 'false')
    expect(screen.queryByText('Review access requests')).not.toBeInTheDocument()
    await userEvent.click(trigger)
    const menu = screen.getByRole('menu')
    expect(within(menu).getByRole('menuitem', { name: 'Review access requests' }))
      .toHaveAttribute('href', '/auth/access-requests')
    expect(screen.getAllByText('Review access requests')).toHaveLength(1)
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(trigger).toHaveFocus()
    expect(screen.queryByText('Review access requests')).not.toBeInTheDocument()
    await userEvent.click(trigger)
    fireEvent.pointerDown(document.body)
    expect(trigger).toHaveAttribute('aria-expanded', 'false')
    expect(screen.queryByRole('menu')).not.toBeInTheDocument()
    expect(screen.queryByText('Review access requests')).not.toBeInTheDocument()
  })

  it.each([false, true])('hides the diagnostics checkbox for Users with saved preference %s and retains errors', async (showDebugTools) => {
    const onDebugChange = vi.fn()
    render(<SettingsMenu canWrite={false} showDebugTools={showDebugTools}
      onDebugChange={onDebugChange} error="Could not save preferences." />)
    await userEvent.click(screen.getByRole('button', { name: 'Settings' }))
    expect(screen.getByText(`Sunset Chess ${version}`)).toBeInTheDocument()
    expect(screen.queryByRole('checkbox', { name: /Show diagnostics/ })).not.toBeInTheDocument()
    expect(screen.queryByText('Show diagnostics/debug tools')).not.toBeInTheDocument()
    expect(screen.getByRole('alert')).toHaveTextContent('Could not save preferences.')
    expect(onDebugChange).not.toHaveBeenCalled()
  })
})
