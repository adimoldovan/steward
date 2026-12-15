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
  review: 'Needs my review',
  team: 'My teams',
  closed: 'Recently closed',
}

/** The tabs' order: what waits on you first. */
const TAB_ORDER: readonly MyPullRequestsSection[] = ['review', 'created', 'team', 'closed']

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
function avatar(url: string | null, round: boolean, block: string): HTMLElement | null {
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

/** Where it lives and who wrote it. When it last moved has its own column. */
function metaRow(pullRequest: MyPullRequest, section: MyPullRequestsSection): HTMLElement {
  const where = h('span', { class: 'my-pulls-row__repo' }, `${pullRequest.repository}#${pullRequest.number}`)
  return h(
    'div',
    { class: 'my-pulls-row__meta', title: `${metaLine(pullRequest, section)}\n${pullRequest.url}` },
    where,
    pullRequest.author === null ? null : ` • ${pullRequest.author}`,
  )
}

/** The author's picture, or their initials while there is none or it fails to load. */
function authorAvatar(pullRequest: MyPullRequest): HTMLElement {
  const initials = h('span', { class: 'my-pulls-row__initials', 'aria-hidden': 'true' }, (pullRequest.author ?? '').slice(0, 2).toUpperCase())
  if (pullRequest.authorAvatar === null) return initials
  const picture = h('img', {
    class: 'my-pulls-row__avatar',
    src: pullRequest.authorAvatar,
    alt: '',
    loading: 'lazy',
    referrerpolicy: 'no-referrer',
    onError: () => picture.replaceWith(initials),
  })
  return picture
}

/** "yesterday" for an open one, since the column is headed Updated; merged and closed say which. */
function movedCell(pullRequest: MyPullRequest, now: number): string {
  return pullRequest.state === 'OPEN' ? ago(pullRequest.updatedAt, now) : lastMoved(pullRequest, now)
}

/** The reason gets its own line: a long team list would push it past the meta line's ellipsis. */
function reasonRow(pullRequest: MyPullRequest, section: MyPullRequestsSection): HTMLElement | null {
  const reason = listReason(pullRequest, section)
  return reason === null ? null : h('div', { class: 'my-pulls-row__meta my-pulls-row__reason', title: reason }, reason)
}

/** Resolves once the worktree is made or refused. */
function createWorktree(pullRequest: MyPullRequest, workspaceID: string, onRefusal: (message: string) => void, background: boolean, start: boolean): Promise<void> {
  const { number, repository } = pullRequest
  const source = { kind: 'pullRequest', pullRequest: { number, worktreeName: pullRequestWorktreeName(pullRequest), repository } } as const
  return window.steward.worktrees.create(workspaceID, source, '', background, start).then((refusal) => {
    if (refusal !== null) onRefusal(refusal)
  })
}

/** A merged pull request's head branch is often gone, and there is nothing left to review. */
function canMakeWorktree(pullRequest: MyPullRequest, workspaceID: string | null): boolean {
  return workspaceID !== null && pullRequest.state === 'OPEN'
}

/** The worktree items need an open pull request and a workspace that holds its repository. */
function showMenu(event: MouseEvent, pullRequest: MyPullRequest, context: RowContext): void {
  const create = (background: boolean, start: boolean): void => context.onCreate(background, start)
  const noWorktree = !canMakeWorktree(pullRequest, context.workspaceID) || context.creating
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
  /** A worktree for this pull request is being made. */
  readonly creating: boolean
  readonly onCreate: (background: boolean, start: boolean) => void
  readonly onOpenWorktree: (worktreeID: string) => void
}

/** The last column: go to the worktree that has the branch, or make one and start a review. */
function worktreeCell(pullRequest: MyPullRequest, context: RowContext): HTMLElement | null {
  const button = (label: string, run: () => void): HTMLElement =>
    h(
      'button',
      {
        type: 'button',
        class: 'my-pulls-row__action',
        // The row's click opens the pull request in the browser.
        onClick: (event: Event) => {
          event.stopPropagation()
          run()
        },
      },
      label,
    )
  const { worktreeID } = context
  if (worktreeID !== null) return button('Open worktree', () => context.onOpenWorktree(worktreeID))
  if (!canMakeWorktree(pullRequest, context.workspaceID)) return null
  if (context.creating) {
    return h(
      'button',
      { type: 'button', class: 'my-pulls-row__action', disabled: true, 'aria-busy': 'true' },
      h('i', { class: 'codicon codicon-loading codicon-modifier-spin', 'aria-hidden': 'true' }),
      ' Creating…',
    )
  }
  return button('Review in worktree', () => context.onCreate(true, true))
}

function row(pullRequest: MyPullRequest, context: RowContext, now: number): HTMLElement {
  const { section } = context
  const open = (): void => window.steward.external.openURL(pullRequest.url)
  const checks = pullRequest.checks
  const decision = pullRequest.reviewDecision
  const review = decision === null ? null : `${REVIEW_LABELS[decision]} by ${pullRequest.reviewers.join(', ')}`
  const checkIcon = checks === null ? null : checks.state === 'success' ? 'check' : checks.state === 'failure' ? 'close' : 'circle-filled'
  return h(
    'div',
    { class: 'my-pulls-row', role: 'link', tabindex: 0, title: pullRequest.url, 'data-url': pullRequest.url,
      onClick: open,
      onKeydown: onEnterOrSpace(open),
      onContextmenu: (event: Event) => {
        if (event instanceof MouseEvent) showMenu(event, pullRequest, context)
      },
    },
    h(
      'div',
      { class: 'my-pulls-row__main' },
      authorAvatar(pullRequest),
      h(
        'div',
        { class: 'my-pulls-row__text' },
        h(
          'div',
          { class: 'my-pulls-row__title-line' },
          h('i', { class: `codicon codicon-${stateIcon(pullRequest)} my-pulls-row__icon` }),
          h('div', { class: 'my-pulls-row__title', role: 'heading', 'aria-level': '3' }, pullRequest.title),
        ),
        metaRow(pullRequest, section),
        reasonRow(pullRequest, section),
      ),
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
    h('div', { class: 'my-pulls-row__updated' }, movedCell(pullRequest, now)),
    h('div', { class: 'my-pulls-row__worktree' }, worktreeCell(pullRequest, context)),
  )
}

/** Case-blind, over what the row shows: the title, `owner/repo#number` and the author. */
export function matchesSearch(pullRequest: MyPullRequest, search: string): boolean {
  const needle = search.trim().toLowerCase()
  if (needle === '') return true
  return [pullRequest.title, `${pullRequest.repository}#${pullRequest.number}`, pullRequest.author ?? ''].some((text) => text.toLowerCase().includes(needle))
}

/** The Pull Requests screen. It covers the workspace columns, as Home does. */
export class MyPullRequestsView implements View {
  readonly el: HTMLElement
  private readonly body = h('div', { class: 'my-pulls__body' })
  private readonly status = h('p', { class: 'my-pulls__status', role: 'status' }, 'Loading…')
  private readonly owners = h('div', { class: 'my-pulls__owners', role: 'group', 'aria-label': 'Repository owners', hidden: true })
  private readonly tabs = h('div', { class: 'my-pulls__tabs', role: 'tablist', 'aria-label': 'Pull request lists' })
  private readonly searchInput = h('input', {
    class: 'my-pulls__search-input',
    type: 'search',
    placeholder: 'Search title, repo or author',
    'aria-label': 'Search pull requests',
    onInput: () => this.render(),
  })
  private activeTab: MyPullRequestsSection = 'review'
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
  /** URLs of the pull requests whose worktree is being made. */
  private readonly creating = new Set<string>()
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
      h(
        'header',
        { class: 'my-pulls__header' },
        h(
          'div',
          { class: 'my-pulls__title-row' },
          h('h1', { class: 'my-pulls__title' }, 'Pull Requests'),
          h('label', { class: 'my-pulls__search' }, h('i', { class: 'codicon codicon-search', 'aria-hidden': 'true' }), this.searchInput),
          h(
            'button',
            { type: 'button', class: 'my-pulls__refresh', title: 'Refresh', 'aria-label': 'Refresh', onClick: () => this.show() },
            h('i', { class: 'codicon codicon-refresh', 'aria-hidden': 'true' }),
          ),
        ),
        h('div', { class: 'my-pulls__tab-row' }, this.tabs, this.owners),
      ),
      h('div', { class: 'my-pulls__content' }, this.status, this.body),
    )
    this.disposeOnRefresh = window.steward.remoteLists.onRefresh(() => {
      if (!this.el.hidden) this.show()
    })
    // The map changes with any detected pull request's title or state; a redraw drops focus on the sort picker.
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

  private createWorktree(pullRequest: MyPullRequest, workspaceID: string, background: boolean, start: boolean): void {
    if (this.creating.has(pullRequest.url)) return
    this.creating.add(pullRequest.url)
    this.render()
    void createWorktree(pullRequest, workspaceID, this.onWorktreeRefusal, background, start)
      .catch(() => this.onWorktreeRefusal("Couldn't create the worktree."))
      .finally(() => {
        this.creating.delete(pullRequest.url)
        this.render()
      })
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

  /** One tab per list, with the count GitHub gave, so a list can be judged before it is opened. */
  private renderTabs(): void {
    const focused = document.activeElement instanceof HTMLElement && this.tabs.contains(document.activeElement) ? document.activeElement.dataset['tab'] : undefined
    this.tabs.replaceChildren(
      ...TAB_ORDER.map((section) => {
        const read = this.shown[section]?.read
        const count = read?.status === 'ok' ? read.value.total : null
        const selected = section === this.activeTab
        const tab = h(
          'button',
          {
            type: 'button',
            class: 'my-pulls__tab',
            role: 'tab',
            'data-tab': section,
            'aria-selected': String(selected),
            onClick: () => {
              this.activeTab = section
              this.render()
            },
          },
          TITLES[section],
          count === null ? null : h('span', { class: 'my-pulls__count', 'data-attention': section === 'review' && count > 0 }, String(count)),
        )
        return tab
      }),
    )
    if (focused !== undefined) this.tabs.querySelector<HTMLElement>(`[data-tab="${focused}"]`)?.focus()
  }

  private render(): void {
    this.renderOwners()
    this.renderTabs()
    const worktreeIDs = this.worktreeIDs()
    this.shownWorktrees = JSON.stringify([...worktreeIDs])
    // A redraw drops focus; a row, or anything in it, gets it back on its row.
    const focusedRow = document.activeElement instanceof HTMLElement && this.body.contains(document.activeElement)
      ? document.activeElement.closest<HTMLElement>('.my-pulls-row')
      : null
    const focusedSection = focusedRow?.closest<HTMLElement>('[data-section]')?.dataset['section']
    const focusedURL = focusedRow?.dataset['url']
    this.body.replaceChildren(
      ...MY_PULL_REQUESTS_SECTIONS.flatMap((section) => {
        const shown = this.shown[section]
        return shown === undefined ? [] : [this.section(section, shown.read, shown.query, worktreeIDs)]
      }),
    )
    if (focusedURL !== undefined) {
      const rows = this.body.querySelectorAll<HTMLElement>(`[data-section="${focusedSection}"] .my-pulls-row`)
      Array.from(rows).find((candidate) => candidate.dataset['url'] === focusedURL)?.focus({ preventScroll: true })
    }
  }

  private section(
    section: MyPullRequestsSection,
    read: GithubReadResult<MyPullRequestsList>,
    query: MyPullRequestsQuery,
    worktreeIDs: ReadonlyMap<string, string>,
  ): HTMLElement {
    const fetched = read.status === 'ok' ? read.value.items : []
    const items = fetched.filter((pullRequest) => matchesSearch(pullRequest, this.searchInput.value))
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
            `${total - fetched.length} more on GitHub`,
          )
        : null
    const now = Date.now()
    const columns = h(
      'div',
      { class: 'my-pulls-section__columns', 'aria-hidden': 'true' },
      ...['Pull request', 'Review', 'Checks', 'Updated', 'Worktree'].map((label) => h('span', {}, label)),
    )
    return h(
      'section',
      { class: 'my-pulls-section', role: 'tabpanel', 'aria-label': TITLES[section], 'data-section': section, hidden: section !== this.activeTab },
      sortPicker === null ? null : h('div', { class: 'my-pulls-section__header' }, h('span', { class: 'my-pulls-section__sort-label' }, 'Sort'), sortPicker),
      read.status === 'unavailable'
        ? h('p', { class: 'my-pulls-section__empty' }, read.message)
        : fetched.length === 0
        ? h('p', { class: 'my-pulls-section__empty' }, EMPTY[section])
        : items.length === 0
        ? h('p', { class: 'my-pulls-section__empty' }, 'No pull request matches the search.')
        : h('div', { class: 'my-pulls-section__rows' }, columns, ...items.map((pullRequest) => {
              const workspaceID = this.repoWorkspaces[pullRequest.repository.toLowerCase()] ?? null
              return row(pullRequest, {
                section,
                workspaceID,
                worktreeID: worktreeIDs.get(pullRequest.url) ?? null,
                creating: this.creating.has(pullRequest.url),
                onCreate: (background, start) => {
                  if (workspaceID !== null) this.createWorktree(pullRequest, workspaceID, background, start)
                },
                onOpenWorktree: this.onOpenWorktree,
              }, now)
            })),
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
