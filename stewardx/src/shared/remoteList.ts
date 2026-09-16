import type { FizzyCard, FizzyReadResult } from './fizzyCard.ts'
import { openCards } from './fizzyCard.ts'
import type { GithubReadResult } from './githubCliResult.ts'
import type { GitHubIssue, IssueLabel } from './githubIssue.ts'
import type { GitHubPullRequest } from './githubPullRequest.ts'
import { isIssueOpen } from './githubIssue.ts'

/**
 * One read of a remote list (`RemoteListResult`, survey-panes §1). `unavailable` and an empty `ok`
 * are different cases, never told apart by the message (§9 trap 3).
 */
export type RemoteListRead<T> =
  | { readonly status: 'ok'; readonly items: readonly T[] }
  | { readonly status: 'unavailable'; readonly message: string }

/** The issue row's shape (`Issue`, survey-panes §3a) — a GitHub issue or a Fizzy card. */
export interface RemoteIssue {
  readonly number: number
  readonly title: string
  readonly url: string
  readonly isOpen: boolean
  readonly labels: readonly IssueLabel[]
}

export function issueFromGitHub(issue: GitHubIssue): RemoteIssue {
  return { number: issue.number, title: issue.title, url: issue.url, isOpen: isIssueOpen(issue), labels: issue.labels }
}

/** `FizzyCard.toIssue()`: a card never has labels. */
export function issueFromCard(card: FizzyCard): RemoteIssue {
  return { number: card.number, title: card.title, url: card.url, isOpen: !card.closed, labels: [] }
}

export function issuesFromGitHubRead(read: GithubReadResult<readonly GitHubIssue[]>): RemoteListRead<RemoteIssue> {
  return read.status === 'ok' ? { status: 'ok', items: read.value.map(issueFromGitHub) } : read
}

/** Fizzy's own `apiError` message is shown as the unavailable text, like a CLI failure's. */
export function issuesFromFizzyRead(read: FizzyReadResult): RemoteListRead<RemoteIssue> {
  if (read.status === 'ok') return { status: 'ok', items: openCards(read.cards).map(issueFromCard) }
  return { status: 'unavailable', message: read.message }
}

export function pullRequestsFromGitHubRead(read: GithubReadResult<readonly GitHubPullRequest[]>): RemoteListRead<GitHubPullRequest> {
  return read.status === 'ok' ? { status: 'ok', items: read.value } : read
}
