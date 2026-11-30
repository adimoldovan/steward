import { describe, expect, it } from 'vitest'
import { getByLabel, getByRole, getByText, nameOf, queryAllByText, queryByRole, roleOf } from '../helpers/query.ts'

function fixture(html: string): HTMLElement {
  const root = document.createElement('div')
  root.innerHTML = html
  return root
}

describe('the query helper', () => {
  it('reads explicit and implicit roles', () => {
    const root = fixture('<button>Go</button><div role="tab">A</div><a href="#">L</a><a>no href</a><img alt="">')
    expect([...root.children].map(roleOf)).toEqual(['button', 'tab', 'link', null, 'presentation'])
  })

  it('names an element by label, then alt, then text, then title', () => {
    const root = fixture(
      '<button aria-label="Close"><i></i></button><span id="l">Name</span><input aria-labelledby="l"><img alt="Logo"><b> a  b </b><i title="Tip"></i>',
    )
    expect([...root.children].map(nameOf)).toEqual(['Close', 'Name', 'Name', 'Logo', 'a b', 'Tip'])
  })

  it('throws when nothing matches or when more than one does', () => {
    const root = fixture('<button>One</button><button>Two</button>')
    expect(getByRole(root, 'button', { name: 'One' }).textContent).toBe('One')
    expect(() => getByRole(root, 'button')).toThrow('Found 2')
    expect(() => getByRole(root, 'button', { name: 'Three' })).toThrow('Found no element')
    expect(queryByRole(root, 'button', { name: 'Three' })).toBeNull()
  })

  it('matches a string whole and a RegExp in part', () => {
    const root = fixture('<button>Save all</button>')
    expect(queryByRole(root, 'button', { name: 'Save' })).toBeNull()
    expect(getByRole(root, 'button', { name: /^Save/ }).textContent).toBe('Save all')
  })

  it('finds a form control by its wrapping label', () => {
    const root = fixture('<label>Name <input></label>')
    expect(getByLabel(root, 'Name').tagName).toBe('INPUT')
  })

  it('returns the deepest element whose text matches, not its wrappers', () => {
    const root = fixture('<div><p><span>Hello</span></p></div>')
    expect(getByText(root, 'Hello').tagName).toBe('SPAN')
    expect(queryAllByText(root, /Hell/)).toHaveLength(1)
  })
})
