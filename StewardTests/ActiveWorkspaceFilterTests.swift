import XCTest
@testable import Steward

/// Unit tests for `ActiveWorkspaceFilter` (f-102): the sidebar's "show only active workspaces" rule —
/// a root stays visible when it or any of its worktrees is active, and under a shown root only the
/// active worktrees appear. The unfiltered case (an always-true predicate) must return everything.
final class ActiveWorkspaceFilterTests: XCTestCase {
    /// Build a top-level workspace with the given id.
    private func root(_ id: String) -> Workspace {
        Workspace(id: id, name: id, path: "~/\(id)")
    }

    /// Build a worktree of `parent` with the given id.
    private func worktree(_ id: String, of parent: String) -> Workspace {
        Workspace(id: id, name: id, path: "~/\(parent)-worktrees/\(id)", parentID: parent)
    }

    /// Run the filter over a fixed two-root tree with the given active-id set.
    private func visible(
        roots: [Workspace],
        worktrees: [String: [Workspace]],
        active: Set<String>
    ) -> [(root: Workspace, worktrees: [Workspace])] {
        ActiveWorkspaceFilter.visible(
            roots: roots,
            worktrees: { worktrees[$0] ?? [] },
            isActive: { active.contains($0) }
        )
    }

    /// An always-true predicate (the toggle's off state) returns every root with all of its worktrees,
    /// in input order — i.e. the unfiltered sidebar.
    func testAlwaysActiveReturnsEverything() {
        let roots = [root("a"), root("b")]
        let worktrees = ["a": [worktree("a1", of: "a"), worktree("a2", of: "a")]]

        let result = ActiveWorkspaceFilter.visible(
            roots: roots, worktrees: { worktrees[$0] ?? [] }, isActive: { _ in true })

        XCTAssertEqual(result.map(\.root.id), ["a", "b"])
        XCTAssertEqual(result.map { $0.worktrees.map(\.id) }, [["a1", "a2"], []])
    }

    /// An inactive root with no active worktrees is dropped entirely.
    func testInactiveRootDropped() {
        let result = visible(roots: [root("a"), root("b")], worktrees: [:], active: ["a"])

        XCTAssertEqual(result.map(\.root.id), ["a"])
    }

    /// An inactive root is kept when one of its worktrees is active — and only the active worktree is
    /// shown under it, not its inactive siblings.
    func testInactiveRootKeptForActiveWorktree() {
        let worktrees = ["a": [worktree("a1", of: "a"), worktree("a2", of: "a")]]

        let result = visible(roots: [root("a")], worktrees: worktrees, active: ["a2"])

        XCTAssertEqual(result.map(\.root.id), ["a"])
        XCTAssertEqual(result.first?.worktrees.map(\.id), ["a2"])
    }

    /// An active root with only inactive worktrees is kept, but its worktrees are filtered out.
    func testActiveRootHidesInactiveWorktrees() {
        let worktrees = ["a": [worktree("a1", of: "a")]]

        let result = visible(roots: [root("a")], worktrees: worktrees, active: ["a"])

        XCTAssertEqual(result.map(\.root.id), ["a"])
        XCTAssertEqual(result.first?.worktrees.map(\.id), [])
    }

    /// Nothing active yields an empty result — the sidebar's "No Active Workspaces" state.
    func testNothingActiveReturnsEmpty() {
        let worktrees = ["a": [worktree("a1", of: "a")]]

        let result = visible(roots: [root("a"), root("b")], worktrees: worktrees, active: [])

        XCTAssertTrue(result.isEmpty)
    }

    /// Input order is preserved across roots and within a root's worktrees.
    func testOrderPreserved() {
        let roots = [root("a"), root("b"), root("c")]
        let worktrees = ["b": [worktree("b1", of: "b"), worktree("b2", of: "b")]]

        let result = visible(
            roots: roots, worktrees: worktrees, active: ["a", "c", "b1", "b2"])

        XCTAssertEqual(result.map(\.root.id), ["a", "b", "c"])
        XCTAssertEqual(result.map { $0.worktrees.map(\.id) }, [[], ["b1", "b2"], []])
    }
}
