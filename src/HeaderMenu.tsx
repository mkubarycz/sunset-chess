import { useEffect, useId, useRef, useState, type ReactNode } from 'react'

export function HeaderMenu({ label, children, className = '' }: {
  label: string
  children: ReactNode
  className?: string
}) {
  const [open, setOpen] = useState(false)
  const id = useId()
  const rootRef = useRef<HTMLDivElement>(null)
  const buttonRef = useRef<HTMLButtonElement>(null)
  const panelRef = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (!open) return
    panelRef.current?.querySelector<HTMLElement>(':is(a[href], button:not(:disabled), input:not(:disabled))')?.focus()
    const onPointer = (event: PointerEvent) => {
      if (!rootRef.current?.contains(event.target as Node)) setOpen(false)
    }
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return
      setOpen(false)
      buttonRef.current?.focus()
    }
    document.addEventListener('pointerdown', onPointer)
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('pointerdown', onPointer)
      document.removeEventListener('keydown', onKey)
    }
  }, [open])
  return (
    <div className={`nav-menu ${className}`} ref={rootRef}
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget)) setOpen(false)
      }}
      onKeyDown={(event) => {
        if (event.key === 'Escape') {
          event.preventDefault()
          setOpen(false)
          buttonRef.current?.focus()
        } else if (event.key === 'ArrowDown' || event.key === 'ArrowUp'
          || event.key === 'Home' || event.key === 'End') {
          event.preventDefault()
          if (!open) {
            setOpen(true)
            return
          }
          const items = Array.from(panelRef.current?.querySelectorAll<HTMLElement>(
            ':is(a[href], button:not(:disabled), input:not(:disabled))',
          ) ?? [])
          if (!items.length) return
          const index = items.indexOf(document.activeElement as HTMLElement)
          const next = event.key === 'Home' ? 0 : event.key === 'End' ? items.length - 1
            : event.key === 'ArrowDown' ? (index + 1) % items.length
              : (index - 1 + items.length) % items.length
          items[next]?.focus()
        }
      }}>
      <button type="button" className="nav-trigger" aria-haspopup="menu"
        aria-label={label}
        aria-expanded={open} aria-controls={id} ref={buttonRef}
        onClick={() => setOpen((value) => !value)}>
        {label}
      </button>
      {open && (
        <div id={id} role="menu" aria-label={label} className="nav-menu-panel"
          ref={panelRef}>
          {children}
        </div>
      )}
    </div>
  )
}
