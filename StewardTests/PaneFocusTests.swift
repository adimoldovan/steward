import XCTest
import AppKit
@testable import Steward

/// Unit tests for `PaneFocusModel.focus(_:)` — the programmatic pane focusing behind the ⌘1/⌘2/⌘3
/// shortcuts (f-159) — and for the `PaneFocusShortcut` table those shortcuts are built from.
///
/// The assertions land on the *responder* side (did the view actually become first responder, did an
/// unfocusable pane refuse) rather than on the published `active`: mapping a first responder to a
/// pane goes through `recompute()`, whose key-window rule can't be exercised here — the test host
/// runs in the background, so `makeKeyAndOrderFront` doesn't make a window key (and forcing the app
/// active would yank focus off whoever is at the machine).
///
/// `@MainActor` to match `PaneFocusModel`'s isolation.
@MainActor
final class PaneFocusTests: XCTestCase {
    /// Windows created by a test, closed in `tearDown` so none is left behind.
    private var windows: [NSWindow] = []

    override func tearDown() async throws {
        windows.forEach { $0.close() }
        windows = []
    }

    /// An off-screen window hosting `view`. `NSView.window` must be non-nil for `makeFirstResponder`
    /// to mean anything, so the views need a real window even though it's never ordered on screen.
    private func makeWindow(hosting view: NSView) -> NSWindow {
        let window = NSWindow(
            contentRect: NSRect(x: -10_000, y: -10_000, width: 200, height: 200),
            styleMask: [.titled], backing: .buffered, defer: true
        )
        // A programmatically created NSWindow defaults to `isReleasedWhenClosed`, which under ARC
        // makes `tearDown`'s `close()` an over-release — every window-using test crashed on it.
        window.isReleasedWhenClosed = false
        window.contentView?.addSubview(view)
        windows.append(window)
        return window
    }

    /// A view that takes focus, standing in for a terminal or the editor's text view.
    private final class FocusableView: NSView {
        override var acceptsFirstResponder: Bool { true }
    }

    /// The happy path: focusing a registered, window-attached pane makes its view first responder.
    func testFocusMakesRegisteredViewFirstResponder() {
        let model = PaneFocusModel()
        let view = FocusableView(frame: NSRect(x: 0, y: 0, width: 100, height: 100))
        let window = makeWindow(hosting: view)
        model.register(view, as: .claude)

        XCTAssertTrue(model.focus(.claude))
        XCTAssertIdentical(window.firstResponder, view)
    }

    /// The editor's shape: it registers the *container* view (so a click anywhere in the pane — gutter,
    /// find bar — lights the highlight) but focus must land on the text view inside it. Without the
    /// `focusTarget` split this still "succeeds" — `makeFirstResponder` doesn't consult
    /// `acceptsFirstResponder` — while keystrokes go nowhere and the previously focused pane has
    /// already lost focus, so the `acceptsFirstResponder` assertion is the one that catches it.
    func testFocusLandsOnTheFocusTargetNotTheRegisteredContainer() {
        let model = PaneFocusModel()
        let container = NSView(frame: NSRect(x: 0, y: 0, width: 100, height: 100))
        let text = FocusableView(frame: container.bounds)
        container.addSubview(text)
        let window = makeWindow(hosting: container)
        model.register(container, as: .editor, focusTarget: text)

        XCTAssertTrue(model.focus(.editor))
        XCTAssertIdentical(window.firstResponder, text)
        XCTAssertTrue((window.firstResponder as? NSView)?.acceptsFirstResponder == true)
    }

    /// A pane with no registered view — the editor while a non-text file (or nothing) is open — is
    /// refused rather than stealing focus from whatever holds it.
    func testFocusUnregisteredPaneIsRefused() {
        let model = PaneFocusModel()
        let claude = FocusableView(frame: NSRect(x: 0, y: 0, width: 100, height: 100))
        let window = makeWindow(hosting: claude)
        model.register(claude, as: .claude)
        XCTAssertTrue(model.focus(.claude))

        XCTAssertFalse(model.focus(.editor))
        XCTAssertIdentical(window.firstResponder, claude)
    }

    /// Unregistering a pane (it unmounted) drops both its registration and its focus target: focusing
    /// it is a no-op, not a focus move onto a view that's no longer on screen.
    func testFocusAfterUnregisterIsRefused() {
        let model = PaneFocusModel()
        let container = NSView(frame: NSRect(x: 0, y: 0, width: 100, height: 100))
        let text = FocusableView(frame: container.bounds)
        container.addSubview(text)
        _ = makeWindow(hosting: container)
        model.register(container, as: .editor, focusTarget: text)
        XCTAssertTrue(model.focus(.editor))

        model.unregister(.editor)
        XCTAssertFalse(model.focus(.editor))
    }

    /// Re-registering a pane *without* a focus target drops the previous one, so focus can't keep
    /// landing on a view the pane no longer uses.
    func testReregisteringWithoutFocusTargetClearsTheOldOne() {
        let model = PaneFocusModel()
        let container = NSView(frame: NSRect(x: 0, y: 0, width: 100, height: 100))
        let text = FocusableView(frame: container.bounds)
        container.addSubview(text)
        _ = makeWindow(hosting: container)
        model.register(container, as: .editor, focusTarget: text)

        let replacement = FocusableView(frame: NSRect(x: 0, y: 0, width: 100, height: 100))
        let window = makeWindow(hosting: replacement)
        model.register(replacement, as: .editor)

        XCTAssertTrue(model.focus(.editor))
        XCTAssertIdentical(window.firstResponder, replacement)
    }

    /// A pane whose focus target has been deallocated is refused — it must **not** fall back to the
    /// registered container, which for the editor is the view that swallows typing. The container is
    /// kept alive here precisely so the fallback would succeed if it existed.
    func testFocusWithDeadFocusTargetIsRefused() {
        let model = PaneFocusModel()
        let container = NSView(frame: NSRect(x: 0, y: 0, width: 100, height: 100))
        let window = makeWindow(hosting: container)
        let before = window.firstResponder
        weak var deadTarget: FocusableView?
        autoreleasepool {
            let text = FocusableView(frame: container.bounds)
            container.addSubview(text)
            deadTarget = text
            model.register(container, as: .editor, focusTarget: text)
            text.removeFromSuperview()
        }
        // Stated outright: if AppKit still retains the target, the assertions below would pass (or
        // fail) for reasons that have nothing to do with the fallback this test exists to forbid.
        XCTAssertNil(deadTarget, "the focus target must be deallocated for this test to mean anything")

        XCTAssertFalse(model.focus(.editor))
        XCTAssertIdentical(window.firstResponder, before)
    }

    /// A view that refuses first-responder status is refused here too. `makeFirstResponder` would
    /// otherwise park focus on it and report success — the silent, focus-stealing failure that the
    /// editor's container view caused before it registered a focus target.
    func testFocusNonFocusableViewIsRefused() {
        let model = PaneFocusModel()
        let view = NSView(frame: NSRect(x: 0, y: 0, width: 100, height: 100))
        let window = makeWindow(hosting: view)
        let before = window.firstResponder
        model.register(view, as: .shell)

        XCTAssertFalse(model.focus(.shell))
        XCTAssertIdentical(window.firstResponder, before)
    }

    /// A registered view that isn't in a window yet (a pane mounted before the window exists on cold
    /// launch) is refused — `makeFirstResponder` would have nothing to act on.
    func testFocusViewWithoutWindowIsRefused() {
        let model = PaneFocusModel()
        let view = FocusableView(frame: NSRect(x: 0, y: 0, width: 100, height: 100))
        model.register(view, as: .shell)

        XCTAssertFalse(model.focus(.shell))
    }

    // MARK: - The shortcut table

    /// ⌘1/⌘2/⌘3 map to editor/claude/shell, in the order the panes read on screen. Pinned because
    /// nothing else would catch a silent remap when someone edits the table.
    func testShortcutTableMapsDigitsToPanesInScreenOrder() {
        XCTAssertEqual(PaneFocusShortcut.all.map(\.pane), [.editor, .claude, .shell])
        XCTAssertEqual(PaneFocusShortcut.all.map(\.key.character), ["1", "2", "3"])
        XCTAssertEqual(PaneFocusShortcut.all.map(\.display), ["⌘1", "⌘2", "⌘3"])
    }

    /// Every focusable pane has a shortcut, and each appears exactly once. A missing pane would ship
    /// unreachable from the keyboard; a duplicate would silently drop a row from the `ForEach` that
    /// builds the hidden shortcut buttons (they're identified by pane), losing a shortcut with no
    /// warning. Both also back `PaneFocusShortcut.hint(for:)` never falling back to its empty string.
    func testShortcutTableHasOneEntryPerPane() {
        XCTAssertEqual(Set(PaneFocusShortcut.all.map(\.pane)), Set(FocusablePane.allCases))
        XCTAssertEqual(Set(PaneFocusShortcut.all.map(\.pane)).count, PaneFocusShortcut.all.count)
        for shortcut in PaneFocusShortcut.all {
            XCTAssertEqual(PaneFocusShortcut.forPane(shortcut.pane)?.display, shortcut.display)
        }
    }

    /// Every pane-focus key is reserved at bare ⌘, so a workspace command (#90) can't be configured to
    /// shadow one — the two would register the same key equivalent and only one would ever fire.
    func testShortcutKeysAreReservedAgainstWorkspaceCommands() {
        for shortcut in PaneFocusShortcut.all {
            XCTAssertEqual(CommandShortcut.parse("cmd+\(shortcut.key.character)"), .failure(.reservedKey),
                           "⌘\(shortcut.key.character) should be reserved against workspace commands")
        }
    }
}
