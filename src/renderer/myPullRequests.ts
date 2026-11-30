import { copyToClipboard } from './clipboard.ts'
import { h, onEnterOrSpace, type View } from './dom.ts'
import { openContextMenu } from './fileTreeMenu.ts'
import type { PullRequestMapSource } from './pullRequestMaps.ts'
import { pullRequestWorktreeName } from './pullRequestsPane.ts'
import { formatRelative } from './relativeTime.ts'
import {
  MY_PULL_REQUESTS_SECTIONS,
  sectionBrowseURL,
  sectionLimit,
  type MyPullRequest,
  type MyPullRequestsList,
  type MyPullRequestsSection,
  type MyPullRequestsSort,
  type MyPullRequestsQuery,
} from '../shared/myPullRequests.ts'
import type { GithubReadResult } from '../shared/githubCliResult.ts'

const TITLES: Readonly<Record<MyPullRequestsSection, string>> = {
  created: 'Created by me',
  review: 'Needs a review',
  team: "Needs your team's review",
  closed: 'Recently closed or merged',
}

const EMPTY: Readonly<Record<MyPullRequestsSection, string>> = {
  created: 'You have no open pull requests.',
  review: 'Nobody asked you for a review.',
  team: 'No team you are in was asked for a review.',
  closed: 'No pull requests you were involved in were closed or merged.',
}

const REVIEW_LABELS = {
  APPROVED: 'Approved',
  CHANGES_REQUESTED: 'Changes requested',
} as const

/** A run of checkbox clicks becomes one read: each read is four `gh` calls, and stale ones are not cancelled. */
export const OWNER_FILTER_DELAY_MS = 400

const relative = new Intl.RelativeTimeFormat('en', { numeric: 'auto' })

export function ago(iso: string, now = Date.now()): string {
  return formatRelative((Date.parse(iso) - now) / 1000, relative)
}

function stateIcon(pullRequest: MyPullRequest): string {
  if (pullRequest.state === 'MERGED') return 'git-merge my-pulls-row__icon--merged'
  if (pullRequest.state === 'CLOSED') return 'git-pull-request-closed my-pulls-row__icon--closed'
  return pullRequest.isDraft ? 'git-pull-request-draft my-pulls-row__icon--draft' : 'git-pull-request my-pulls-row__icon--open'
}

/** When it last moved. */
function lastMoved(pullRequest: MyPullRequest, now: number): string {
  return pullRequest.state === 'MERGED' && pullRequest.closedAt !== null
    ? `Merged ${ago(pullRequest.closedAt, now)}`
    : pullRequest.state === 'CLOSED' && pullRequest.closedAt !== null
      ? `Closed ${ago(pullRequest.closedAt, now)}`
      : `Updated ${ago(pullRequest.updatedAt, now)}`
}

/** Why it is on this list, if the section does not already say. */
function listReason(pullRequest: MyPullRequest, section: MyPullRequestsSection): string | null {
  if (section === 'review') return 'Review requested from you'
  if (section === 'team' && pullRequest.teams.length > 0) return `Review requested from ${pullRequest.teams.join(', ')}`
  return null
}

/** The meta text in one line: where it lives, who wrote it, when it last moved, and why it is on this list. */
export function metaLine(pullRequest: MyPullRequest, section: MyPullRequestsSection, now = Date.now()): string {
  return [`${pullRequest.repository}#${pullRequest.number}`, pullRequest.author, lastMoved(pullRequest, now), listReason(pullRequest, section)]
    .filter((part) => part !== null)
    .join(' • ')
}

/**
 * Decoration: `alt=""`, since the text beside it names the same thing. A failed load removes it.
 * `no-referrer`, as the sidebar's logos: the avatar host has no business knowing who asked.
 */
function avatar(url: string | null, round: boolean, block = 'my-pulls-row__avatar'): HTMLElement | null {
  if (url === null) return null
  const img = h('img', {
    class: `${block}${round ? ` ${block}--round` : ''}`,
    src: url,
    alt: '',
    loading: 'lazy',
    referrerpolicy: 'no-referrer',
    onError: () => img.remove(),
  })
  return img
}

function metaRow(pullRequest: MyPullRequest, section: MyPullRequestsSection): HTMLElement {
  const now = Date.now()
  const parts: Array<HTMLElement | string> = [
    h('span', {}, avatar(pullRequest.ownerAvatar, pullRequest.ownerIsUser), `${pullRequest.repository}#${pullRequest.number}`),
  ]
  if (pullRequest.author !== null) {
    parts.push(h('span', {}, avatar(pullRequest.authorAvatar, true), pullRequest.author))
  }
  parts.push(lastMoved(pullRequest, now))
  return h(
    'div',
    { class: 'my-pulls-row__meta', title: `${metaLine(pullRequest, section, now)}\n${pullRequest.url}` },
    ...parts.flatMap((part, index) => (index === 0 ? [part] : [' • ', part])),
  )
}

/** The reason gets its own line: a long team list would push it past the meta line's ellipsis. */
function reasonRow(pullRequest: MyPullRequest, section: MyPullRequestsSection): HTMLElement | null {
  const reason = listReason(pullRequest, section)
  return reason === null ? null : h('div', { class: 'my-pulls-row__meta my-pulls-row__reason', title: reason }, reason)
}

/** The workspace pull requests pane's menu. The worktree items need an open pull request and a workspace that holds its repository. */
function showMenu(event: MouseEvent, pullRequest: MyPullRequest, workspaceID: string | null, onRefusal: (message: string) => void): void {
  const create = (background: boolean, start: boolean): void => {
    if (workspaceID === null) return
    const source = { kind: 'pullRequest', pullRequest: { number: pullRequest.number, worktreeName: pullRequestWorktreeName(pullRequest) } } as const
    void window.steward.worktrees.create(workspaceID, source, '', background, start).then((refusal) => {
      if (refusal !== null) onRefusal(refusal)
    })
  }
  // A merged pull request's head branch is often gone, and there is nothing left to review.
  const noWorktree = workspaceID === null || pullRequest.state !== 'OPEN'
  openContextMenu(event, [
    { label: 'Open in Browser', run: () => window.steward.external.openURL(pullRequest.url) },
    'separator',
    { label: 'Copy URL', run: () => copyToClipboard(pullRequest.url) },
    { label: 'Copy ID', run: () => copyToClipboard(`#${pullRequest.number}`) },
    'separator',
    { label: 'Open in New Worktree', disabled: noWorktree, run: () => create(false, false) },
    { label: 'Open in New Worktree in Background', disabled: noWorktree, run: () => create(true, false) },
    { label: 'Review in New Worktree', disabled: noWorktree, run: () => create(true, true) },
  ])
}

interface RowContext {
  readonly section: MyPullRequestsSection
  readonly workspaceID: string | null
  /** The live worktree that already has this pull request's branch, if any. */
  readonly worktreeID: string | null
  readonly onRefusal: (message: string) => void
  readonly onOpenWorktree: (worktreeID: string) => void
}

function row(pullRequest: MyPullRequest, context: RowContext): HTMLElement {
  const { section } = context
  const open = (): void => window.steward.external.openURL(pullRequest.url)
  const checks = pullRequest.checks
  const decision = pullRequest.reviewDecision
  const review = decision === null ? null : `${REVIEW_LABELS[decision]} by ${pullRequest.reviewers.join(', ')}`
  const checkIcon = checks === null ? null : checks.state === 'success' ? 'check' : checks.state === 'failure' ? 'close' : 'circle-filled'
  const { worktreeID } = context
  return h(
    'div',
    { class: 'my-pulls-row', role: 'link', tabindex: 0, title: pullRequest.url,
      onClick: open,
      onKeydown: onEnterOrSpace(open),
      onContextmenu: (event: Event) => {
        if (event instanceof MouseEvent) showMenu(event, pullRequest, context.workspaceID, context.onRefusal)
      },
    },
    h('i', { class: `codicon codicon-${stateIcon(pullRequest)} my-pulls-row__icon` }),
    h(
      'div',
      { class: 'my-pulls-row__text' },
      h(
        'div',
        { class: 'my-pulls-row__title-line' },
        h('div', { class: 'my-pulls-row__title', role: 'heading', 'aria-level': '3' }, pullRequest.title),
        worktreeID === null
          ? null
          : h(
              'button',
              {
                type: 'button',
                class: 'remote-list-chip remote-list-chip--neutral my-pulls-row__worktree-chip',
                title: 'Open the worktree',
                'aria-label': 'Open the worktree',
                // The row's click opens the pull request in the browser.
                onClick: (event: Event) => {
                  event.stopPropagation()
                  context.onOpenWorktree(worktreeID)
                },
              },
              'Worktree',
            ),
      ),
      metaRow(pullRequest, section),
      reasonRow(pullRequest, section),
    ),
    h(
      'div',
      { class: 'my-pulls-row__review' },
      review === null ? null : h('span', { class: `my-pulls-row__decision my-pulls-row__decision--${decision!.toLowerCase()}`, title: review }, review),
    ),
    h(
      'div',
      { class: 'my-pulls-row__checks', title: checks === null ? '' : `${checks.passed} of ${checks.total} checks passed` },
      checks === null
        ? null
        : h('i', { class: `codicon codicon-${checkIcon} my-pulls-row__checks-icon--${checks.state}` }),
      checks === null ? null : `${checks.passed}/${checks.total}`,
    ),
  )
}

/** The Pull Requests screen. It covers the workspace columns, as Home does. */
export class MyPullRequestsView implements View {
  readonly el: HTMLElement
  private readonly body = h('div', { class: 'my-pulls__body' })
  private readonly status = h('p', { class: 'my-pulls__status', role: 'status' }, 'Loading…')
  private readonly owners = h('div', { class: 'my-pulls__owners', role: 'group', 'aria-label': 'Repository owners', hidden: true })
  private query: { created: MyPullRequestsSort; review: MyPullRequestsSort; excludedOwners: readonly string[] } = {
    created: 'updated',
    review: 'updated',
    excludedOwners: [],
  }
  /** Each section's last answer, with the query it was read with. */
  private readonly shown: Partial<Record<MyPullRequestsSection, { read: GithubReadResult<MyPullRequestsList>; query: MyPullRequestsQuery }>> = {}
  /** Every owner an answer named, so an unchecked one keeps its checkbox after its pull requests are gone. */
  private readonly knownOwners = new Map<string, { readonly logo: string | null; readonly isUser: boolean }>()
  private shownOwners = '[]'
  private ownerFilterTimer: ReturnType<typeof setTimeout> | undefined
  /** Reads started by a checkbox. A one-section read that overlaps one could leave the sections on different filters. */
  private filterReadsInFlight = 0
  private repoWorkspaces: Readonly<Record<string, string>> = {}
  /** Per section, so a sort change that reloads one section does not throw away another's answer. */
  private readonly sequences: Record<MyPullRequestsSection, number> = { created: 0, review: 0, team: 0, closed: 0 }
  private mapSequence = 0
  private readonly disposeOnRefresh: () => void

  private readonly disposeOnWorktrees: () => void
  /** The URL-to-worktree pairs the rows were last drawn with. */
  private shownWorktrees = '[]'

  constructor(
    private readonly onWorktreeRefusal: (message: string) => void = () => undefined,
    private readonly worktrees: PullRequestMapSource | null = null,
    private readonly onOpenWorktree: (worktreeID: string) => void = () => undefined,
  ) {
    this.el = h(
      'div',
      { class: 'my-pulls', role: 'region', 'aria-label': 'Pull Requests', hidden: true },
      h('div', { class: 'my-pulls__content' }, h('h1', { class: 'home-view__title' }, 'Pull Requests'), this.owners, this.status, this.body),
    )
    this.disposeOnRefresh = window.steward.remoteLists.onRefresh(() => {
      if (!this.el.hidden) this.show()
    })
    // The map changes with any detected pull request's title or state; a redraw drops keyboard focus.
    this.disposeOnWorktrees =
      worktrees?.subscribe(() => {
        if (JSON.stringify([...this.worktreeIDs()]) !== this.shownWorktrees) this.render()
      }) ?? (() => undefined)
  }

  /** Reads every section again each time it comes up. */
  show(): void {
    this.loadWorkspaceMap()
    this.load(MY_PULL_REQUESTS_SECTIONS)
  }

  /** Not awaited by the lists: a workspace on a dead mount can hold `git` for its whole timeout. */
  private loadWorkspaceMap(): void {
    const ticket = ++this.mapSequence
    void window.steward.myPullRequests.repoWorkspaces().then(
      (map) => {
        if (ticket !== this.mapSequence) return
        this.repoWorkspaces = map
        this.render()
      },
      () => undefined,
    )
  }

  private load(sections: readonly MyPullRequestsSection[], asFilterChange = false): void {
    const query: MyPullRequestsQuery = { ...this.query }
    // A refresh during the wait reads the new filter, so it stands in for the waiting read.
    const filterChange = asFilterChange || this.ownerFilterTimer !== undefined
    clearTimeout(this.ownerFilterTimer)
    this.ownerFilterTimer = undefined
    const tickets = sections.map((section) => [section, ++this.sequences[section]] as const)
    if (filterChange) this.filterReadsInFlight++
    if (!this.anyShown()) {
      this.status.textContent = 'Loading…'
      this.status.hidden = false
    }
    void window.steward.myPullRequests.read(query, sections).then(
      (result) => {
        if (filterChange) this.filterReadsInFlight--
        for (const [section, ticket] of tickets) {
          const read = result[section]
          if (read === undefined || ticket !== this.sequences[section]) continue
          this.shown[section] = { read, query }
          if (read.status === 'ok') for (const pullRequest of read.value.items) this.rememberOwner(pullRequest)
        }
        this.status.hidden = this.anyShown()
        this.render()
      },
      () => {
        if (filterChange) this.filterReadsInFlight--
        if (!tickets.some(([section, ticket]) => ticket === this.sequences[section])) return
        // A failed change puts the picker and the checkboxes back on what the list still shows.
        for (const [section, ticket] of tickets) {
          const shown = this.shown[section]
          if (ticket !== this.sequences[section] || shown === undefined) continue
          if (section === 'created' || section === 'review') this.query[section] = shown.query[section]
          // A click still in its wait is applied, or reverted, by its own read.
          if (this.ownerFilterTimer === undefined) this.query.excludedOwners = shown.query.excludedOwners
        }
        if (this.anyShown()) {
          this.render()
          return
        }
        this.status.textContent = "Couldn't read your pull requests."
        this.status.hidden = false
      },
    )
  }

  /** A later answer can bring the logo that an earlier one lacked, but never takes one away. */
  private rememberOwner(pullRequest: MyPullRequest): void {
    const owner = pullRequest.repository.split('/')[0]!
    if ((this.knownOwners.get(owner)?.logo ?? null) !== null) return
    this.knownOwners.set(owner, { logo: pullRequest.ownerAvatar, isUser: pullRequest.ownerIsUser })
  }

  private anyShown(): boolean {
    return MY_PULL_REQUESTS_SECTIONS.some((section) => this.shown[section] !== undefined)
  }

  /** The first worktree per pull request URL, by URL because the map spans every repository. */
  private worktreeIDs(): Map<string, string> {
    const ids = new Map<string, string>()
    for (const [id, pullRequest] of Object.entries(this.worktrees?.value ?? {})) {
      if (!ids.has(pullRequest.url)) ids.set(pullRequest.url, id)
    }
    return ids
  }

  /** Rebuilt only when an owner or a logo is added, and then the focused checkbox gets its focus back. */
  private renderOwners(): void {
    const owners = [...this.knownOwners].sort(([a], [b]) => a.localeCompare(b, undefined, { sensitivity: 'base' }))
    const key = JSON.stringify(owners)
    if (key !== this.shownOwners) {
      this.shownOwners = key
      const active = document.activeElement
      const focused = active instanceof HTMLInputElement && this.owners.contains(active) ? active.value : null
      this.owners.replaceChildren(
        ...owners.map(([owner, { logo, isUser }]) =>
          h(
            'label',
            { class: 'my-pulls__owner' },
            h('input', {
              type: 'checkbox',
              value: owner,
              onChange: (event: Event) => {
                const others = this.query.excludedOwners.filter((excluded) => excluded !== owner)
                this.query.excludedOwners = (event.target as HTMLInputElement).checked ? others : [...others, owner]
                clearTimeout(this.ownerFilterTimer)
                this.ownerFilterTimer = setTimeout(() => this.load(MY_PULL_REQUESTS_SECTIONS, true), OWNER_FILTER_DELAY_MS)
              },
            }),
            avatar(logo, isUser, 'my-pulls__owner-logo'),
            h('span', { class: 'my-pulls__owner-name' }, owner),
          ),
        ),
      )
      if (focused !== null) {
        for (const input of this.owners.querySelectorAll('input')) if (input.value === focused) input.focus()
      }
    }
    this.owners.hidden = owners.length === 0
    for (const input of this.owners.querySelectorAll('input')) input.checked = !this.query.excludedOwners.includes(input.value)
  }

  private render(): void {
    this.renderOwners()
    const worktreeIDs = this.worktreeIDs()
    this.shownWorktrees = JSON.stringify([...worktreeIDs])
    this.body.replaceChildren(
      ...MY_PULL_REQUESTS_SECTIONS.flatMap((section) => {
        const shown = this.shown[section]
        return shown === undefined ? [] : [this.section(section, shown.read, shown.query, worktreeIDs)]
      }),
    )
  }

  private section(
    section: MyPullRequestsSection,
    read: GithubReadResult<MyPullRequestsList>,
    query: MyPullRequestsQuery,
    worktreeIDs: ReadonlyMap<string, string>,
  ): HTMLElement {
    const items = read.status === 'ok' ? read.value.items : []
    const total = read.status === 'ok' ? read.value.total : 0
    const sortable = section === 'created' || section === 'review' ? section : null
    const sortPicker =
      sortable === null
        ? null
        : h(
            'select',
            {
              class: 'my-pulls-section__sort',
              'aria-label': `Order ${TITLES[section]} by`,
              onChange: (event: Event) => {
                this.query[sortable] = (event.target as HTMLSelectElement).value === 'created' ? 'created' : 'updated'
                const filterPending = this.ownerFilterTimer !== undefined || this.filterReadsInFlight > 0
                this.load(filterPending ? MY_PULL_REQUESTS_SECTIONS : [sortable], filterPending)
              },
            },
            h('option', { value: 'updated', selected: this.query[sortable] === 'updated' }, 'Updated'),
            h('option', { value: 'created', selected: this.query[sortable] === 'created' }, 'Created'),
          )
    const more =
      total > sectionLimit(section)
        ? h(
            'button',
            {
              type: 'button',
              class: 'panel-button my-pulls-section__more',
              onClick: () => window.steward.external.openURL(sectionBrowseURL(section, query)),
            },
            `${total - items.length} more on GitHub`,
          )
        : null
    return h(
      'section',
      { class: 'my-pulls-section', 'data-section': section },
      h(
        'div',
        { class: 'my-pulls-section__header' },
        h('h2', { class: 'home-view__heading my-pulls-section__title' }, read.status === 'ok' ? `${TITLES[section]} (${total})` : TITLES[section]),
        sortPicker,
      ),
      read.status === 'unavailable'
        ? h('p', { class: 'my-pulls-section__empty' }, read.message)
        : items.length === 0
        ? h('p', { class: 'my-pulls-section__empty' }, EMPTY[section])
        : h('div', { class: 'my-pulls-section__rows' }, ...items.map((pullRequest) =>
              row(pullRequest, {
                section,
                workspaceID: this.repoWorkspaces[pullRequest.repository.toLowerCase()] ?? null,
                worktreeID: worktreeIDs.get(pullRequest.url) ?? null,
                onRefusal: this.onWorktreeRefusal,
                onOpenWorktree: this.onOpenWorktree,
              }),
            )),
      more,
    )
  }

  dispose(): void {
    clearTimeout(this.ownerFilterTimer)
    this.disposeOnRefresh()
    this.disposeOnWorktrees()
    this.el.remove()
  }
}
