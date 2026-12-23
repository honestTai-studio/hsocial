// Keyboard and mouse events in the form Chrome's DevTools protocol wants them.

const NAMED = {
  Enter: ['Enter', 13, '\r'], Escape: ['Escape', 27], Tab: ['Tab', 9], Backspace: ['Backspace', 8], Delete: ['Delete', 46],
  Space: ['Space', 32, ' '], ArrowLeft: ['ArrowLeft', 37], ArrowUp: ['ArrowUp', 38], ArrowRight: ['ArrowRight', 39], ArrowDown: ['ArrowDown', 40],
  Home: ['Home', 36], End: ['End', 35], PageUp: ['PageUp', 33], PageDown: ['PageDown', 34], Insert: ['Insert', 45],
  ...Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`F${i + 1}`, [`F${i + 1}`, 112 + i]])),
}
const ALIASES = { esc: 'Escape', return: 'Enter', del: 'Delete', up: 'ArrowUp', down: 'ArrowDown', left: 'ArrowLeft', right: 'ArrowRight', ' ': 'Space' }
const PUNCTUATION = { '-': ['Minus', 189], '=': ['Equal', 187], '[': ['BracketLeft', 219], ']': ['BracketRight', 221], '\\': ['Backslash', 220], ';': ['Semicolon', 186], "'": ['Quote', 222], ',': ['Comma', 188], '.': ['Period', 190], '/': ['Slash', 191], '`': ['Backquote', 192] }
export const ALT = 1, CTRL = 2, META = 4, SHIFT = 8
const MODIFIERS = { alt: ALT, option: ALT, ctrl: CTRL, control: CTRL, meta: META, cmd: META, command: META, shift: SHIFT, mod: process.platform === 'darwin' ? META : CTRL }

/** macOS runs editing shortcuts through the app menu, which a browser without a window does not have. */
function macCommands(code, m) {
  if (process.platform !== 'darwin') return []
  const shift = m & SHIFT
  const extend = shift ? 'AndModifySelection' : ''
  if ((m & ~SHIFT) === META) {
    const one = {
      KeyA: 'selectAll', KeyC: 'copy', KeyX: 'cut', KeyZ: shift ? 'redo' : 'undo',
      ArrowLeft: `moveToLeftEndOfLine${extend}`, ArrowRight: `moveToRightEndOfLine${extend}`,
      ArrowUp: `moveToBeginningOfDocument${extend}`, ArrowDown: `moveToEndOfDocument${extend}`, Backspace: 'deleteToBeginningOfLine',
    }[code]
    return one ? [one] : []
  }
  if ((m & ~SHIFT) === ALT) {
    const one = { ArrowLeft: `moveWordLeft${extend}`, ArrowRight: `moveWordRight${extend}`, Backspace: 'deleteWordBackward', Delete: 'deleteWordForward' }[code]
    return one ? [one] : []
  }
  return []
}

export function keyEvent({ down, key, code, keyCode, modifiers = 0, repeat = false }) {
  const plain = !(modifiers & (CTRL | META))
  const text = !down || !plain ? '' : key === 'Enter' ? '\r' : key.length === 1 ? key : ''
  const commands = down ? macCommands(code, modifiers) : []
  return {
    type: down ? (text ? 'keyDown' : 'rawKeyDown') : 'keyUp',
    key, code, modifiers, windowsVirtualKeyCode: keyCode,
    ...(text ? { text, unmodifiedText: text } : {}),
    ...(repeat ? { autoRepeat: true } : {}),
    ...(commands.length ? { commands } : {}),
  }
}

/** "Enter", "a", "Control+A" or "Cmd+Shift+K" as a press and a release. */
export function parseShortcut(raw) {
  const parts = typeof raw === 'string' && raw.length <= 40 ? (raw === '+' ? ['+'] : raw.split('+')) : []
  const last = parts.pop()
  let modifiers = 0
  for (const p of parts) {
    const m = MODIFIERS[p.trim().toLowerCase()]
    if (!m) throw new Error('暂不支持此按键')
    modifiers |= m
  }
  if (!last) throw new Error('暂不支持此按键')
  const named = NAMED[last] ? last : ALIASES[last.toLowerCase()] || Object.keys(NAMED).find((k) => k.toLowerCase() === last.toLowerCase())
  let press
  if (named) press = { key: named === 'Space' ? ' ' : named, code: NAMED[named][0], keyCode: NAMED[named][1] }
  else if ([...last].length === 1) {
    const lower = last.toLowerCase()
    const key = modifiers & SHIFT ? last.toUpperCase() : parts.length ? lower : last
    if (/[a-z]/.test(lower)) press = { key, code: `Key${lower.toUpperCase()}`, keyCode: lower.toUpperCase().charCodeAt(0) }
    else if (/[0-9]/.test(last)) press = { key, code: `Digit${last}`, keyCode: last.charCodeAt(0) }
    else press = { key, code: PUNCTUATION[last]?.[0] || '', keyCode: PUNCTUATION[last]?.[1] || 0 }
  } else throw new Error('暂不支持此按键')
  return [true, false].map((down) => keyEvent({ ...press, down, modifiers }))
}

const BUTTON = ['left', 'middle', 'right']
const BUTTONS = [1, 4, 2]

/** Turns pointer activity into events for one tab, including drag and drop and touch screens. */
export class Pointer {
  buttons = 0
  drag = null
  button = 0
  touching = false
  last = { x: 0, y: 0 }

  constructor(send) {
    this.send = send
  }

  down({ x, y, button = 0, clicks = 1, modifiers = 0, touch = false }) {
    this.last = { x, y }
    this.button = button
    if (touch) {
      this.touching = true
      return this.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y }], modifiers })
    }
    this.buttons |= BUTTONS[button]
    return this.send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: BUTTON[button], buttons: this.buttons, clickCount: clicks, modifiers })
  }

  move({ x, y, modifiers = 0, touch = false }) {
    this.last = { x, y }
    if (touch) return this.touching ? this.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x, y }], modifiers }) : Promise.resolve()
    if (this.drag) return this.send('Input.dispatchDragEvent', { type: 'dragOver', x, y, data: this.drag, modifiers })
    return this.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, button: this.buttons ? BUTTON[this.button] : 'none', buttons: this.buttons, modifiers })
  }

  async up({ x, y, button = this.button, clicks = 1, modifiers = 0 }) {
    if (this.touching) {
      this.touching = false
      return this.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [], modifiers })
    }
    if (this.drag) {
      const data = this.drag
      this.drag = null
      void this.send('Input.dispatchDragEvent', { type: 'dragOver', x, y, data, modifiers })
      void this.send('Input.dispatchDragEvent', { type: 'drop', x, y, data, modifiers })
    }
    this.buttons &= ~BUTTONS[button]
    return this.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: BUTTON[button], buttons: this.buttons, clickCount: clicks, modifiers })
  }

  /** The page started dragging something; from here on it wants drag events. */
  intercepted(data) {
    this.drag = data
    void this.send('Input.dispatchDragEvent', { type: 'dragEnter', ...this.last, data })
  }

  release() {
    this.drag = null
    if (this.buttons || this.touching) void this.up(this.last)
  }
}
