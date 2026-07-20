import XCTest
@testable import Steward

/// Unit tests for `ShortcutFocusGate` — the focus rule behind the file column's hidden ⌘-shortcuts,
/// Cmd-S (#24) and Cmd-W (f-161). Pure, so the rule is pinned without driving SwiftUI's key
/// equivalents: what these guard against is a gate quietly widening (Cmd-S saving while a terminal
/// has focus) or narrowing (Cmd-W falling through to File ▸ Close and taking the window with it).
final class FileColumnShortcutTests: XCTestCase {
    /// Cmd-S is live only in the editor: a save must land on the buffer being typed in, and a
    /// terminal must keep ⌘S for its own program.
    func testEditorOnlyAdmitsOnlyTheEditor() {
        XCTAssertTrue(ShortcutFocusGate.editorOnly.allows(.editor))
        XCTAssertFalse(ShortcutFocusGate.editorOnly.allows(.claude))
        XCTAssertFalse(ShortcutFocusGate.editorOnly.allows(.shell))
        XCTAssertFalse(ShortcutFocusGate.editorOnly.allows(nil))
    }

    /// Cmd-W is live in the editor *and* in the neutral state — which is where focus lands after
    /// every tab close, so a narrower gate would close the window on the second consecutive press.
    func testNotATerminalAdmitsTheEditorAndNeutralFocus() {
        XCTAssertTrue(ShortcutFocusGate.notATerminal.allows(.editor))
        XCTAssertTrue(ShortcutFocusGate.notATerminal.allows(nil))
    }

    /// Both terminals keep ⌘W for the program running in them, which is the case the gate exists for.
    func testNotATerminalRefusesEveryTerminalPane() {
        for pane in FocusablePane.allCases where pane.isTerminal {
            XCTAssertFalse(ShortcutFocusGate.notATerminal.allows(pane), "\(pane) must keep ⌘W")
        }
    }

    /// The editor is the only non-terminal pane; a fourth pane added without classifying it would
    /// fail here rather than silently changing what ⌘W is live in.
    func testEditorIsTheOnlyNonTerminalPane() {
        XCTAssertEqual(FocusablePane.allCases.filter { !$0.isTerminal }, [.editor])
    }
}
