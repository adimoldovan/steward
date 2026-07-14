import XCTest
@testable import Steward

/// Unit tests for `RenameBranchSheet`'s pure enable gate (f-182). The sheet is a `View` (hence
/// `@MainActor`), so the test class matches its isolation; only the static `canRename` rule is
/// exercised — no view is rendered.
@MainActor
final class RenameBranchSheetTests: XCTestCase {

    func testEnablesValidChangedName() {
        XCTAssertTrue(RenameBranchSheet.canRename(name: "new-branch", current: "old", usedNames: []))
    }

    func testTrimsBeforeChecking() {
        XCTAssertTrue(RenameBranchSheet.canRename(name: "  new-branch  ", current: "old", usedNames: []))
        // Trims to the current name → a no-op, so it's disabled.
        XCTAssertFalse(RenameBranchSheet.canRename(name: "  old  ", current: "old", usedNames: []))
    }

    func testRejectsEmpty() {
        XCTAssertFalse(RenameBranchSheet.canRename(name: "", current: "old", usedNames: []))
        XCTAssertFalse(RenameBranchSheet.canRename(name: "   ", current: "old", usedNames: []))
    }

    func testRejectsUnchangedName() {
        XCTAssertFalse(RenameBranchSheet.canRename(name: "old", current: "old", usedNames: []))
    }

    func testRejectsMalformedName() {
        // Fails WorktreeName.isValid: spaces, git-forbidden chars, a leading dash.
        XCTAssertFalse(RenameBranchSheet.canRename(name: "has space", current: "old", usedNames: []))
        XCTAssertFalse(RenameBranchSheet.canRename(name: "feat:x", current: "old", usedNames: []))
        XCTAssertFalse(RenameBranchSheet.canRename(name: "-lead", current: "old", usedNames: []))
    }

    func testRejectsNameTakenByAnotherWorktree() {
        XCTAssertFalse(
            RenameBranchSheet.canRename(name: "sibling", current: "old", usedNames: ["sibling"]))
    }

    func testAllowsNameNotInUsedSet() {
        XCTAssertTrue(
            RenameBranchSheet.canRename(name: "fresh", current: "old", usedNames: ["sibling", "other"]))
    }
}
