// Native disclosures also work without JavaScript. Enhance dismissal and focus.
document.querySelectorAll('.page-nav details').forEach((menu) => {
  const trigger = menu.querySelector('summary')
  menu.addEventListener('toggle', () => {
    if (!menu.open) return
    document.querySelectorAll('.page-nav details').forEach((other) => {
      if (other !== menu) other.open = false
    })
  })
  menu.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape') return
    menu.open = false
    trigger.focus()
  })
  menu.addEventListener('focusout', (event) => {
    if (!menu.contains(event.relatedTarget)) menu.open = false
  })
  document.addEventListener('pointerdown', (event) => {
    if (!menu.contains(event.target)) menu.open = false
  })
})
