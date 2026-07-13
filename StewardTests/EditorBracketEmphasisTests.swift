import AppKit
import XCTest
import CodeEditSourceEditor
@testable import Steward

/// Regression test for the editor-load crash where restoring a deep caret past an opening bracket
/// killed the app (crash report `Steward-2026-07-13-221254`, an uncaught `NSRangeException` from
/// `-[NSString enumerateSubstringsInRange:]` inside `emphasizeSelectionPairs()`).
///
/// The crash is in CodeEditSourceEditor's bracket-pair matcher: it scans from the caret up to
/// `min(visibleRange.max + 4096, documentEnd)`, with no guard against the caret sitting *past* that
/// limit. Setting a caret **outside the visible range** — restoring a deep caret on switch-back, a
/// find-jump — makes `limit - from` go negative, underflow `NSUInteger`, and throw. Emphasis runs
/// synchronously the moment the caret is set, *before* any scroll can bring the caret into view, so
/// the crash can't be dodged by reordering the restore (a prior attempt proved this — even a
/// post-layout `setCursorPositions(scrollToVisible: true)` still threw).
///
/// Steward carried a guard for this in a *vendored* copy of the package. f-190 un-vendored the package
/// (back to stock 0.15.2) and removed the crash trigger instead: `EditorPane` turns bracket-pair
/// emphasis **off** in its configuration, so the matcher never runs. This test pins that: with
/// emphasis disabled, setting a deep caret past a bracket — pre- or post-layout — does not crash.
@MainActor
final class EditorBracketEmphasisTests: XCTestCase {
    /// Mirrors `EditorPane.Coordinator.configuration`: bracket-pair emphasis disabled, which is what
    /// keeps the matcher (and its unguarded range math) from ever running.
    private func makeConfiguration() -> SourceEditorConfiguration {
        SourceEditorConfiguration(
            appearance: .init(
                theme: .darkPlus,
                font: .monospacedSystemFont(ofSize: 12, weight: .regular),
                wrapLines: false,
                bracketPairEmphasis: nil
            )
        )
    }

    /// The real regression guard: the crash-avoidance hinges entirely on `EditorPane`'s **actual**
    /// configuration keeping bracket-pair emphasis off. Assert the config the app builds, not just a
    /// local one — if a future change flips it back to the `.flash` default, the matcher runs again and
    /// the deep-caret `NSRangeException` (`Steward-2026-07-13-221254`) returns. (`DiffPane` disables it
    /// too, but its config is private and it never sets a deep caret, so this pins the risky path.)
    func test_editorPaneConfigurationKeepsBracketEmphasisOff() {
        let editable = EditorPane.Coordinator().configuration(isEditable: true, wrapLines: false)
        let readOnly = EditorPane.Coordinator().configuration(isEditable: false, wrapLines: true)
        XCTAssertNil(editable.appearance.bracketPairEmphasis, "EditorPane must keep bracket emphasis off")
        XCTAssertNil(readOnly.appearance.bracketPairEmphasis, "…in every configuration variant")
    }

    /// A multi-line file (real code, not one long line) longer than the ~4096-char scan window, with an
    /// opening brace deep inside it, and the caret immediately after that brace — the exact shape that
    /// underflowed the matcher. Multi-line matters: it keeps the visible range short so the scan window
    /// stays ~4096; a single long line would span the whole document and mask the bug.
    private func deepBracketDocument() -> (text: String, caret: Int) {
        let leadingLines = String(repeating: "x\n", count: 3000) // 6000 chars, 3000 lines
        let text = leadingLines + "{" + String(repeating: "y", count: 100)
        let braceOffset = leadingLines.utf16.count // 6000
        return (text, braceOffset + 1) // caret just after the `{`, at 6001 — well past ~4096
    }

    /// The pre-layout window the old code crashed in: build the controller the way `EditorPane` does
    /// (empty string, storage bound, no initial cursor), force `loadView` by touching `.view` without
    /// laying it out, then set the deep caret. With emphasis disabled this is inert; with it enabled
    /// (the pre-f-190 default) touching `.view`/setting the caret threw.
    func test_deepCaretPreLayoutDoesNotCrashWithEmphasisDisabled() throws {
        let (text, caret) = deepBracketDocument()
        let storage = NSTextStorage(string: text)

        let controller = TextViewController(
            string: "",
            language: .default,
            configuration: makeConfiguration(),
            cursorPositions: []
        )
        controller.textView.setTextStorage(storage)
        XCTAssertNotNil(controller.view) // forces loadView, pre-layout

        controller.setCursorPositions([CursorPosition(range: NSRange(location: caret, length: 0))])
        XCTAssertEqual(controller.cursorPositions.first?.range.location, caret)
    }

    /// The post-layout restore path (`EditorPane.Coordinator.restore` runs in `controllerDidAppear`):
    /// host the controller in an offscreen window, lay it out, then set the deep caret. Before f-190
    /// this still threw — the laid-out visible range covered only the top of the document, far from the
    /// deep caret, so the matcher underflowed regardless of layout. With emphasis disabled it's safe.
    func test_deepCaretAfterLayoutDoesNotCrashWithEmphasisDisabled() throws {
        let (text, caret) = deepBracketDocument()
        let storage = NSTextStorage(string: text)

        let controller = TextViewController(
            string: "",
            language: .default,
            configuration: makeConfiguration(),
            cursorPositions: []
        )
        controller.textView.setTextStorage(storage)

        let window = NSWindow(
            contentRect: NSRect(x: 0, y: 0, width: 600, height: 400),
            styleMask: [.titled],
            backing: .buffered,
            defer: false
        )
        window.contentViewController = controller
        controller.view.frame = NSRect(x: 0, y: 0, width: 600, height: 400)
        controller.view.layoutSubtreeIfNeeded()

        controller.setCursorPositions([CursorPosition(range: NSRange(location: caret, length: 0))], scrollToVisible: false)
        XCTAssertEqual(controller.cursorPositions.first?.range.location, caret)
    }
}
