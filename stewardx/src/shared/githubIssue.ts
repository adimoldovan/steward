import { decodeListLenient, ghCallFailureMessage, parseJsonArrayLenient } from './githubCliResult.ts'
import type { GhCliOutcome, GithubReadResult } from './githubCliResult.ts'

/** Port of `Issue.Label` (survey §3) — extra keys `gh` sends (`id`, `description`) are ignored by construction. */
export interface IssueLabel {
  readonly name: string
  readonly color: string
}

/** Port of `GitHubIssue` (survey §3). `state` is the raw string `gh` emits (`"OPEN"`/`"CLOSED"`), not an enum. */
export interface GitHubIssue {
  readonly number: number
  readonly title: string
  readonly state: string
  readonly url: string
  readonly labels: readonly IssueLabel[]
}

export const ISSUE_JSON_FIELDS = 'number,title,state,url,labels'
/** A bare literal in the Swift too, unlike the PR reader's named `listLimit` (survey §2/§9.12). */
export const ISSUE_LIST_LIMIT = 200

/** `<gh> issue list --json … --state open --limit 200` (survey §2, verbatim field list). */
export function issuesCommand(gh = 'gh'): string {
  return `${gh} issue list --json ${ISSUE_JSON_FIELDS} --state open --limit ${ISSUE_LIST_LIMIT}`
}

/** `state.caseInsensitiveCompare("open")` ported (survey §3) — `gh` emits `OPEN`/`CLOSED`, not lowercase. */
export function isIssueOpen(issue: GitHubIssue): boolean {
  return issue.state.toLowerCase() === 'open'
}

function decodeLabel(raw: unknown): IssueLabel | null {
  if (typeof raw !== 'object' || raw === null) return null
  const value = raw as Record<string, unknown>
  return typeof value.name === 'string' && typeof value.color === 'string' ? { name: value.name, color: value.color } : null
}

/** `labels` is required but may be `[]`; any one malformed label fails the whole field — it carries no leniency of its own (survey §3). */
function decodeLabels(raw: unknown): readonly IssueLabel[] | null {
  if (!Array.isArray(raw)) return null
  const labels: IssueLabel[] = []
  for (const item of raw) {
    const label = decodeLabel(item)
    if (label === null) return null
    labels.push(label)
  }
  return labels
}

/** One array element. Any required field missing or wrong-typed drops the whole element (constraint 8's caller does the dropping). */
export function decodeGitHubIssue(raw: unknown): GitHubIssue | null {
  if (typeof raw !== 'object' || raw === null) return null
  const value = raw as Record<string, unknown>
  if (typeof value.number !== 'number') return null
  if (typeof value.title !== 'string') return null
  if (typeof value.state !== 'string') return null
  if (typeof value.url !== 'string' || value.url === '') return null
  const labels = decodeLabels(value.labels)
  if (labels === null) return null
  return { number: value.number, title: value.title, state: value.state, url: value.url, labels }
}

const ISSUES_SILENT_STDERR_MESSAGE = 'No GitHub issues available for this workspace.'
const ISSUES_UNPARSEABLE_MESSAGE = "Couldn't read the issues gh returned."

/**
 * Port of `GitHubIssuesReader.read` (survey §7). Per-element decode failures are dropped, including
 * when *every* element fails — unlike the pull-request reader, the issues pane has no P7-R9 concern
 * (nothing downstream reads "no open issues" as a signal the way the worktree PR detector reads "no
 * open pull requests"), so this stays the Swift's plain per-element leniency.
 */
export function decodeGitHubIssuesResult(result: GhCliOutcome, timeoutMs: number): GithubReadResult<readonly GitHubIssue[]> {
  const failure = ghCallFailureMessage(result, timeoutMs, ISSUES_SILENT_STDERR_MESSAGE)
  if (failure !== null) return { status: 'unavailable', message: failure }

  const raw = parseJsonArrayLenient(result.stdout)
  if (raw === null) return { status: 'unavailable', message: ISSUES_UNPARSEABLE_MESSAGE }

  return { status: 'ok', value: decodeListLenient(raw, decodeGitHubIssue).values }
}
