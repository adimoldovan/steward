import Foundation

/// One Linear issue as decoded from the GraphQL `issue(id:)` query the New Worktree sheet's Linear tab
/// runs (f-117). The field names match Linear's GraphQL keys so a `JSONDecoder` maps them. `toIssue()`
/// lifts it into the source-agnostic `Issue`, so the existing "create worktree from an issue" path
/// (`.issue(Issue)` → `openIssueInWorktree`) is reused unchanged — a Linear issue makes a worktree just
/// like a GitHub issue or Fizzy card. Kept a plain value (no view/network coupling) so `LinearIssueParser`
/// builds it from raw JSON and the tests assert on it directly (mirrors `GitHubIssue`/`FizzyCard`).
struct LinearIssue: Equatable {
    /// The human identifier — team key + number, e.g. `ENG-123`. What the user typed and what the derived
    /// worktree name falls back to when there's no usable suggested branch name.
    let identifier: String
    /// The issue's number within its team. Linear types this `Float!` in its GraphQL schema, so it's
    /// decoded as a `Double` and rounded to the `Int` the source-agnostic `Issue` carries — a bare `Int`
    /// decode would throw on a `123.0` serialization.
    let number: Int
    let title: String
    /// The `https://linear.app/…/issue/ENG-123` URL, opened in the browser on click.
    let url: URL
    /// Linear's suggested git branch name (e.g. `adi/eng-123-fix-login-bug`), or nil when absent. Fed to
    /// `LinearWorktreeName.derive` for the worktree/branch name.
    let branchName: String?
    /// The workflow-state category — `triage`/`backlog`/`unstarted`/`started`/`completed`/`canceled`, or
    /// nil if the response omitted it. `completed`/`canceled` mean the issue is closed; see `isOpen`.
    let stateType: String?

    /// Whether the issue is open — every workflow-state category except `completed`/`canceled` (a nil or
    /// unknown category reads as open, the safe default). Compared case-insensitively.
    var isOpen: Bool {
        guard let stateType else { return true }
        return !["completed", "canceled"].contains {
            stateType.caseInsensitiveCompare($0) == .orderedSame
        }
    }

    /// Lift into the source-agnostic `Issue` (f-117). The worktree name comes from
    /// `LinearWorktreeName.derive` (Linear's suggested branch name, else the lowercased identifier);
    /// labels are empty (not fetched). Reusing `Issue` lets the Linear tab emit `.issue(_)` and share the
    /// existing worktree-creation path.
    func toIssue() -> Issue {
        Issue(
            number: number,
            title: title,
            isOpen: isOpen,
            url: url,
            labels: [],
            worktreeName: LinearWorktreeName.derive(branchName: branchName, identifier: identifier)
        )
    }
}

extension LinearIssue: Decodable {
    private enum CodingKeys: String, CodingKey {
        case identifier, number, title, url, branchName, state
    }

    private struct State: Decodable {
        let type: String?
    }

    init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        identifier = try container.decode(String.self, forKey: .identifier)
        // Linear's `number` is `Float!`; decode as Double and round so a `123.0` serialization doesn't
        // fail a bare `Int` decode.
        number = Int(try container.decode(Double.self, forKey: .number).rounded())
        title = try container.decode(String.self, forKey: .title)
        url = try container.decode(URL.self, forKey: .url)
        branchName = try container.decodeIfPresent(String.self, forKey: .branchName)
        stateType = try container.decodeIfPresent(State.self, forKey: .state)?.type
    }
}
