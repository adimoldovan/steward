import XCTest
@testable import Steward

/// Unit tests for `NewWorktreeSheet`'s pure list filtering (f-104). `NewWorktreeSheet` is a `View`
/// (hence `@MainActor`), so the test class matches its isolation; only the static filters are exercised
/// — no view is rendered.
@MainActor
final class NewWorktreeSheetTests: XCTestCase {

    private func issue(_ number: Int, _ title: String) -> Issue {
        Issue(
            number: number, title: title, isOpen: true,
            url: URL(string: "https://example.com/\(number)")!,
            labels: [], worktreeName: "issue-gh-\(number)")
    }

    private func pullRequest(_ number: Int, _ title: String) -> GitHubPullRequest {
        GitHubPullRequest(
            number: number, title: title,
            url: URL(string: "https://example.com/pull/\(number)")!,
            author: nil, isDraft: false, updatedAt: "2026-01-01T00:00:00Z")
    }

    func testFilterIssuesEmptySearchReturnsAll() {
        let issues = [issue(1, "Fix login"), issue(2, "Add export")]
        XCTAssertEqual(NewWorktreeSheet.filterIssues(issues, search: "  ").count, 2)
    }

    func testFilterIssuesMatchesTitleCaseInsensitively() {
        let issues = [issue(1, "Fix login"), issue(2, "Add export")]
        let filtered = NewWorktreeSheet.filterIssues(issues, search: "LOGIN")
        XCTAssertEqual(filtered.map(\.number), [1])
    }

    func testFilterIssuesMatchesNumber() {
        let issues = [issue(11, "Fix login"), issue(2, "Add export")]
        let filtered = NewWorktreeSheet.filterIssues(issues, search: "11")
        XCTAssertEqual(filtered.map(\.number), [11])
    }

    // MARK: - Tab gating (f-252)

    /// The Pull Request tab is dropped for a plain worktree (f-252): it shares a non-git folder, so
    /// there's no repo to check a PR out of. The workspace's own PR toggle still gates it for a repo.
    func testPullRequestTabIsShownOnlyForAGitWorktreeWithPullRequestsOn() {
        XCTAssertTrue(
            NewWorktreeSheet.showsPullRequestTab(showsPullRequests: true, isPlainWorktree: false))
        XCTAssertFalse(
            NewWorktreeSheet.showsPullRequestTab(showsPullRequests: true, isPlainWorktree: true),
            "no repo behind a plain worktree — no PR to check out")
        XCTAssertFalse(
            NewWorktreeSheet.showsPullRequestTab(showsPullRequests: false, isPlainWorktree: false))
    }

    // MARK: - PR selection resolution (f-196)

    /// An empty search box resolves the selection against the default `.mine` list.
    func testResolvePullRequestUsesMineListWhenSearchEmpty() {
        let mine = GitHubPullRequestsResult.pullRequests([pullRequest(5, "Mine")])
        let resolved = NewWorktreeSheet.resolvePullRequest(
            url: pullRequest(5, "Mine").url, search: "  ", mine: mine, found: nil)
        XCTAssertEqual(resolved?.number, 5)
    }

    /// A non-empty query resolves against the search results, not the `.mine` list — so a PR selected from
    /// `.mine` and then searched away no longer resolves (Create disables instead of acting on a hidden PR).
    func testResolvePullRequestIgnoresMineOnceSearching() {
        let mine = GitHubPullRequestsResult.pullRequests([pullRequest(5, "Mine")])
        let found = GitHubPullRequestsResult.pullRequests([pullRequest(9, "Other")])
        XCTAssertNil(
            NewWorktreeSheet.resolvePullRequest(
                url: pullRequest(5, "Mine").url, search: "other", mine: mine, found: found),
            "a mine-list pick isn't creatable once a search replaces the visible list")
        XCTAssertEqual(
            NewWorktreeSheet.resolvePullRequest(
                url: pullRequest(9, "Other").url, search: "other", mine: mine, found: found)?.number,
            9)
    }

    /// While searching, a nil/unavailable search result (loading, or the box just cleared) resolves to
    /// nothing — no stale selection leaks through.
    func testResolvePullRequestNilWhenSearchResultUnavailable() {
        let mine = GitHubPullRequestsResult.pullRequests([pullRequest(5, "Mine")])
        XCTAssertNil(NewWorktreeSheet.resolvePullRequest(
            url: pullRequest(5, "Mine").url, search: "x", mine: mine, found: nil))
        XCTAssertNil(NewWorktreeSheet.resolvePullRequest(
            url: pullRequest(5, "Mine").url, search: "x", mine: mine, found: .unavailable("nope")))
    }

    /// No selection resolves to nothing regardless of the lists.
    func testResolvePullRequestNilWhenNothingSelected() {
        let mine = GitHubPullRequestsResult.pullRequests([pullRequest(5, "Mine")])
        XCTAssertNil(NewWorktreeSheet.resolvePullRequest(
            url: nil, search: "", mine: mine, found: nil))
    }

    // MARK: - Refresh-button name suggestion (f-121)

    /// The refresh suggestion never hands back a name that's already taken or the one currently shown —
    /// the load-bearing behavior behind "suggest another name" (across many draws from the full pool).
    func testNextSuggestedNameAvoidsUsedAndCurrent() {
        let used: Set<String> = ["aurora", "cobalt", "zephyr"]
        for _ in 0..<200 {
            let name = NewWorktreeSheet.nextSuggestedName(excluding: used, current: "coral")
            XCTAssertFalse(used.contains(name))
            XCTAssertNotEqual(name, "coral")
        }
    }

    /// The current name is trimmed before it's excluded, so surrounding whitespace can't sneak the same
    /// word back into the suggestion. Every pooled name but "zephyr" is taken, so if trimming failed the
    /// only free pick would be "zephyr" itself — instead it's excluded and the generator falls back to a
    /// suffixed name, deterministically proving the trim.
    func testNextSuggestedNameTrimsCurrentBeforeExcluding() {
        let used = Set(WorktreeNameGenerator.names.filter { $0 != "zephyr" })
        let name = NewWorktreeSheet.nextSuggestedName(excluding: used, current: "  zephyr  ")
        XCTAssertNotEqual(name, "zephyr")
    }

    /// A blank current name adds nothing to the exclusion set — the suggestion is just a normal
    /// unused pick.
    func testNextSuggestedNameWithBlankCurrentReturnsUnusedName() {
        let used = Set(WorktreeNameGenerator.names.dropLast())
        let name = NewWorktreeSheet.nextSuggestedName(excluding: used, current: "   ")
        XCTAssertEqual(name, WorktreeNameGenerator.names.last)
    }

    // MARK: - Linear key save outcome (f-192)

    /// A successful store reports `.saved` and hands the trimmed key to the save closure.
    func testLinearKeySaveOutcomeSavedOnSuccess() {
        var received: String?
        let outcome = NewWorktreeSheet.linearKeySaveOutcome(input: "  lin_api_abc  ") { key in
            received = key
            return true
        }
        XCTAssertEqual(outcome, .saved)
        XCTAssertEqual(received, "lin_api_abc")
    }

    /// A failed store reports `.failed` — the caller keeps the entered text and shows an error rather than
    /// clearing the field as if it worked (the f-192 bug).
    func testLinearKeySaveOutcomeFailedWhenSaveReturnsFalse() {
        let outcome = NewWorktreeSheet.linearKeySaveOutcome(input: "lin_api_abc") { _ in false }
        XCTAssertEqual(outcome, .failed)
    }

    /// A blank entry is never handed to the Keychain (so it can't clear a stored key by accident) and
    /// reports `.blank`.
    func testLinearKeySaveOutcomeBlankSkipsSave() {
        var called = false
        let outcome = NewWorktreeSheet.linearKeySaveOutcome(input: "   \n ") { _ in
            called = true
            return true
        }
        XCTAssertEqual(outcome, .blank)
        XCTAssertFalse(called, "a blank entry must not reach the save closure")
    }

    // MARK: - Prompt name take-over rule (f-120)

    /// From the initial empty/empty state (the user hasn't touched the name), a prompt derives the name
    /// and records it as the auto value.
    func testNextPromptNameDerivesWhenUntouched() {
        let next = NewWorktreeSheet.nextPromptName(contents: "Fix login", current: "", auto: "")
        XCTAssertEqual(next.name, "fix-login")
        XCTAssertEqual(next.auto, "fix-login")
    }

    /// A later prompt edit keeps re-deriving while the field still matches the last auto value.
    func testNextPromptNameKeepsFollowingWhileNameStillAuto() {
        let next = NewWorktreeSheet.nextPromptName(
            contents: "Add export", current: "fix-login", auto: "fix-login")
        XCTAssertEqual(next.name, "add-export")
        XCTAssertEqual(next.auto, "add-export")
    }

    /// Once the user has edited the name (it diverges from the auto value), a prompt change leaves their
    /// name — and the auto value — untouched, so auto-derivation never resumes.
    func testNextPromptNamePreservesUserEditedName() {
        let next = NewWorktreeSheet.nextPromptName(
            contents: "Add export", current: "my-branch", auto: "fix-login")
        XCTAssertEqual(next.name, "my-branch")
        XCTAssertEqual(next.auto, "fix-login")
    }

    /// Clearing the name field counts as taking it over (it diverges from a non-empty auto value), so the
    /// name stays empty rather than re-deriving.
    func testNextPromptNamePreservesClearedNameAfterEdit() {
        let next = NewWorktreeSheet.nextPromptName(
            contents: "Add export", current: "", auto: "fix-login")
        XCTAssertEqual(next.name, "")
        XCTAssertEqual(next.auto, "fix-login")
    }

    // MARK: - NewWorktreeSheet.promptNameAfterFileLoad

    /// A loaded file names the worktree after itself, not after the prompt's first line (f-240), and
    /// stores it as a take-over so the re-derivation the loaded text triggers leaves it alone.
    func testPromptNameAfterFileLoadUsesTheFileName() {
        let next = NewWorktreeSheet.promptNameAfterFileLoad(fileName: "Add Export.md", contents: "Fix login")
        XCTAssertEqual(next.name, "add-export")
        XCTAssertEqual(next.auto, "")
        XCTAssertEqual(
            NewWorktreeSheet.nextPromptName(contents: "Fix login", current: next.name, auto: next.auto).name,
            "add-export")
    }

    /// A generic `prompt-N` file name says nothing, so the name falls back to the prompt text — and stays
    /// auto, so further typing in the editor keeps re-deriving.
    func testPromptNameAfterFileLoadFallsBackToTheTextForAGenericFileName() {
        let next = NewWorktreeSheet.promptNameAfterFileLoad(fileName: "prompt-1.md", contents: "Fix login")
        XCTAssertEqual(next.name, "fix-login")
        XCTAssertEqual(next.auto, "fix-login")
        XCTAssertEqual(
            NewWorktreeSheet.nextPromptName(contents: "Fix login", current: next.name, auto: next.auto).name,
            "fix-login")
    }

    /// A file name whose text derives nothing leaves the name empty and *auto* — so typing into the
    /// editor afterwards starts suggesting again rather than leaving the field stuck blank.
    func testPromptNameAfterFileLoadLeavesNothingDerivableAuto() {
        let next = NewWorktreeSheet.promptNameAfterFileLoad(fileName: "prompt.md", contents: "!!!")
        XCTAssertEqual(next.name, "")
        XCTAssertEqual(next.auto, "")
        XCTAssertEqual(
            NewWorktreeSheet.nextPromptName(contents: "Fix login", current: next.name, auto: next.auto).name,
            "fix-login")
    }

    // MARK: - Existing tab filter

    /// The Existing tab drops worktrees that already have a sidebar row, matched on the resolved path:
    /// one directory can be spelled two ways (git reports it through the real path, a workspace may be
    /// configured through a symlink), and a raw string compare would offer an already-open worktree —
    /// with Create then adding a second row on the same folder.
    func testUnaddedWorktreesDropsAlreadyAddedOnesThroughASymlink() throws {
        let root = FileManager.default.temporaryDirectory
            .appendingPathComponent("steward-unadded-\(UUID().uuidString)", isDirectory: true)
        let real = root.appendingPathComponent("real", isDirectory: true)
        let link = root.appendingPathComponent("link", isDirectory: true)
        try FileManager.default.createDirectory(
            at: real.appendingPathComponent("alpha"), withIntermediateDirectories: true)
        try FileManager.default.createDirectory(
            at: real.appendingPathComponent("beta"), withIntermediateDirectories: true)
        try FileManager.default.createSymbolicLink(at: link, withDestinationURL: real)
        defer { try? FileManager.default.removeItem(at: root) }

        let listed = ExistingWorktreesResult.worktrees([
            ExistingWorktree(path: real.appendingPathComponent("alpha").path, branch: "alpha"),
            ExistingWorktree(path: real.appendingPathComponent("beta").path, branch: "beta"),
        ])

        // The already-added row holds the *symlinked* spelling of the same directory.
        let filtered = NewWorktreeSheet.unaddedWorktrees(
            in: listed, addedPaths: [link.appendingPathComponent("alpha").path])

        XCTAssertEqual(
            filtered,
            .worktrees([ExistingWorktree(path: real.appendingPathComponent("beta").path, branch: "beta")]))
    }

    /// A failed listing passes through untouched — the tab has to show why git couldn't answer rather
    /// than an empty list, which would read as "everything is already open".
    func testUnaddedWorktreesPassesAFailureThrough() {
        let filtered = NewWorktreeSheet.unaddedWorktrees(
            in: .unavailable("Could not list worktrees:\nnot a git repository"), addedPaths: [])

        XCTAssertEqual(filtered, .unavailable("Could not list worktrees:\nnot a git repository"))
    }
}
