import XCTest
@testable import Steward

/// Unit tests for the `IssuesView.Source` factories (#96) — the source-selecting logic the unified
/// issues pane branches on. The load-bearing bits are pure and testable without a view: whether `fetch`
/// is present (which drives the `.task` early-return and the "unconfigured" state), whether an
/// `unconfiguredState` exists, and the `identity` strings that key the pane's refetch.
final class IssuesViewSourceTests: XCTestCase {
    private let root = URL(fileURLWithPath: "/tmp/steward-test", isDirectory: true)

    /// An issue to format a reference from — only `number` matters to `reference(for:)`.
    private func issue(number: Int) -> Issue {
        Issue(
            number: number,
            title: "Something",
            isOpen: true,
            url: URL(string: "https://example.com/\(number)")!,
            labels: [],
            worktreeName: "issue-gh-\(number)"
        )
    }

    /// GitHub is always configured: `fetch` is present and there's no "configure a board" prompt. It
    /// always offers a browse link (its repo URL comes from the git remote), labelled for GitHub.
    func testGitHubIsAlwaysConfigured() {
        let source = IssuesView.Source.github(root: root, gh: "gh", remote: nil)
        XCTAssertNotNil(source.fetch)
        XCTAssertNil(source.unconfiguredState)
        XCTAssertEqual(source.identity, "github:/tmp/steward-test:gh:")
        XCTAssertEqual(source.accessibilityPrefix, "github-issue")
        XCTAssertNotNil(source.browseURL)
        XCTAssertEqual(source.browseHelp, "Open issues on GitHub")
    }

    /// The gh override (e.g. `ghe` for enterprise) is part of the GitHub source's `identity`, so editing
    /// it in settings tears down the pane's `@State` and refetches through the new CLI.
    func testGitHubIdentityIncludesGhOverride() {
        let source = IssuesView.Source.github(root: root, gh: "ghe", remote: nil)
        XCTAssertEqual(source.identity, "github:/tmp/steward-test:ghe:")
    }

    /// A remote workspace's prefix is part of both sources' `identity` (f-243): it decides *which
    /// machine* — and so which GitHub/Fizzy account — the pane's CLI runs against, so setting or
    /// clearing it has to refetch rather than leave the other account's list on screen.
    func testIdentityIncludesTheRemotePrefix() {
        XCTAssertEqual(
            IssuesView.Source.github(root: root, gh: "gh", remote: "orb -m dev-vm").identity,
            "github:/tmp/steward-test:gh:orb -m dev-vm")
        XCTAssertEqual(
            IssuesView.Source.fizzy(root: root, boardID: "abc123", remote: "orb -m dev-vm").identity,
            "fizzy:/tmp/steward-test:abc123:orb -m dev-vm")
    }

    /// Fizzy with a board id set is configured: `fetch` is present, and the board id is part of the
    /// identity so editing it refetches. The board link is offered too (same board id gates both).
    func testFizzyWithBoardIsConfigured() {
        let source = IssuesView.Source.fizzy(root: root, boardID: "abc123", remote: nil)
        XCTAssertNotNil(source.fetch)
        XCTAssertNotNil(source.unconfiguredState)
        XCTAssertEqual(source.identity, "fizzy:/tmp/steward-test:abc123:")
        XCTAssertEqual(source.accessibilityPrefix, "fizzy-card")
        XCTAssertNotNil(source.browseURL)
        XCTAssertEqual(source.browseHelp, "Open board in Fizzy")
    }

    /// Fizzy with no board id is *not* configured: `fetch` is nil (so the pane shows the unconfigured
    /// prompt and the `.task` fetches nothing).
    func testFizzyWithoutBoardIsUnconfigured() {
        let source = IssuesView.Source.fizzy(root: root, boardID: nil, remote: nil)
        XCTAssertNil(source.fetch)
        XCTAssertNotNil(source.unconfiguredState)
        XCTAssertEqual(source.identity, "fizzy:/tmp/steward-test::")
        // No board id, so no board to link to — the header hides the browse link.
        XCTAssertNil(source.browseURL)
    }

    /// A blank / whitespace-only board id collapses to "not configured" (nil `fetch`) rather than
    /// fetching against `--board ""`, keeping the factory's "nil/blank means unconfigured" contract true
    /// regardless of caller.
    func testFizzyWithBlankBoardIsUnconfigured() {
        XCTAssertNil(IssuesView.Source.fizzy(root: root, boardID: "", remote: nil).fetch)
        XCTAssertNil(IssuesView.Source.fizzy(root: root, boardID: "   ", remote: nil).fetch)
    }

    /// "Copy ID" (f-180) copies each source's own reference form — the one that resolves where the
    /// issue lives, and that an agent prompt is expected to understand.
    func testReferenceUsesTheSourcesOwnIDForm() {
        XCTAssertEqual(
            IssuesView.Source.github(root: root, gh: "gh", remote: nil).reference(for: issue(number: 34)),
            "#34"
        )
        XCTAssertEqual(
            IssuesView.Source.fizzy(root: root, boardID: "abc123", remote: nil).reference(for: issue(number: 113)),
            "f-113"
        )
    }

    /// The reference is available even when the source can't fetch — the prefix is a constant, not
    /// something the board id gates, so an unconfigured Fizzy source still formats `f-113`.
    func testFizzyReferenceDoesNotDependOnBoardID() {
        XCTAssertEqual(
            IssuesView.Source.fizzy(root: root, boardID: nil, remote: nil).reference(for: issue(number: 113)),
            "f-113"
        )
    }
}
