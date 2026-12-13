import { useRef, type KeyboardEvent, type ReactNode } from 'react'

interface DashboardTab {
  id: string
  label: ReactNode
  adjacentControl?: ReactNode
}

export function DashboardTabs({
  selected,
  onSelect,
  tabs,
  toolbarActions,
  children,
}: {
  selected: string
  onSelect: (tab: string) => void
  tabs: DashboardTab[]
  toolbarActions?: ReactNode
  children: Record<string, ReactNode>
}) {
  const refs = useRef(new Map<string, HTMLButtonElement>())
  const onKeyDown = (event: KeyboardEvent<HTMLButtonElement>) => {
    const index = tabs.findIndex(({ id }) => id === selected)
    let next = index
    if (event.key === 'ArrowRight') next = (index + 1) % tabs.length
    else if (event.key === 'ArrowLeft') next = (index - 1 + tabs.length) % tabs.length
    else if (event.key === 'Home') next = 0
    else if (event.key === 'End') next = tabs.length - 1
    else return
    event.preventDefault()
    onSelect(tabs[next].id)
    refs.current.get(tabs[next].id)?.focus()
  }
  return (
    <section className="tabbed-workspace">
      <div className="dashboard-toolbar">
        <div role="tablist" aria-label="Dashboard views" className="dashboard-tabs">
        {tabs.map(({ id, label, adjacentControl }) => (
          <div className="dashboard-tab-item"
            data-selected={selected === id} key={id}>
            <button
              type="button"
              role="tab"
              id={`tab-${id}`}
              aria-selected={selected === id}
              aria-controls={`panel-${id}`}
              tabIndex={selected === id ? 0 : -1}
              ref={(node) => { if (node) refs.current.set(id, node); else refs.current.delete(id) }}
              onClick={() => onSelect(id)}
              onKeyDown={onKeyDown}
            >
              {label}
            </button>
            {adjacentControl}
          </div>
        ))}
        </div>
        {toolbarActions}
      </div>
      {tabs.map(({ id }) => (
        <div
          role="tabpanel"
          id={`panel-${id}`}
          aria-labelledby={`tab-${id}`}
          hidden={selected !== id}
          tabIndex={0}
          className={`dashboard-tab-panel panel-${id}`}
          key={id}
        >
          {selected === id ? children[id] : null}
        </div>
      ))}
    </section>
  )
}
