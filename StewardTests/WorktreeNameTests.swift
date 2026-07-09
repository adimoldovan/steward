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

    func testSuggestedNameSlugsFirstLineAndPrefixes() {
        XCTAssertEqual(WorktreeName.suggestedName(forPromptText: "Fix login"), "prompt-fix-login")
        XCTAssertEqual(
            WorktreeName.suggestedName(forPromptText: "Refactor__the  Parser!"),
            "prompt-refactor-the-parser")
    }

    /// The name is derived from the first *non-blank* line only — leading blank lines are skipped and
    /// later lines are ignored.
    func testSuggestedNameUsesFirstNonBlankLineOnly() {
        XCTAssertEqual(
            WorktreeName.suggestedName(forPromptText: "\n  \nFix login\nand more detail below"),
            "prompt-fix-login")
    }

    /// Wholly blank text yields no suggestion (empty string), so the name field just asks for one rather
    /// than pre-filling a meaningless default.
    func testSuggestedNameEmptyForBlankText() {
        XCTAssertEqual(WorktreeName.suggestedName(forPromptText: ""), "")
        XCTAssertEqual(WorktreeName.suggestedName(forPromptText: "   \n\t\n  "), "")
    }

    /// A non-blank first line that slugs to nothing (all punctuation) collapses to just `prompt`.
    func testSuggestedNameFallsBackWhenFirstLineSlugsEmpty() {
        XCTAssertEqual(WorktreeName.suggestedName(forPromptText: "!!! ???"), "prompt")
    }

    /// CRLF line endings split the same as LF (`Character.isNewline` treats `\r\n` as one separator), so
    /// a Windows-authored prompt derives from its true first line, not a `\r`-polluted one.
    func testSuggestedNameHandlesCRLFLineEndings() {
        XCTAssertEqual(
            WorktreeName.suggestedName(forPromptText: "Fix login\r\nand more"), "prompt-fix-login")
    }

    /// Leading punctuation on the first line (e.g. a Markdown bullet) is trimmed off the slug rather than
    /// leaking a leading dash into the name.
    func testSuggestedNameTrimsLeadingPunctuationFromFirstLine() {
        XCTAssertEqual(WorktreeName.suggestedName(forPromptText: "- Fix login"), "prompt-fix-login")
    }

    /// A long first line is capped so the derived name stays a tidy, valid branch/folder — and never
    /// ends on a trailing dash left by the cut.
    func testSuggestedNameCapsLongFirstLine() {
        let long = String(repeating: "alpha bravo ", count: 40)
        let name = WorktreeName.suggestedName(forPromptText: long)
        XCTAssertTrue(name.hasPrefix("prompt-"))
        XCTAssertLessThanOrEqual(name.count, "prompt-".count + 40)
        XCTAssertFalse(name.hasSuffix("-"))
        XCTAssertTrue(WorktreeName.isValid(name))
    }

    func testSuggestedNameIsAlwaysValidWhenNonEmpty() {
        for text in ["Fix login", "!!!", "..dots..", "weird~name*", "a", String(repeating: "x", count: 300)] {
            let name = WorktreeName.suggestedName(forPromptText: text)
            XCTAssertFalse(name.isEmpty, "suggestion for \(text) should be non-empty")
            XCTAssertTrue(WorktreeName.isValid(name), "suggestion for \(text) should be valid")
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
