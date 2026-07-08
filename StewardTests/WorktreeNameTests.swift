import XCTest
@testable import Steward

/// Unit tests for the editable worktree-name rules and prompt staging introduced with the New Worktree
/// sheet (f-104): `WorktreeName` validation/derivation and `WorktreePromptStaging`'s exclude handling.
final class WorktreeNameTests: XCTestCase {

    // MARK: - WorktreeName.isValid

    func testAcceptsSimpleNames() {
        XCTAssertTrue(WorktreeName.isValid("aurora"))
        XCTAssertTrue(WorktreeName.isValid("issue-gh-42"))
        XCTAssertTrue(WorktreeName.isValid("prompt-fix-login"))
        XCTAssertTrue(WorktreeName.isValid("feature.wip"))
    }

    func testRejectsEmptyAndWhitespace() {
        XCTAssertFalse(WorktreeName.isValid(""))
        XCTAssertFalse(WorktreeName.isValid("has space"))
    }

    func testRejectsGitForbiddenCharacters() {
        for bad in ["a~b", "a^b", "a:b", "a?b", "a*b", "a[b", "a\\b", "a/b"] {
            XCTAssertFalse(WorktreeName.isValid(bad), "\(bad) should be invalid")
        }
    }

    func testRejectsGitForbiddenSequencesAndEdges() {
        XCTAssertFalse(WorktreeName.isValid("a..b"))
        XCTAssertFalse(WorktreeName.isValid("a@{b"))
        XCTAssertFalse(WorktreeName.isValid("-leading"))
        XCTAssertFalse(WorktreeName.isValid(".leading"))
        XCTAssertFalse(WorktreeName.isValid("trailing."))
        XCTAssertFalse(WorktreeName.isValid("name.lock"))
        XCTAssertFalse(WorktreeName.isValid("@"))
    }

    func testRejectsControlCharacters() {
        XCTAssertFalse(WorktreeName.isValid("a\tb"))
        XCTAssertFalse(WorktreeName.isValid("a\u{7f}b"))
    }

    // MARK: - WorktreeName.suggestedName

    func testSuggestedNameSlugsAndPrefixes() {
        XCTAssertEqual(WorktreeName.suggestedName(forPromptFileNamed: "Fix login.md"), "prompt-fix-login")
        XCTAssertEqual(WorktreeName.suggestedName(forPromptFileNamed: "add_feature.txt"), "prompt-add-feature")
        XCTAssertEqual(
            WorktreeName.suggestedName(forPromptFileNamed: "Refactor__the  Parser!.md"),
            "prompt-refactor-the-parser")
    }

    func testSuggestedNameFallsBackWhenSlugEmpty() {
        XCTAssertEqual(WorktreeName.suggestedName(forPromptFileNamed: "___.md"), "prompt")
        XCTAssertEqual(WorktreeName.suggestedName(forPromptFileNamed: ""), "prompt")
    }

    func testSuggestedNameIsAlwaysValid() {
        for file in ["Fix login.md", "___.md", "..dots..", "weird~name*.txt", ""] {
            XCTAssertTrue(
                WorktreeName.isValid(WorktreeName.suggestedName(forPromptFileNamed: file)),
                "suggestion for \(file) should be valid")
        }
    }

    // MARK: - WorktreePromptStaging.excludeContents

    func testExcludeContentsAppendsWithTrailingNewline() {
        XCTAssertEqual(WorktreePromptStaging.excludeContents(existing: "", adding: "PROMPT.md"), "PROMPT.md\n")
    }

    func testExcludeContentsAddsNewlineBeforeAppendingToUnterminatedFile() {
        XCTAssertEqual(
            WorktreePromptStaging.excludeContents(existing: "*.log", adding: "PROMPT.md"),
            "*.log\nPROMPT.md\n")
    }

    func testExcludeContentsPreservesTerminatedFile() {
        XCTAssertEqual(
            WorktreePromptStaging.excludeContents(existing: "*.log\n", adding: "PROMPT.md"),
            "*.log\nPROMPT.md\n")
    }

    func testExcludeContentsReturnsNilWhenAlreadyPresent() {
        XCTAssertNil(WorktreePromptStaging.excludeContents(existing: "PROMPT.md\n", adding: "PROMPT.md"))
        XCTAssertNil(
            WorktreePromptStaging.excludeContents(existing: "*.log\nPROMPT.md\n", adding: "PROMPT.md"))
    }

    // MARK: - WorktreePromptStaging.stage (temp-dir IO)

    func testStageWritesPromptFileAndExcludesIt() throws {
        let fm = FileManager.default
        let repoURL = fm.temporaryDirectory.appendingPathComponent(UUID().uuidString, isDirectory: true)
        let worktreeName = "prompt-demo"
        let worktreeURL = repoURL.appendingPathComponent(worktreeName, isDirectory: true)
        // git lays down `<repo>/.git/worktrees/<name>/` for a real worktree; create the shape by hand.
        let gitWorktreeDir = repoURL
            .appendingPathComponent(".git/worktrees/\(worktreeName)", isDirectory: true)
        try fm.createDirectory(at: worktreeURL, withIntermediateDirectories: true)
        try fm.createDirectory(at: gitWorktreeDir, withIntermediateDirectories: true)
        defer { try? fm.removeItem(at: repoURL) }

        WorktreePromptStaging.stage(
            "Do the thing.", in: worktreeURL, repoURL: repoURL, worktreeName: worktreeName)

        let promptFile = worktreeURL.appendingPathComponent("PROMPT.md")
        XCTAssertEqual(try String(contentsOf: promptFile, encoding: .utf8), "Do the thing.")

        let excludeFile = gitWorktreeDir.appendingPathComponent("info/exclude")
        let exclude = try String(contentsOf: excludeFile, encoding: .utf8)
        XCTAssertTrue(exclude.contains("PROMPT.md"))
    }

    func testStageDoesNotClobberExistingFile() throws {
        let fm = FileManager.default
        let repoURL = fm.temporaryDirectory.appendingPathComponent(UUID().uuidString, isDirectory: true)
        let worktreeName = "prompt-demo"
        let worktreeURL = repoURL.appendingPathComponent(worktreeName, isDirectory: true)
        try fm.createDirectory(at: worktreeURL, withIntermediateDirectories: true)
        try fm.createDirectory(
            at: repoURL.appendingPathComponent(".git/worktrees/\(worktreeName)", isDirectory: true),
            withIntermediateDirectories: true)
        defer { try? fm.removeItem(at: repoURL) }

        let promptFile = worktreeURL.appendingPathComponent("PROMPT.md")
        try "existing".write(to: promptFile, atomically: true, encoding: .utf8)

        WorktreePromptStaging.stage(
            "new", in: worktreeURL, repoURL: repoURL, worktreeName: worktreeName)

        XCTAssertEqual(try String(contentsOf: promptFile, encoding: .utf8), "existing")
    }
}
