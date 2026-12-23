/**
 * Runs inside a web page, in an isolated world the page cannot see or change. Its source text is
 * injected, so it may only use what it declares itself.
 */
export function pageHelpers() {
  const ids = new WeakMap()
  const refs = new Map()
  let next = 1
  const clean = (s, max = 160) => String(s || '').replace(/\s+/g, ' ').trim().slice(0, max)
  const refOf = (el) => {
    let id = ids.get(el)
    if (!id) {
      ids.set(el, (id = `e${next++}`))
      refs.set(id, new WeakRef(el))
    }
    return id
  }
  const find = (ref) => {
    const el = refs.get(String(ref))?.deref()
    if (!el || !el.isConnected) throw new Error('STALE_REF')
    return el
  }
  const visible = (el) => {
    if (el.checkVisibility ? !el.checkVisibility({ visibilityProperty: true, opacityProperty: true }) : !el.getClientRects().length) return false
    const r = el.getBoundingClientRect()
    return (r.width > 0 && r.height > 0) || getComputedStyle(el).display === 'contents'
  }
  /** Where the frame holding `el` sits in the top page. */
  const offset = (el) => {
    let x = 0, y = 0
    for (let w = el.ownerDocument.defaultView; w && w !== window && w.frameElement; w = w.parent) {
      const r = w.frameElement.getBoundingClientRect()
      x += r.left + w.frameElement.clientLeft
      y += r.top + w.frameElement.clientTop
    }
    return { x, y }
  }
  /** Innermost element at a point, through open shadow roots and same-origin frames. */
  const at = (x, y) => {
    let root = document
    let el = null
    for (;;) {
      const hit = root.elementFromPoint(x, y)
      if (!hit || hit === el) return el
      el = hit
      if (hit.shadowRoot) root = hit.shadowRoot
      else if (hit.tagName === 'IFRAME') {
        let doc = null
        try { doc = hit.contentDocument } catch {}
        if (!doc) return el
        const r = hit.getBoundingClientRect()
        x -= r.left + hit.clientLeft
        y -= r.top + hit.clientTop
        root = doc
      } else return el
    }
  }
  const up = (el) => el.parentElement || el.getRootNode()?.host || el.ownerDocument?.defaultView?.frameElement || null
  const within = (el, outer) => {
    for (let cur = el; cur; cur = up(cur)) if (cur === outer) return true
    return false
  }

  const ROLES = { a: 'link', button: 'button', textarea: 'textbox', select: 'combobox', summary: 'button', option: 'option' }
  const INPUTS = { checkbox: 'checkbox', radio: 'radio', button: 'button', submit: 'button', reset: 'button', image: 'button', range: 'slider', file: 'file' }
  const ACTIVE = new Set(['link', 'button', 'textbox', 'searchbox', 'combobox', 'checkbox', 'radio', 'slider', 'switch', 'tab', 'menuitem', 'menuitemcheckbox', 'menuitemradio', 'option', 'treeitem', 'spinbutton', 'file', 'clickable'])
  const REGIONS = { nav: 'navigation', main: 'main', header: 'header', footer: 'footer', aside: 'complementary', form: 'form', dialog: 'dialog', table: 'table' }
  const roleOf = (el, tag) => {
    const role = (el.getAttribute('role') || '').split(' ')[0]
    if (role && role !== 'presentation' && role !== 'none') return role
    if (tag === 'a') return el.hasAttribute('href') ? 'link' : ''
    if (tag === 'input') return el.type === 'hidden' ? '' : INPUTS[el.type] || 'textbox'
    if (ROLES[tag]) return ROLES[tag]
    if (el.isContentEditable && !el.parentElement?.isContentEditable) return 'textbox'
    return ''
  }
  const nameOf = (el) => {
    const by = el.getAttribute('aria-labelledby')
    if (by) {
      const text = clean(by.split(/\s+/).map((id) => el.getRootNode().getElementById?.(id)?.textContent || '').join(' '))
      if (text) return text
    }
    const field = /^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName)
    return clean(el.getAttribute('aria-label')) || (field ? clean([...(el.labels || [])].map((l) => l.innerText).join(' ')) : '') ||
      (el.tagName === 'INPUT' && /^(button|submit|reset)$/.test(el.type) ? clean(el.value) : '') ||
      // Never what is typed in a field, only what the field is called.
      (field || el.isContentEditable ? '' : clean(el.innerText)) ||
      clean(el.getAttribute('placeholder') || el.getAttribute('title') || el.getAttribute('alt') || el.querySelector?.('img[alt]')?.alt || el.getAttribute('name') || '')
  }
  const secret = (el) => el.tagName === 'INPUT' && (el.type === 'password' || /one-time-code|cc-|password/.test(el.autocomplete || ''))
  const stateOf = (el, role) => {
    const out = []
    if (el.disabled || el.getAttribute('aria-disabled') === 'true') out.push('disabled')
    if (el.checked === true || el.getAttribute('aria-checked') === 'true') out.push('checked')
    if (el.getAttribute('aria-selected') === 'true') out.push('selected')
    const open = el.getAttribute('aria-expanded')
    if (open) out.push(open === 'true' ? 'expanded' : 'collapsed')
    if (el.getAttribute('aria-current')) out.push('current')
    if (role === 'textbox' || role === 'searchbox') {
      if (secret(el)) out.push('password')
      out.push((el.isContentEditable ? el.textContent : el.value) ? 'filled' : 'empty')
    }
    if (el.tagName === 'SELECT') {
      out.push(`selected: ${clean(el.selectedOptions[0]?.label, 60)}`)
      out.push(`options: ${[...el.options].slice(0, 30).map((o) => clean(o.label, 40)).join(' | ')}${el.options.length > 30 ? ' | …' : ''}`)
    }
    return out.length ? ` (${out.join(', ')})` : ''
  }

  const snapshot = ({ ref, max = 20000 } = {}) => {
    const lines = []
    let size = 0
    let truncated = false
    let text = ''
    let textDepth = 0
    const emit = (depth, line) => {
      if (size > max) { truncated = true; return }
      const full = `${'  '.repeat(Math.min(depth, 8))}- ${line}`
      size += full.length + 1
      lines.push(full)
    }
    const flush = () => {
      const t = clean(text, 600)
      text = ''
      if (t) emit(textDepth, t)
    }
    const kids = (el, depth) => {
      const nodes = el.shadowRoot ? el.shadowRoot.childNodes
        : el.tagName === 'SLOT' && el.assignedNodes().length ? el.assignedNodes() : el.childNodes
      for (const n of nodes) walk(n, depth)
    }
    const walk = (node, depth) => {
      if (truncated) return
      if (node.nodeType === 3) {
        if (!text) textDepth = depth
        text += node.data
        return
      }
      if (node.nodeType !== 1) return
      const el = node
      const tag = el.tagName.toLowerCase()
      if (/^(script|style|noscript|template|head|link|meta)$/.test(tag)) return
      if (!visible(el)) {
        // File inputs are usually hidden behind a styled button, but they are what an upload needs.
        if (tag === 'input' && el.type === 'file') { flush(); emit(depth, `file ${JSON.stringify(nameOf(el))} [ref=${refOf(el)}] (hidden)`) }
        else if (el.children.length && getComputedStyle(el).display !== 'none' && getComputedStyle(el).opacity !== '0') kids(el, depth)
        return
      }
      if (tag === 'svg') return
      let role = roleOf(el, tag)
      if (!role && getComputedStyle(el).cursor === 'pointer' && el.parentElement && getComputedStyle(el.parentElement).cursor !== 'pointer' && tag !== 'label') role = 'clickable'
      if (ACTIVE.has(role)) {
        flush()
        const nested = (role === 'clickable' || role === 'option' || role === 'treeitem') &&
          !!el.querySelector('a[href],button,input,select,textarea,[role=button],[contenteditable=true]')
        emit(depth, `${role}${nested ? '' : ` ${JSON.stringify(nameOf(el))}`} [ref=${refOf(el)}]${stateOf(el, role)}`)
        if (nested) { kids(el, depth + 1); flush() }
        return
      }
      if (tag === 'iframe') {
        flush()
        let doc = null
        try { doc = el.contentDocument } catch {}
        emit(depth, `iframe ${JSON.stringify(clean(el.title || el.name))} [ref=${refOf(el)}]${doc ? '' : ' (another site: use screenshot and click_at inside it)'}`)
        if (doc?.body) { kids(doc.body, depth + 1); flush() }
        return
      }
      if (tag === 'img' || role === 'img') {
        const alt = nameOf(el)
        if (alt) { flush(); emit(depth, `img ${JSON.stringify(alt)}`) }
        return
      }
      if (/^h[1-6]$/.test(tag)) {
        flush()
        if (el.querySelector('a[href],button')) { emit(depth, `heading level ${tag[1]}`); kids(el, depth + 1); flush() }
        else emit(depth, `heading ${JSON.stringify(clean(el.innerText))} level ${tag[1]}`)
        return
      }
      const region = REGIONS[tag] || (/^(navigation|main|dialog|alertdialog|alert|status|search|menu|tablist|listbox|grid|table)$/.test(role) ? role : '')
      if (region) {
        flush()
        const label = clean(el.getAttribute('aria-label'), 80)
        emit(depth, `${region}${label ? ` ${JSON.stringify(label)}` : ''}:`)
        kids(el, depth + 1)
        flush()
        return
      }
      if (tag === 'br') { text += ' '; return }
      if (tag === 'td' || tag === 'th') { kids(el, depth); text += ' | '; return }
      const block = !/^inline/.test(getComputedStyle(el).display)
      if (block) flush()
      kids(el, depth)
      if (block) flush()
    }
    if (ref) walk(find(ref), 0)
    else if (document.body) kids(document.body, 0)
    flush()
    const s = document.scrollingElement
    const below = s ? Math.max(0, Math.round(s.scrollHeight - s.clientHeight - s.scrollTop)) : 0
    return { snapshot: lines.join('\n'), truncated, scroll: { above: Math.round(s?.scrollTop || 0), below } }
  }

  /** Scrolls an element into view and returns a point where a click really reaches it. */
  const point = (ref, { covered = false } = {}) => {
    const el = find(ref)
    const inView = () => {
      const o = offset(el)
      return [...el.getClientRects()].filter((r) => r.width > 0 && r.height > 0).map((r) => ({
        l: Math.max(0, r.left + o.x), t: Math.max(0, r.top + o.y),
        r: Math.min(innerWidth, r.right + o.x), b: Math.min(innerHeight, r.bottom + o.y),
      })).filter((r) => r.r - r.l > 1 && r.b - r.t > 1)
    }
    const attempt = () => {
      let other = null
      for (const r of inView()) {
        for (const [fx, fy] of [[.5, .5], [.25, .5], [.75, .5], [.5, .2], [.5, .8]]) {
          const x = r.l + (r.r - r.l) * fx, y = r.t + (r.b - r.t) * fy
          const hit = at(x, y)
          if (hit && (within(hit, el) || (hit.closest?.('label') && hit.closest('label').control === el))) return { x, y, name: nameOf(el), select: el.tagName === 'SELECT' }
          other ||= { x, y, hit }
        }
      }
      return other
    }
    let got = attempt()
    if (!got || 'hit' in got) {
      el.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'instant' })
      got = attempt()
    }
    if (!got) {
      const label = el.labels?.[0]
      if (label && visible(label)) return point(refOf(label), { covered })
      throw new Error('NOT_VISIBLE')
    }
    if ('hit' in got) {
      if (!covered) throw new Error(`COVERED:${got.hit ? `${got.hit.tagName.toLowerCase()} ${clean(nameOf(got.hit), 60)}` : '?'}`)
      return { x: got.x, y: got.y, name: nameOf(el) }
    }
    return got
  }

  const focus = (ref, clear) => {
    const el = find(ref)
    const editable = el.isContentEditable || el.tagName === 'TEXTAREA' ||
      (el.tagName === 'INPUT' && !/^(checkbox|radio|file|button|submit|reset|image|range|color|hidden)$/.test(el.type))
    if (!editable) throw new Error('NOT_EDITABLE')
    if (el.disabled || el.readOnly) throw new Error('DISABLED')
    el.scrollIntoView({ block: 'nearest', behavior: 'instant' })
    el.focus()
    if (el.isContentEditable) {
      const s = el.ownerDocument.getSelection()
      s.selectAllChildren(el)
      if (!clear) s.collapseToEnd()
    } else if (clear) el.select()
    else try { el.setSelectionRange(el.value.length, el.value.length) } catch {}
    const r = el.getBoundingClientRect(), o = offset(el)
    return { secret: secret(el), name: nameOf(el), x: r.left + o.x + Math.min(r.width / 2, 60), y: r.top + o.y + r.height / 2 }
  }

  const choose = (ref, value) => {
    const el = find(ref)
    if (el.tagName !== 'SELECT') throw new Error('NOT_SELECT')
    const want = clean(value)
    const options = [...el.options]
    const option = options.find((o) => o.value === String(value)) || options.find((o) => clean(o.label) === want) ||
      options.find((o) => clean(o.label).toLowerCase().includes(want.toLowerCase()) && want)
    if (!option || option.disabled) throw new Error('NO_OPTION')
    el.focus()
    el.selectedIndex = option.index
    el.dispatchEvent(new Event('input', { bubbles: true, composed: true }))
    el.dispatchEvent(new Event('change', { bubbles: true }))
    return { name: nameOf(el), chosen: clean(option.label, 60) }
  }

  /** What is under the user's pointer: the cursor to show, and a dropdown the live picture cannot draw. */
  const probe = (x, y) => {
    const el = at(x, y)
    if (!el) return { cursor: 'default' }
    let cursor = getComputedStyle(el).cursor
    if (cursor === 'auto') {
      const range = !/^(INPUT|TEXTAREA)$/.test(el.tagName) && document.caretRangeFromPoint?.(x, y)
      const box = range && range.startContainer.nodeType === 3 && range.startContainer.parentElement === el
      cursor = el.isContentEditable || /^(TEXTAREA)$/.test(el.tagName) || (el.tagName === 'INPUT' && !INPUTS[el.type]) || box ? 'text' : 'default'
    }
    const select = el.tagName === 'OPTION' || el.tagName === 'OPTGROUP' ? el.closest('select') : el
    if (select.tagName !== 'SELECT' || select.multiple || select.size > 1 || select.disabled) return { cursor }
    const r = select.getBoundingClientRect(), o = offset(select)
    return { cursor, select: {
      ref: refOf(select), index: select.selectedIndex, x: r.left + o.x, y: r.bottom + o.y, width: r.width,
      options: [...select.options].slice(0, 500).map((op) => ({ label: clean(op.label, 100), disabled: op.disabled })),
    } }
  }
  const chooseIndex = (ref, index) => {
    const el = find(ref)
    if (!el.options?.[index] || el.options[index].disabled) return
    el.focus()
    el.selectedIndex = index
    el.dispatchEvent(new Event('input', { bubbles: true, composed: true }))
    el.dispatchEvent(new Event('change', { bubbles: true }))
  }

  /** Resolves once the page has stopped changing. */
  const quiet = (calm, max) => new Promise((resolve) => {
    let timer = setTimeout(done, calm)
    const limit = setTimeout(done, max)
    const seen = new MutationObserver(() => { clearTimeout(timer); timer = setTimeout(done, calm) })
    function done() { clearTimeout(timer); clearTimeout(limit); seen.disconnect(); resolve() }
    seen.observe(document, { subtree: true, childList: true, characterData: true })
  })

  const extract = () => {
    const root = document.querySelector('main, article, [role="main"]') || document.body
    return {
      text: String(root?.innerText || '').replace(/\n{3,}/g, '\n\n').trim().slice(0, 16000),
      links: [...document.querySelectorAll('a[href]')].map((a) => ({ text: clean(a.textContent, 80), href: a.href }))
        .filter((l) => l.text && /^https?:/.test(l.href)).slice(0, 40),
    }
  }
  const selection = () => {
    let el = document.activeElement
    while (el?.shadowRoot?.activeElement) el = el.shadowRoot.activeElement
    if (el && /^(INPUT|TEXTAREA)$/.test(el.tagName)) {
      return el.type === 'password' ? '' : String(el.value || '').slice(el.selectionStart || 0, el.selectionEnd || 0)
    }
    return String(getSelection() || '')
  }
  const rect = (ref) => {
    const el = find(ref)
    el.scrollIntoView({ block: 'nearest', behavior: 'instant' })
    const r = el.getBoundingClientRect(), o = offset(el)
    return { x: r.left + o.x + scrollX, y: r.top + o.y + scrollY, width: r.width, height: r.height }
  }
  const has = (text) => !!document.body && document.body.innerText.includes(text)
  const scrollTo = (ref) => { find(ref).scrollIntoView({ block: 'center', behavior: 'instant' }) }

  // Phones shrink pages that are not made for them. Chrome takes input in the page's own pixels (x, y);
  // pictures and pointers on them are in screen pixels (sx, sy).
  const both = (p) => {
    const v = visualViewport
    const x = p.x - v.offsetLeft, y = p.y - v.offsetTop
    return { ...p, x, y, sx: x * v.scale, sy: y * v.scale }
  }
  const probeScreen = (sx, sy) => {
    const v = visualViewport
    const at = { x: sx / v.scale, y: sy / v.scale }
    const out = { ...probe(at.x + v.offsetLeft, at.y + v.offsetTop), ...at }
    if (out.select) {
      const p = both(out.select)
      out.select = { ...out.select, x: p.sx, y: p.sy, width: out.select.width * v.scale }
    }
    return out
  }

  return { snapshot, point: (...a) => both(point(...a)), focus: (...a) => both(focus(...a)), choose, chooseIndex, probe: probeScreen, quiet, extract, selection, rect, has, scrollTo, find }
}
