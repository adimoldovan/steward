import XCTest

@testable import Steward

/// Tests for the remote-workspace model surface: the `remoteCommand` field decodes leniently
/// (absent in every pre-existing config), and `resolvedRemoteCommand` collapses blank/whitespace
/// to nil so "field cleared with spaces" reads the same as "never set".
final class RemoteWorkspaceTests: XCTestCase {
    func testResolvedRemoteCommandNilWhenAbsent() {
        let workspace = Workspace(name: "w", path: "/tmp")
        XCTAssertNil(workspace.resolvedRemoteCommand)
        XCTAssertFalse(workspace.isRemote)
    }

    func testResolvedRemoteCommandCollapsesBlankToNil() {
        let workspace = Workspace(name: "w", path: "/tmp", remoteCommand: "   ")
        XCTAssertNil(workspace.resolvedRemoteCommand)
        XCTAssertFalse(workspace.isRemote)
    }

    func testResolvedRemoteCommandTrims() {
        let workspace = Workspace(name: "w", path: "/tmp", remoteCommand: " orb -m dev-vm ")
        XCTAssertEqual(workspace.resolvedRemoteCommand, "orb -m dev-vm")
        XCTAssertTrue(workspace.isRemote)
    }

    func testDecodesConfigWithoutRemoteCommandKey() throws {
        let json = #"{"id":"a","name":"a","path":"/tmp"}"#
        let workspace = try JSONDecoder().decode(Workspace.self, from: Data(json.utf8))
        XCTAssertNil(workspace.remoteCommand)
    }

    /// A git worktree of a remote parent is itself remote: its panes must run in the same VM as the
    /// parent's, and its git must stay off the Mac's credentials. Without the copy the child would
    /// launch the Mac's claude and auto-pull the parent's repo Mac-side.
    func testForWorktreeInheritsRemoteCommand() {
        let worktree = Workspace.forWorktree(
            name: "wt", at: URL(fileURLWithPath: "/Users/x/OrbStack/dev-vm/home/x/proj-worktrees/wt"),
            parentID: "p", remoteCommand: "orb -m dev-vm")

        XCTAssertEqual(worktree.remoteCommand, "orb -m dev-vm")
        XCTAssertTrue(worktree.isRemote)
    }

    func testForWorktreeStaysLocalWithoutARemoteParent() {
        let worktree = Workspace.forWorktree(
            name: "wt", at: URL(fileURLWithPath: "/tmp/wt"), parentID: "p")

        XCTAssertNil(worktree.remoteCommand)
        XCTAssertFalse(worktree.isRemote)
    }
}
