// Text selection stays inside the region it started in: the conversation or the side panel.
// Controls are excluded in index.css; this covers what CSS alone can't (crossing regions, select all).

const SCOPE = '[data-select-scope]'

function editable(target: EventTarget | null): boolean {
  return target instanceof Element && Boolean(target.closest('input, textarea, [contenteditable="true"]'))
}

export function installSelectScope(): () => void {
  const root = document.documentElement
  let last: Element | null = null

  const unlock = () => {
    root.removeAttribute('data-select-lock')
    for (const el of document.querySelectorAll('[data-select-active]')) el.removeAttribute('data-select-active')
  }
  const lock = (scope: Element | null) => {
    unlock()
    root.setAttribute('data-select-lock', '')
    scope?.setAttribute('data-select-active', '')
  }
  const onDown = (e: MouseEvent) => {
    if (e.button !== 0) return
    if (editable(e.target)) return unlock()
    last = e.target instanceof Element ? e.target.closest(SCOPE) : null
    lock(last)
  }
  // The lock makes inputs unselectable, which would block typing in WebKit: lift it before they are used.
  const onFocus = (e: FocusEvent) => {
    if (editable(e.target)) unlock()
  }
  // A control pressed without taking focus from the input: typing goes on, so don't leave it locked.
  const onUp = () => {
    if (editable(document.activeElement)) unlock()
  }
  const onKey = (e: KeyboardEvent) => {
    if (!(e.metaKey || e.ctrlKey) || e.altKey || e.shiftKey || e.key.toLowerCase() !== 'a') return
    if (e.defaultPrevented || editable(e.target)) return
    e.preventDefault()
    const scope = last?.isConnected ? last : document.querySelector('[data-select-scope="thread"]')
    if (!scope) return
    lock(scope)
    window.getSelection()?.selectAllChildren(scope)
  }
  document.addEventListener('mousedown', onDown, true)
  document.addEventListener('mouseup', onUp, true)
  document.addEventListener('focusin', onFocus, true)
  document.addEventListener('keydown', onKey)
  return () => {
    unlock()
    document.removeEventListener('mousedown', onDown, true)
    document.removeEventListener('mouseup', onUp, true)
    document.removeEventListener('focusin', onFocus, true)
    document.removeEventListener('keydown', onKey)
  }
}
