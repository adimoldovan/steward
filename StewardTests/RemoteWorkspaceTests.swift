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
}
