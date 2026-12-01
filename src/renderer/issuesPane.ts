import { copyToClipboard } from './clipboard.ts'
import { h, type View } from './dom.ts'
import { RemoteListPaneView, remoteListRow, type RemoteListCache, type RemoteListSource } from './remoteListPane.ts'
import { ISSUE_LIST_LIMIT, type IssueLabel } from '../shared/githubIssue.ts'
import type { RemoteIssue } from '../shared/remoteList.ts'
import { resolvedGhCommand, resolvedIssueSource, type Workspace } from '../shared/workspace.ts'

/** What a row does, injected so the factories stay testable without the bridge. */
export interface IssueRowActions {
  openURL(url: string): void
  copy(text: string): void
  /** `worktreeName` is the fixed `issue-gh-<n>` / `card-fz-<n>`. `background` leaves the selection alone. */
  openInWorktree(worktreeName: string, background: boolean): void
  /** Creates it in the background and sends its Claude the issue start command. */
  implementInWorktree(worktreeName: string): void
}

/** `IssuesView.Source`: the shell's source plus the row's own id forms. */
export interface IssuesSource extends RemoteListSource<RemoteIssue> {
  readonly accessibilityPrefix: string
  readonly idPrefix: string
  reference(issue: RemoteIssue): string
  /** The fixed `issue-gh-<n>` / `card-fz-<n>`. */
  worktreeName(issue: RemoteIssue): string
}

interface SourceArgs {
  readonly workspaceID: string
  /** The expanded workspace path — part of the identity only; main resolves its own. */
  readonly root: string
  readonly remote: string | null
  readonly actions: IssueRowActions
}

/** The badge says `100+` once the list holds the fetch limit, so a truncated list is never shown as complete. */
export function issueCountLabel(count: number): string {
  return count >= ISSUE_LIST_LIMIT ? `${ISSUE_LIST_LIMIT}+` : String(count)
}

const CHECKMARK_EMPTY = 'pass'
const UNAVAILABLE_ICON = 'report'

/** `gh` feeds the identity only — main resolves its own — so a settings change resets the pane. */
export function githubIssuesSource(args: SourceArgs & { readonly gh?: string }): IssuesSource {
  const gh = args.gh ?? 'gh'
  const api = window.steward.remoteLists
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
  const api = window.steward.remoteLists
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
    ? githubIssuesSource({ ...args, gh: resolvedGhCommand(workspace) })
    : fizzyCardsSource({ ...args, boardID: workspace.fizzyBoardID })
}

interface SourceParts extends Omit<IssuesSource, 'row' | 'reference' | 'worktreeName'> {
  readonly worktreeNamePrefix: string
}

function buildSource(args: SourceArgs, parts: SourceParts): IssuesSource {
  const { worktreeNamePrefix, ...rest } = parts
  const reference = (issue: RemoteIssue): string => `${parts.idPrefix}${issue.number}`
  const worktreeName = (issue: RemoteIssue): string => `${worktreeNamePrefix}${issue.number}`
  const source: IssuesSource = {
    ...rest,
    reference,
    worktreeName,
    row: (issue) => issueRow(issue, parts.accessibilityPrefix, reference(issue), worktreeName(issue), args.actions),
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
  const state = issue.isOpen ? 'open' : 'closed'
  return remoteListRow({
    testID: `${accessibilityPrefix}-${issue.number}`,
    tooltip: issueTooltip(issue),
    url: issue.url,
    reference,
    stateClass: `codicon-${issue.isOpen ? 'issues' : 'issue-closed'} remote-list-row__state--${state}`,
    stateLabel: issue.isOpen ? 'Open' : 'Closed',
    title: `#${issue.number} ${issue.title}`,
    secondLine: issue.labels.length === 0 ? null : h('div', { class: 'remote-list-row__labels', role: 'group' }, ...issue.labels.map(labelChip)),
    openURL: actions.openURL,
    copy: actions.copy,
    openInWorktree: (background) => actions.openInWorktree(worktreeName, background),
    start: { label: 'Implement in New Worktree', button: 'Implement', run: () => actions.implementInWorktree(worktreeName) },
  })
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
    const create = (worktreeName: string, background: boolean, start: boolean): void => {
      void window.steward.worktrees
        .create(parentID, { kind: 'issue', issue: { worktreeName } }, '', background, start)
        .then((refusal) => {
          if (refusal !== null) this.onWorktreeRefusal(refusal)
        })
    }
    this.shell.show(
      issuesSourceFor(workspace, {
        openURL: (url) => window.steward.external.openURL(url),
        copy: copyToClipboard,
        openInWorktree: (worktreeName, background) => create(worktreeName, background, false),
        implementInWorktree: (worktreeName) => create(worktreeName, true, true),
      }),
    )
  }

  dispose(): void {
    this.shell.dispose()
  }
}
