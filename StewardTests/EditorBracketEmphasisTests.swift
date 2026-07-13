import XCTest
import CodeEditSourceEditor
@testable import Steward

/// Regression test for the editor-load crash where restoring a deep caret past an opening bracket
/// killed the app (crash report `Steward-2026-07-13-221254`, an uncaught `NSRangeException` from
/// `-[NSString enumerateSubstringsInRange:]` inside `emphasizeSelectionPairs()`).
///
/// `EditorPane` builds its `TextViewController` with the file's restored `cursorPositions`. Bracket-pair
/// emphasis runs during `loadView()` — before the view is laid out, so the bracket matcher's scan window
/// falls back to the first 4096 characters. A caret restored *beyond* offset 4096, sitting right after a
/// `{`/`[`/`(`, made the matcher build a negative-length `NSRange` (an `NSUInteger` underflow) and throw.
///
/// This drives the controller exactly the way `EditorPane.makeController` does, then forces `loadView` by
/// touching `.view` (as `EditorPane.makeNSViewController` does) **without** laying it out, reproducing the
/// pre-layout window. With the bug present, touching `.view` throws and crashes the test process; fixed,
/// the controller loads and keeps the restored caret.
@MainActor
final class EditorBracketEmphasisTests: XCTestCase {
    private func makeConfiguration() -> SourceEditorConfiguration {
        // Mirrors `EditorPane.configuration`: `bracketPairEmphasis` is left at its `.flash` default, so
        // the emphasis pass that crashed is active.
        SourceEditorConfiguration(
            appearance: .init(
                theme: .darkPlus,
                font: .monospacedSystemFont(ofSize: 12, weight: .regular),
                wrapLines: false
            )
        )
    }

    func test_loadingFileWithDeepCaretAfterOpeningBracketDoesNotCrash() throws {
        // A multi-line file (real code, not one long line) longer than the 4096 pre-layout scan
        // window, with an opening brace deep inside it. Multi-line matters: before layout the visible
        // range is just the first line, so the matcher's scan window collapses to ~4096. On a single
        // line the visible range would span the whole document and mask the bug.
        let leadingLines = String(repeating: "x\n", count: 3000) // 6000 chars, 3000 lines
        let text = leadingLines + "{" + String(repeating: "y", count: 100)
        let braceOffset = leadingLines.utf16.count // 6000
        // Caret immediately after the `{` (offset 6001) — well past ~4096, so the buggy matcher scans
        // `NSRange(location: 6001, length: 4098 - 6001)`, an NSUInteger underflow, and throws.
        let caret = braceOffset + 1

        let controller = TextViewController(
            string: text,
            language: .default,
            configuration: makeConfiguration(),
            cursorPositions: [CursorPosition(range: NSRange(location: caret, length: 0))]
        )

        // Forces `loadView()` — where bracket emphasis runs — with no frame set, i.e. the pre-layout
        // window that triggered the crash. This is the line that threw before the fix.
        XCTAssertNotNil(controller.view)
        XCTAssertEqual(controller.cursorPositions.first?.range.location, caret)
    }
}
