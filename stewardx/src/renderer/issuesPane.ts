import { copyToClipboard } from './clipboard.ts'
import { h, type View } from './dom.ts'
import { openContextMenu, type MenuEntry } from './fileTreeMenu.ts'
import { RemoteListPaneView, type RemoteListCache, type RemoteListSource } from './remoteListPane.ts'
import { ISSUE_LIST_LIMIT, type IssueLabel } from '../shared/githubIssue.ts'
import type { RemoteIssue } from '../shared/remoteList.ts'
import { resolvedIssueSource, type Workspace } from '../shared/workspace.ts'

/** What a row does, injected so the factories stay testable without the bridge. */
export interface IssueRowActions {
  openURL(url: string): void
  copy(text: string): void
  /** `worktreeName` is the fixed `issue-gh-<n>` / `card-fz-<n>`. */
  openInWorktree(worktreeName: string): void
}

/** `IssuesView.Source` (survey-panes §2): the shell's source plus the row's own id forms. */
export interface IssuesSource extends RemoteListSource<RemoteIssue> {
  readonly accessibilityPrefix: string
  readonly idPrefix: string
  reference(issue: RemoteIssue): string
}

interface SourceArgs {
  readonly workspaceID: string
  /** The expanded workspace path — part of the identity only; main resolves its own. */
  readonly root: string
  readonly remote: string | null
  readonly actions: IssueRowActions
}

/** P7-R18: the badge says `100+` once the list holds the fetch limit, so a truncated list is never shown as complete. */
export function issueCountLabel(count: number): string {
  return count >= ISSUE_LIST_LIMIT ? `${ISSUE_LIST_LIMIT}+` : String(count)
}

const CHECKMARK_EMPTY = 'pass'
const UNAVAILABLE_ICON = 'report'

export function githubIssuesSource(args: SourceArgs & { readonly gh?: string }): IssuesSource {
  const gh = args.gh ?? 'gh'
  const api = window.stewardx.remoteLists
  return buildSource(args, {
    worktreeNamePrefix: 'issue-gh-',
    accessibilityPrefix: 'github-issue',
    idPrefix: '#',
    presentation: {
      icon: 'issues',
      title: 'Issues',
      identity: `github:${args.root}:${gh}:${args.remote ?? ''}`,
      refreshNoun: 'issues',
      browseHelp: 'Open issues on GitHub',
      unavailableTitle: 'Issues Unavailable',
      unavailableIcon: UNAVAILABLE_ICON,
      emptyState: { icon: CHECKMARK_EMPTY, title: 'No Open Issues', message: 'This repository has no open issues.' },
      unconfiguredState: null,
      countLabel: issueCountLabel,
    },
    fetch: () => api.issues(args.workspaceID),
    browseURL: () => api.issuesBrowseURL(args.workspaceID),
  })
}

/** A board ID that is null or only whitespace is no board: the collapse lives here, not in the caller. */
export function fizzyCardsSource(args: SourceArgs & { readonly boardID: string | null }): IssuesSource {
  const board = args.boardID?.trim() ?? ''
  const configured = board !== ''
  const api = window.stewardx.remoteLists
  return buildSource(args, {
    worktreeNamePrefix: 'card-fz-',
    accessibilityPrefix: 'fizzy-card',
    idPrefix: 'f-',
    presentation: {
      icon: 'layers',
      title: 'Cards',
      identity: `fizzy:${args.root}:${board}:${args.remote ?? ''}`,
      refreshNoun: 'cards',
      browseHelp: 'Open board in Fizzy',
      unavailableTitle: 'Cards Unavailable',
      unavailableIcon: UNAVAILABLE_ICON,
      emptyState: { icon: CHECKMARK_EMPTY, title: 'No Open Cards', message: 'This Fizzy board has no open cards.' },
      unconfiguredState: {
        icon: 'layers-dot',
        title: 'No Fizzy Board',
        message: 'Set a Fizzy board ID in the workspace settings to list its cards here.',
      },
      countLabel: (count) => String(count),
    },
    fetch: configured ? () => api.issues(args.workspaceID) : null,
    browseURL: configured ? () => api.issuesBrowseURL(args.workspaceID) : null,
  })
}

/** Which source a workspace gets (`WorkspaceView.issuesViewSource`). */
export function issuesSourceFor(workspace: Workspace, actions: IssueRowActions): IssuesSource {
  const args = { workspaceID: workspace.id, root: workspace.path, remote: workspace.remoteCommand, actions }
  return resolvedIssueSource(workspace) === 'github'
    ? githubIssuesSource(args)
    : fizzyCardsSource({ ...args, boardID: workspace.fizzyBoardID })
}

interface SourceParts extends Omit<IssuesSource, 'row' | 'reference'> {
  readonly worktreeNamePrefix: string
}

function buildSource(args: SourceArgs, parts: SourceParts): IssuesSource {
  const { worktreeNamePrefix, ...rest } = parts
  const reference = (issue: RemoteIssue): string => `${parts.idPrefix}${issue.number}`
  const source: IssuesSource = {
    ...rest,
    reference,
    row: (issue) =>
      issueRow(issue, parts.accessibilityPrefix, reference(issue), `${worktreeNamePrefix}${issue.number}`, args.actions),
  }
  return source
}

/** `Issue.Label.rgb`: six hex digits, else no tint. */
export function labelRGB(color: string): readonly [number, number, number] | null {
  if (!/^[0-9a-fA-F]{6}$/.test(color)) return null
  return [parseInt(color.slice(0, 2), 16), parseInt(color.slice(2, 4), 16), parseInt(color.slice(4, 6), 16)]
}

/** `IssueRow.helpText`: a colon here, none in the row text. */
export function issueTooltip(issue: RemoteIssue): string {
  const head = `#${issue.number}: ${issue.title}`
  return issue.labels.length === 0 ? head : `${head}\n${issue.labels.map((label) => label.name).join(', ')}`
}

function labelChip(label: IssueLabel): HTMLElement {
  const rgb = labelRGB(label.color)
  const style = rgb === null ? undefined : `background: rgba(${rgb.join(', ')}, 0.22); border-color: rgba(${rgb.join(', ')}, 0.5)`
  return h('span', { class: `remote-list-chip${rgb === null ? ' remote-list-chip--neutral' : ''}`, style }, label.name)
}

function issueRow(
  issue: RemoteIssue,
  accessibilityPrefix: string,
  reference: string,
  worktreeName: string,
  actions: IssueRowActions,
): HTMLElement {
  const menu = (event: MouseEvent): void => {
    const entries: MenuEntry[] = [
      { label: 'Open in Browser', run: () => actions.openURL(issue.url) },
      'separator',
      { label: 'Copy URL', run: () => actions.copy(issue.url) },
      { label: 'Copy ID', run: () => actions.copy(reference) },
      'separator',
      { label: 'Open in New Worktree', run: () => actions.openInWorktree(worktreeName) },
    ]
    openContextMenu(event, entries)
  }
  return h(
    'div',
    {
      class: 'remote-list-row',
      'data-testid': `${accessibilityPrefix}-${issue.number}`,
      title: issueTooltip(issue),
      onClick: () => actions.openURL(issue.url),
      onContextmenu: (event: Event) => {
        if (event instanceof MouseEvent) menu(event)
      },
    },
    h('i', {
      class: `codicon codicon-${issue.isOpen ? 'issues' : 'issue-closed'} remote-list-row__state remote-list-row__state--${issue.isOpen ? 'open' : 'closed'}`,
    }),
    h(
      'div',
      { class: 'remote-list-row__text' },
      h('div', { class: 'remote-list-row__title' }, `#${issue.number} ${issue.title}`),
      issue.labels.length === 0 ? null : h('div', { class: 'remote-list-row__labels' }, ...issue.labels.map(labelChip)),
    ),
  )
}

/** The Issues pane: one shell, GitHub issues or Fizzy cards by the workspace's setting. */
export class IssuesPaneView implements View {
  private readonly shell: RemoteListPaneView<RemoteIssue>

  constructor(
    private readonly onWorktreeRefusal: (message: string) => void = () => undefined,
    cache?: RemoteListCache,
  ) {
    this.shell = new RemoteListPaneView<RemoteIssue>(cache)
  }

  get el(): HTMLElement {
    return this.shell.el
  }

  show(workspace: Workspace | null): void {
    if (workspace === null) {
      this.shell.show(null)
      return
    }
    const parentID = workspace.id
    this.shell.show(
      issuesSourceFor(workspace, {
        openURL: (url) => window.stewardx.external.openURL(url),
        copy: copyToClipboard,
        openInWorktree: (worktreeName) => {
          void window.stewardx.worktrees
            .create(parentID, { kind: 'issue', issue: { worktreeName } }, '')
            .then((refusal) => {
              if (refusal !== null) this.onWorktreeRefusal(refusal)
            })
        },
      }),
    )
  }

  dispose(): void {
    this.shell.dispose()
  }
}
