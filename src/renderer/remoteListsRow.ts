import { h, type View } from './dom.ts'
import { IssuesPaneView } from './issuesPane.ts'
import type { PullRequestMapSource } from './pullRequestMaps.ts'
import { PullRequestsPaneView } from './pullRequestsPane.ts'
import { SplitterView } from './splitter.ts'
import { resolvedPullRequestsFilter, showsIssues, type Workspace } from '../shared/workspace.ts'

/** The Issues/Pull Requests split. Not persisted, like the viewer/row ratio: the split comes and goes with a setting. */
export const MIN_REMOTE_LIST_PANE_PX = 120
export const DEFAULT_ISSUES_RATIO = 0.5

/**
 * The row under the file viewer that holds the remote-list panes. Only a main workspace that is a git
 * repository gets one: a worktree shares its repo's issues, and a folder with no repo has none. Each
 * pane is built once and emptied when its setting hides it, so its fetch stops. Issues and Pull
 * Requests sit side by side with a splitter when both show, one fills the row when only one does, and
 * the row hides when neither does.
 */
export class RemoteListsRowView implements View {
  readonly el: HTMLElement
  private readonly issues: IssuesPaneView
  private readonly pullRequests: PullRequestsPaneView
  private split: SplitterView | null = null
  private ratio = DEFAULT_ISSUES_RATIO

  constructor(onWorktreeRefusal?: (message: string) => void, pullRequests?: PullRequestMapSource) {
    this.issues = new IssuesPaneView(onWorktreeRefusal)
    this.pullRequests = new PullRequestsPaneView(onWorktreeRefusal, undefined, pullRequests)
    this.el = h('div', { class: 'remote-lists-row' })
  }

  /** Returns whether the row shows anything, so the column can give the viewer the whole height otherwise. */
  show(workspace: Workspace | null, isRepo: boolean): boolean {
    const hostsLists = workspace !== null && workspace.parentID === null && isRepo
    const issues = hostsLists && showsIssues(workspace) ? workspace : null
    const pullRequests = hostsLists && resolvedPullRequestsFilter(workspace) !== 'noPullRequests' ? workspace : null
    this.issues.show(issues)
    this.pullRequests.show(pullRequests)

    if (issues !== null && pullRequests !== null) {
      if (this.split === null) {
        this.split = new SplitterView(
          this.issues.el,
          this.pullRequests.el,
          this.ratio,
          (ratio) => {
            this.ratio = ratio
          },
          { axis: 'columns', minStart: MIN_REMOTE_LIST_PANE_PX, minEnd: MIN_REMOTE_LIST_PANE_PX },
        )
        this.el.replaceChildren(this.split.el)
      }
    } else {
      this.split?.dispose()
      this.split = null
      const only = issues !== null ? this.issues.el : pullRequests !== null ? this.pullRequests.el : null
      this.el.replaceChildren(...(only === null ? [] : [only]))
    }
    return issues !== null || pullRequests !== null
  }

  dispose(): void {
    this.split?.dispose()
    this.split = null
    this.issues.dispose()
    this.pullRequests.dispose()
    this.el.remove()
  }
}
