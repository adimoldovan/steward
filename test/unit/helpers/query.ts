/**
 * Finds elements the way a user or a screen reader does: by role, label or visible text.
 * A small stand-in for Testing Library, which the dependency budget does not allow.
 *
 * Unlike Testing Library and Playwright, hidden elements are included: check `.hidden` where it matters.
 *
 * `get*` throws on no match or on more than one; `query*` returns `null` on no match;
 * `*All*` returns every match. A string matches the whole normalized text; a RegExp matches any part.
 */

type Match = string | RegExp

const normalize = (text: string): string => text.replace(/\s+/g, ' ').trim()

function matches(text: string | null, match: Match): boolean {
  if (text === null) return false
  const value = normalize(text)
  return typeof match === 'string' ? value === match : match.test(value)
}

const INPUT_ROLE: Record<string, string> = {
  button: 'button',
  submit: 'button',
  reset: 'button',
  checkbox: 'checkbox',
  radio: 'radio',
  range: 'slider',
  search: 'searchbox',
}

export function roleOf(el: Element): string | null {
  const explicit = el.getAttribute('role')
  if (explicit) return explicit.split(' ')[0] ?? null
  switch (el.tagName) {
    case 'BUTTON':
      return 'button'
    case 'A':
      return el.hasAttribute('href') ? 'link' : null
    case 'INPUT': {
      const type = (el as HTMLInputElement).type
      if (type === 'password' || type === 'hidden') return null
      return INPUT_ROLE[type] ?? 'textbox'
    }
    case 'TEXTAREA':
      return 'textbox'
    case 'SELECT':
      return 'combobox'
    case 'OPTION':
      return 'option'
    case 'UL':
    case 'OL':
      return 'list'
    case 'LI':
      return 'listitem'
    case 'DIALOG':
      return 'dialog'
    case 'IMG':
      return el.getAttribute('alt') === '' ? 'presentation' : 'img'
    case 'NAV':
      return 'navigation'
    case 'TABLE':
      return 'table'
    case 'TR':
      return 'row'
    case 'TD':
      return 'cell'
    case 'TH':
      return 'columnheader'
    case 'H1':
    case 'H2':
    case 'H3':
    case 'H4':
    case 'H5':
    case 'H6':
      return 'heading'
    default:
      return null
  }
}

// Not `querySelector('#…')`: happy-dom misreads an escaped id that starts with a digit, such as a UUID.
const byID = (root: ParentNode, id: string): Element | undefined => [...root.querySelectorAll('[id]')].find((el) => el.id === id)

function labelText(el: Element): string | null {
  const ariaLabel = el.getAttribute('aria-label')
  if (ariaLabel) return ariaLabel
  // The root node, not the document: most unit tests build a view without attaching it.
  const root = el.getRootNode() as ParentNode
  const labelledBy = el.getAttribute('aria-labelledby')
  if (labelledBy) {
    return labelledBy
      .split(/\s+/)
      .filter(Boolean)
      .map((id) => {
        const ref = byID(root, id)
        return ref?.getAttribute('aria-label') || (ref?.textContent ?? '')
      })
      .join(' ')
  }
  if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement || el instanceof HTMLSelectElement) {
    const label = el.closest('label') ?? (el.id ? [...root.querySelectorAll('label')].find((label) => label.htmlFor === el.id) : null)
    if (label) return label.textContent
  }
  return null
}

/** The accessible name, in the order a screen reader looks: label, alt, text, then title. */
export function nameOf(el: Element): string {
  const label = labelText(el)
  if (label) return normalize(label)
  const alt = el.getAttribute('alt')
  if (alt) return normalize(alt)
  const text = normalize(el.textContent ?? '')
  if (text) return text
  return normalize(el.getAttribute('title') ?? '')
}

/** The raw text of the elements that `aria-describedby` names, such as an alert dialog's message. Not normalized: messages keep their line breaks. */
export function descriptionOf(el: Element): string {
  const root = el.getRootNode() as ParentNode
  return (el.getAttribute('aria-describedby') ?? '')
    .split(/\s+/)
    .filter(Boolean)
    .map((id) => byID(root, id)?.textContent ?? '')
    .join(' ')
}

function single<T extends Element>(found: T[], what: string): T | null {
  if (found.length > 1) throw new Error(`Found ${String(found.length)} elements ${what}; expected one`)
  return found[0] ?? null
}

function required<T extends Element>(found: T | null, what: string): T {
  if (found === null) throw new Error(`Found no element ${what}`)
  return found
}

const describe = (kind: string, match: Match | undefined, name?: Match): string =>
  `with ${kind} ${String(match)}${name === undefined ? '' : ` and name ${String(name)}`}`

export function queryAllByRole(root: ParentNode, role: string, options: { name?: Match } = {}): HTMLElement[] {
  return [...root.querySelectorAll<HTMLElement>('*')].filter(
    (el) => roleOf(el) === role && (options.name === undefined || matches(nameOf(el), options.name)),
  )
}

export function queryByRole(root: ParentNode, role: string, options: { name?: Match } = {}): HTMLElement | null {
  return single(queryAllByRole(root, role, options), describe('role', role, options.name))
}

export function getByRole(root: ParentNode, role: string, options: { name?: Match } = {}): HTMLElement {
  return required(queryByRole(root, role, options), describe('role', role, options.name))
}

export function getAllByRole(root: ParentNode, role: string, options: { name?: Match } = {}): HTMLElement[] {
  const found = queryAllByRole(root, role, options)
  if (found.length === 0) throw new Error(`Found no element ${describe('role', role, options.name)}`)
  return found
}

export function queryAllByLabel(root: ParentNode, label: Match): HTMLElement[] {
  return [...root.querySelectorAll<HTMLElement>('*')].filter((el) => matches(labelText(el), label))
}

export function queryByLabel(root: ParentNode, label: Match): HTMLElement | null {
  return single(queryAllByLabel(root, label), describe('label', label))
}

export function getByLabel(root: ParentNode, label: Match): HTMLElement {
  return required(queryByLabel(root, label), describe('label', label))
}

/** The deepest elements whose text matches: a parent that only wraps the match is not one. */
export function queryAllByText(root: ParentNode, text: Match): HTMLElement[] {
  const hits = [...root.querySelectorAll<HTMLElement>('*')].filter(
    (el) => el.tagName !== 'SCRIPT' && el.tagName !== 'STYLE' && matches(el.textContent, text),
  )
  return hits.filter((el) => !hits.some((other) => other !== el && el.contains(other)))
}

export function queryByText(root: ParentNode, text: Match): HTMLElement | null {
  return single(queryAllByText(root, text), describe('text', text))
}

export function getByText(root: ParentNode, text: Match): HTMLElement {
  return required(queryByText(root, text), describe('text', text))
}

export function getAllByText(root: ParentNode, text: Match): HTMLElement[] {
  const found = queryAllByText(root, text)
  if (found.length === 0) throw new Error(`Found no element ${describe('text', text)}`)
  return found
}
