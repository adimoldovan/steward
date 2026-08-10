import XCTest
@testable import Steward

/// Unit tests for `RemoteShell`, the one place that builds the line running something inside a remote
/// workspace's machine — used by the terminal panes and, since f-243, by every `LoginShellCLI` call
/// (`gh`, `fizzy`). Pure string surgery, so no VM and no shell are involved.
final class RemoteShellTests: XCTestCase {
    // MARK: - Far-side rooting

    /// A remote command `cd`s on the *far* side of the prefix. `orb` ignores the caller's working
    /// directory — it lands in the VM user's home whatever the Mac cwd, even when that cwd is the
    /// bridge path into the very same VM — so without this the claude pane would run against the
    /// wrong tree entirely, and `gh` would find no repo at all. `exec` so the wrapping `sh` doesn't
    /// linger between the caller and its program.
    func testRootedCDsOnTheFarSideOfThePrefix() {
        let line = RemoteShell.rooted("claude", remote: "orb -m dev-vm", vmRoot: "/home/x/proj")

        XCTAssertEqual(line, #"orb -m dev-vm sh -c 'cd '\''/home/x/proj'\'' && exec claude'"#)
    }

    /// The whole far-side script is one single-quoted word, so a path with a quote in it can't break
    /// out of either level of quoting — the inner `cd` escape survives being re-quoted.
    func testRootedEscapesQuotesAtBothLevels() {
        let line = RemoteShell.rooted("ls", remote: "orb", vmRoot: "/a'b")

        XCTAssertEqual(line, #"orb sh -c 'cd '\''/a'\''\'\'''\''b'\'' && exec ls'"#)
    }

    // MARK: - Bridge path translation

    func testVMWorkspaceRootTranslatesBridgePath() {
        XCTAssertEqual(
            RemoteShell.vmWorkspaceRoot(
                forBridgePath: "/Users/adi/OrbStack/dev-vm/home/adi/code/proj"),
            "/home/adi/code/proj")
    }

    func testVMWorkspaceRootMachineRootTranslatesToVMRoot() {
        XCTAssertEqual(
            RemoteShell.vmWorkspaceRoot(forBridgePath: "/Users/adi/OrbStack/dev-vm"), "/")
    }

    func testVMWorkspaceRootNilForNonBridgePaths() {
        XCTAssertNil(RemoteShell.vmWorkspaceRoot(forBridgePath: "/Users/adi/code/proj"))
        XCTAssertNil(RemoteShell.vmWorkspaceRoot(forBridgePath: "/opt/OrbStack/dev-vm/home"))
        XCTAssertNil(RemoteShell.vmWorkspaceRoot(forBridgePath: "/Users/adi/OrbStackX/vm/p"))
        XCTAssertNil(RemoteShell.vmWorkspaceRoot(forBridgePath: ""))
    }

    /// `script` is `rooted` without the `cd`/`exec`, for a far side that runs a shell script rather than
    /// a program — `exec if …` is a syntax error, which is why the bridge probe (f-244) uses this.
    func testScriptWrapsWithoutCdOrExec() {
        let line = RemoteShell.script("if test -d '/a b'; then echo yes; fi", remote: "orb -m vm")

        XCTAssertEqual(line, #"orb -m vm sh -c 'if test -d '\''/a b'\''; then echo yes; fi'"#)
        XCTAssertFalse(line.contains("exec"))
        XCTAssertFalse(line.contains("cd "))
    }

    /// The prefix a remote workspace's worktrees need symlinked to `/` inside the VM (f-244) — what the
    /// "set this up" message names.
    func testBridgeRootIsTheMachinePrefix() {
        XCTAssertEqual(
            RemoteShell.bridgeRoot(forBridgePath: "/Users/adi/OrbStack/dev-vm/home/adi/code/proj"),
            "/Users/adi/OrbStack/dev-vm")
        XCTAssertEqual(
            RemoteShell.bridgeRoot(forBridgePath: "/Users/adi/OrbStack/dev-vm"),
            "/Users/adi/OrbStack/dev-vm")
    }

    func testBridgeRootNilForNonBridgePaths() {
        XCTAssertNil(RemoteShell.bridgeRoot(forBridgePath: "/Users/adi/code/proj"))
        XCTAssertNil(RemoteShell.bridgeRoot(forBridgePath: "/opt/OrbStack/dev-vm/home"))
        XCTAssertNil(RemoteShell.bridgeRoot(forBridgePath: ""))
    }

    // MARK: - command (translate, or fall back to a bare prefix)

    /// The whole point for f-243: a `gh` call from a remote workspace runs in the VM, rooted at the
    /// *translated* path — the Mac-side bridge path is what the caller has, and `gh` has to discover
    /// the repo from a directory the VM can resolve.
    func testCommandRootsAtTheTranslatedVMPath() {
        let line = RemoteShell.command(
            "gh pr list", remote: "orb -m dev-vm",
            workspaceRoot: "/Users/adi/OrbStack/dev-vm/srv/app")

        XCTAssertEqual(line, #"orb -m dev-vm sh -c 'cd '\''/srv/app'\'' && exec gh pr list'"#)
    }

    /// A path that isn't a bridge path has no VM-side counterpart to `cd` to, so the prefix goes on
    /// bare: the command lands in the VM user's home and fails visibly, rather than silently running
    /// somewhere unintended.
    func testCommandFallsBackToABarePrefixForANonBridgePath() {
        let line = RemoteShell.command(
            "gh pr list", remote: "orb -m dev-vm", workspaceRoot: "/Users/adi/code/proj")

        XCTAssertEqual(line, "orb -m dev-vm gh pr list")
    }
}
