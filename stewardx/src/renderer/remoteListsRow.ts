import { h, type View } from './dom.ts'
import { IssuesPaneView } from './issuesPane.ts'
import { showsIssues, type Workspace } from '../shared/workspace.ts'

/**
 * The row under the file viewer that holds the remote-list panes. Only a main workspace that is a git
 * repository gets one: a worktree shares its repo's issues, and a folder with no repo has none. Each
 * pane is built once and emptied when its setting hides it, so its fetch stops; the row hides when
 * nothing in it is showing. The Pull Requests pane joins beside the Issues pane, with a splitter
 * between the two when both show.
 */
export class RemoteListsRowView implements View {
  readonly el: HTMLElement
  private readonly issues: IssuesPaneView

  constructor(onWorktreeRefusal?: (message: string) => void) {
    this.issues = new IssuesPaneView(onWorktreeRefusal)
    this.el = h('div', { class: 'remote-lists-row' }, this.issues.el)
  }

  /** Returns whether the row shows anything, so the column can give the viewer the whole height otherwise. */
  show(workspace: Workspace | null, isRepo: boolean): boolean {
    const hostsLists = workspace !== null && workspace.parentID === null && isRepo
    const issues = hostsLists && showsIssues(workspace) ? workspace : null
    this.issues.show(issues)
    return issues !== null
  }

  dispose(): void {
    this.issues.dispose()
    this.el.remove()
  }
}
