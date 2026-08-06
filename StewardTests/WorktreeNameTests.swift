import XCTest
@testable import Steward

/// Unit tests for the editable worktree-name rules introduced with the New Worktree sheet (f-104):
/// `WorktreeName` validation and name derivation from a prompt's text or its file name.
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

    func testSuggestedNameSlugsFirstLine() {
        XCTAssertEqual(WorktreeName.suggestedName(forPromptText: "Fix login"), "fix-login")
        XCTAssertEqual(
            WorktreeName.suggestedName(forPromptText: "Refactor__the  Parser!"),
            "refactor-the-parser")
    }

    /// The name is derived from the first *usable* line only — leading blank lines are skipped and
    /// later lines are ignored.
    func testSuggestedNameUsesFirstNonBlankLineOnly() {
        XCTAssertEqual(
            WorktreeName.suggestedName(forPromptText: "\n  \nFix login\nand more detail below"),
            "fix-login")
    }

    /// A generic `prompt-N` marker line (a leftover of prompt-file naming) is skipped, so the name comes
    /// from the first line that actually describes the change (f-128).
    func testSuggestedNameSkipsGenericPromptMarkerLine() {
        XCTAssertEqual(
            WorktreeName.suggestedName(forPromptText: "Prompt 1\nAdd drag and drop"),
            "add-drag-and-drop")
        XCTAssertEqual(
            WorktreeName.suggestedName(forPromptText: "prompt-2\nFix login"), "fix-login")
        XCTAssertEqual(WorktreeName.suggestedName(forPromptText: "prompt\nFix login"), "fix-login")
    }

    /// A line that only *starts* with a `prompt-N`-like word but carries real content isn't a marker —
    /// its slug isn't purely `prompt-<digits>` — so it's used as-is.
    func testSuggestedNameKeepsLineWithContentAfterPromptWord() {
        XCTAssertEqual(
            WorktreeName.suggestedName(forPromptText: "Prompt engineering guide"),
            "prompt-engineering-guide")
    }

    /// Text whose only meaningful line is a `prompt-N` marker yields no suggestion (empty), so the name
    /// field just asks for one.
    func testSuggestedNameEmptyWhenOnlyMarker() {
        XCTAssertEqual(WorktreeName.suggestedName(forPromptText: "Prompt 3"), "")
    }

    /// Wholly blank text yields no suggestion (empty string), so the name field just asks for one rather
    /// than pre-filling a meaningless default.
    func testSuggestedNameEmptyForBlankText() {
        XCTAssertEqual(WorktreeName.suggestedName(forPromptText: ""), "")
        XCTAssertEqual(WorktreeName.suggestedName(forPromptText: "   \n\t\n  "), "")
    }

    /// A first line that slugs to nothing (all punctuation) yields no suggestion.
    func testSuggestedNameEmptyWhenFirstLineSlugsEmpty() {
        XCTAssertEqual(WorktreeName.suggestedName(forPromptText: "!!! ???"), "")
    }

    /// CRLF line endings split the same as LF (`Character.isNewline` treats `\r\n` as one separator), so
    /// a Windows-authored prompt derives from its true first line, not a `\r`-polluted one.
    func testSuggestedNameHandlesCRLFLineEndings() {
        XCTAssertEqual(
            WorktreeName.suggestedName(forPromptText: "Fix login\r\nand more"), "fix-login")
    }

    /// Leading punctuation on the first line (e.g. a Markdown bullet) is trimmed off the slug rather than
    /// leaking a leading dash into the name.
    func testSuggestedNameTrimsLeadingPunctuationFromFirstLine() {
        XCTAssertEqual(WorktreeName.suggestedName(forPromptText: "- Fix login"), "fix-login")
    }

    /// A long first line is capped so the derived name stays a tidy, valid branch/folder — and never
    /// ends on a trailing dash left by the cut.
    func testSuggestedNameCapsLongFirstLine() {
        let long = String(repeating: "alpha bravo ", count: 40)
        let name = WorktreeName.suggestedName(forPromptText: long)
        XCTAssertLessThanOrEqual(name.count, 40)
        XCTAssertFalse(name.hasSuffix("-"))
        XCTAssertTrue(WorktreeName.isValid(name))
    }

    /// A non-empty suggestion is always a valid worktree name; some inputs (punctuation-only) yield an
    /// empty suggestion, which is fine.
    func testSuggestedNameIsAlwaysValidWhenNonEmpty() {
        for text in ["Fix login", "!!!", "..dots..", "weird~name*", "a", String(repeating: "x", count: 300)] {
            let name = WorktreeName.suggestedName(forPromptText: text)
            if !name.isEmpty {
                XCTAssertTrue(WorktreeName.isValid(name), "suggestion for \(text) should be valid")
            }
        }
    }

    // MARK: - WorktreeName.suggestedName(forFileName:)

    /// A prompt file names the worktree after its basename, extension dropped and slugged (f-240).
    func testSuggestedNameFromFileNameSlugsTheStem() {
        XCTAssertEqual(WorktreeName.suggestedName(forFileName: "Fix Login.md"), "fix-login")
        XCTAssertEqual(WorktreeName.suggestedName(forFileName: "add_export.txt"), "add-export")
        XCTAssertEqual(WorktreeName.suggestedName(forFileName: "notes"), "notes")
    }

    /// A generic `prompt-N` file name says nothing about the change, so it yields no suggestion and the
    /// caller falls back to the prompt text — the same rule `suggestedName(forPromptText:)` applies to a
    /// marker line.
    func testSuggestedNameFromFileNameSkipsGenericMarkers() {
        XCTAssertEqual(WorktreeName.suggestedName(forFileName: "prompt.md"), "")
        XCTAssertEqual(WorktreeName.suggestedName(forFileName: "Prompt 1.md"), "")
        XCTAssertEqual(WorktreeName.suggestedName(forFileName: "prompt-2.txt"), "")
        XCTAssertEqual(WorktreeName.suggestedName(forFileName: "prompt-fix-login.md"), "prompt-fix-login")
    }

    /// Unusable file names (punctuation only, no stem) yield no suggestion; anything non-empty is a valid
    /// worktree name, including a long or dotted stem.
    func testSuggestedNameFromFileNameIsEmptyOrValid() {
        XCTAssertEqual(WorktreeName.suggestedName(forFileName: "!!!.md"), "")
        XCTAssertEqual(WorktreeName.suggestedName(forFileName: ".prompt.md"), "")
        for fileName in ["Fix Login.md", "v1.2 release notes.markdown", String(repeating: "x", count: 300) + ".md"] {
            let name = WorktreeName.suggestedName(forFileName: fileName)
            XCTAssertFalse(name.isEmpty, "\(fileName) should suggest a name")
            XCTAssertLessThanOrEqual(name.count, 40, "suggestion for \(fileName) should be capped")
            XCTAssertTrue(WorktreeName.isValid(name), "suggestion for \(fileName) should be valid")
        }
    }
}
