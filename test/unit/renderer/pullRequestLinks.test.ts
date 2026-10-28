import { afterEach, describe, expect, it, vi } from 'vitest'
import { LINK_ROUTER_SCRIPT, opensOutside } from '../../../src/shared/pullRequestLinks.ts'

const PR = 'https://github.com/owner/repo/pull/12'

describe('opensOutside', () => {
  it('keeps the pull request’s own tabs, anchors and commits', () => {
    for (const target of [PR, `${PR}/files`, `${PR}/commits/abc123`, `${PR}#issuecomment-1`, '#top', '/owner/repo/pull/12/checks?x=1']) {
      expect(opensOutside(target, `${PR}/files`), target).toBe(false)
    }
  })

  it('sends everything else on the web out', () => {
    for (const target of [
      'https://github.com/owner/repo/pull/13',
      'https://github.com/owner/repo/pull/123',
      'https://github.com/owner/repo/actions/runs/1',
      '/owner/repo/blob/main/README.md',
      'https://example.com/',
      'http://github.com/owner/repo/pull/12',
    ]) {
      expect(opensOutside(target, PR), target).toBe(true)
    }
  })

  it('leaves non-web schemes and unparseable pages to the guest’s own guard', () => {
    expect(opensOutside('mailto:a@b.test', PR)).toBe(false)
    expect(opensOutside('javascript:void(0)', PR)).toBe(false)
    expect(opensOutside('https://example.com/', 'not a url')).toBe(false)
  })

  it('keeps every link in the pane on a page that is not a pull request, so a sign-in can finish', () => {
    const page = 'https://ghe.example.com/sessions/two-factor/webauthn'
    for (const target of ['#main', '/signup', '/sessions/two-factor/app', 'https://idp.example.com/sso?x=1']) {
      expect(opensOutside(target, page), target).toBe(false)
    }
  })
})

describe('LINK_ROUTER_SCRIPT', () => {
  afterEach(() => {
    document.body.replaceChildren()
    vi.restoreAllMocks()
  })

  it('runs as source, opens once even when injected twice, opens an outside link instead of following it, and leaves the PR’s own links alone', () => {
    ;(window as unknown as { happyDOM: { setURL(url: string): void } }).happyDOM.setURL(PR)
    const open = vi.spyOn(window, 'open').mockReturnValue(null)
    new Function(LINK_ROUTER_SCRIPT)()
    // A second injection into the same document, as a navigation race can cause, must not open twice.
    new Function(LINK_ROUTER_SCRIPT)()
    const outside = Object.assign(document.createElement('a'), { href: 'https://example.com/x' })
    const inside = Object.assign(document.createElement('a'), { href: `${PR}/files` })
    const icon = document.createElement('span')
    outside.append(icon)
    document.body.append(outside, inside)

    const page = vi.fn()
    document.addEventListener('click', page)
    const click = (target: Element): MouseEvent => {
      const event = new MouseEvent('click', { bubbles: true, cancelable: true, button: 0 })
      target.dispatchEvent(event)
      return event
    }

    expect(click(icon).defaultPrevented).toBe(true)
    expect(open).toHaveBeenCalledWith('https://example.com/x')
    expect(page).not.toHaveBeenCalled()

    expect(click(inside).defaultPrevented).toBe(false)
    expect(open).toHaveBeenCalledTimes(1)
    expect(page).toHaveBeenCalledTimes(1)
  })
})
