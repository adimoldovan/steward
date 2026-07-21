import SwiftUI

/// The small colored status dot used by the terminal pane header — a filled circle with a VoiceOver
/// label. The color is supplied by the caller; only the rendering is shared. The sidebar rows used to
/// draw one too, until f-204 traded their dots for a colored row name (see `WorkspaceStatus`). The
/// header keeps its dot deliberately: it reports one pane's own process (including a startup failure)
/// next to that pane's start/stop controls, not the workspace-level state the sidebar summarizes.
struct StatusDot: View {
    let color: Color
    let label: String

    var body: some View {
        Circle()
            .fill(color)
            .frame(width: 8, height: 8)
            .accessibilityLabel(label)
    }
}
