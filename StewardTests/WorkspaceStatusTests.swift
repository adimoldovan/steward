import SwiftUI
import XCTest
@testable import Steward

/// Unit tests for `WorkspaceStatus` — the sidebar rows' state mapping. Since f-204 the state is carried
/// by the row name's color rather than a dot, so the mapping (and the VoiceOver label that has to match
/// it, color being invisible to VoiceOver) is the whole indicator.
@MainActor
final class WorkspaceStatusTests: XCTestCase {
    /// A running workspace is the unmarked case: ordinary primary text, no color of its own.
    func testRunningReadsAsPrimaryText() {
        let status = WorkspaceStatus(isRunning: true, needsAttention: false)

        XCTAssertEqual(status.nameStyle, .running)
        XCTAssertEqual(status.label, "Running")
    }

    /// An idle workspace mutes — the subtle replacement for the old gray dot.
    func testIdleIsMuted() {
        let status = WorkspaceStatus(isRunning: false, needsAttention: false)

        XCTAssertEqual(status.nameStyle, .idle)
        XCTAssertEqual(status.label, "Stopped")
    }

    /// Attention (#33) wins over both, running or not: it's the state the user must act on.
    func testAttentionWinsOverRunningAndIdle() {
        for isRunning in [true, false] {
            let status = WorkspaceStatus(isRunning: isRunning, needsAttention: true)

            XCTAssertEqual(status.nameStyle, .attention, "isRunning: \(isRunning)")
            XCTAssertEqual(status.label, "Needs attention", "isRunning: \(isRunning)")
        }
    }

    /// The fills themselves: running is the *brighter* of the two ordinary states, and both are
    /// hierarchical rather than static colors (a static color wouldn't invert on the selected row).
    /// Asserted on `Fill` rather than the type-erased `AnyShapeStyle`, which can't tell primary from
    /// secondary — swapping the two arms would otherwise pass silently.
    func testFillsMapToTheIntendedStyles() {
        XCTAssertEqual(WorkspaceStatus.NameStyle.running.fill, .hierarchicalPrimary)
        XCTAssertEqual(WorkspaceStatus.NameStyle.idle.fill, .hierarchicalSecondary)
        XCTAssertEqual(WorkspaceStatus.NameStyle.attention.fill, .color(.orange))
    }

    /// The VoiceOver label pairs the row's name with its state, so the color-only signal is announced.
    func testAccessibilityLabelPairsNameWithState() {
        let status = WorkspaceStatus(isRunning: false, needsAttention: false)

        XCTAssertEqual(status.accessibilityLabel(for: "steward"), "steward, Stopped")
    }

    /// The mapping is resolved from the shared manager by workspace id: a workspace with no session is
    /// idle, and a claude bell (not foreground) flips it to attention.
    func testStatusResolvesFromSessionManager() {
        let manager = TerminalSessionManager()
        let workspace = Workspace(id: "a", name: "a", path: "/steward-tests/does-not-exist/a")

        var status = WorkspaceStatus(id: workspace.id, sessions: manager)
        XCTAssertEqual(status.nameStyle, .idle)
        XCTAssertEqual(status.label, "Stopped")

        manager.session(for: workspace).claude.terminalView.onBell?()

        status = WorkspaceStatus(id: workspace.id, sessions: manager)
        XCTAssertEqual(status.nameStyle, .attention)
        XCTAssertEqual(status.label, "Needs attention")
    }
}
