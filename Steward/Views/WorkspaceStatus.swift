import SwiftUI

/// The running state a sidebar row conveys, resolved from the shared session manager for a workspace
/// id. `WorkspaceRow` and `WorktreeRow` computed identical `isRunning`/`needsAttention` plus the same
/// style/label mapping; this holds that logic once so the two rows can't drift. Attention (orange) wins
/// — it's the state the user must act on (#33) — then a running workspace reads as ordinary primary
/// text, and an idle one is muted (f-204 replaced the rows' status dots with exactly this).
@MainActor
struct WorkspaceStatus {
    let isRunning: Bool
    let needsAttention: Bool

    init(id: Workspace.ID, sessions: TerminalSessionManager) {
        isRunning = sessions.runningWorkspaceIDs.contains(id)
        needsAttention = sessions.attentionWorkspaceIDs.contains(id)
    }

    /// Direct init over the two flags, so the style/label mapping can be exercised without spawning
    /// real sessions (a running workspace otherwise needs live processes).
    init(isRunning: Bool, needsAttention: Bool) {
        self.isRunning = isRunning
        self.needsAttention = needsAttention
    }

    /// How a row's primary label is drawn — the state indicator itself since f-204 dropped the dots.
    /// Running is deliberately the *absence* of a signal (ordinary text): most workspaces are running
    /// most of the time, so only the two states worth noticing get a style of their own.
    enum NameStyle {
        case attention, running, idle
    }

    var nameStyle: NameStyle {
        if needsAttention { return .attention }
        return isRunning ? .running : .idle
    }

    /// VoiceOver description of `nameStyle` — the state is otherwise carried by color alone, which
    /// VoiceOver can't read. Derived from the style rather than re-deciding precedence, so the two
    /// can't disagree and a new `NameStyle` case is a compile error here.
    var label: String {
        switch nameStyle {
        case .attention: return "Needs attention"
        case .running: return "Running"
        case .idle: return "Stopped"
        }
    }

    /// The row's VoiceOver label: its name plus the state the color conveys. Built here rather than at
    /// each row so the two sidebar rows announce state identically.
    func accessibilityLabel(for name: String) -> String {
        "\(name), \(label)"
    }
}

extension WorkspaceStatus.NameStyle {
    /// What a name is filled with, kept as an `Equatable` value rather than only the type-erased
    /// `AnyShapeStyle` below — two different `AnyShapeStyle`s are indistinguishable to a test (even
    /// `HierarchicalShapeStyle.primary` and `.secondary` stringify identically), so the mapping would
    /// otherwise be unassertable and could invert unnoticed.
    enum Fill: Equatable {
        /// SwiftUI's *hierarchical* primary/secondary, not `Color.primary`/`Color.secondary`: a static
        /// color opts the label out of the recoloring SwiftUI applies on the accent-filled selected
        /// row, leaving a dark name on blue.
        case hierarchicalPrimary, hierarchicalSecondary
        case color(Color)
    }

    var fill: Fill {
        switch self {
        case .attention: return .color(.orange)
        case .running: return .hierarchicalPrimary
        case .idle: return .hierarchicalSecondary
        }
    }

    /// The shape style to draw the row name in.
    var shapeStyle: AnyShapeStyle {
        switch fill {
        case .hierarchicalPrimary: return AnyShapeStyle(HierarchicalShapeStyle.primary)
        case .hierarchicalSecondary: return AnyShapeStyle(HierarchicalShapeStyle.secondary)
        case .color(let color): return AnyShapeStyle(color)
        }
    }
}
