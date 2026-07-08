import SwiftUI

/// A small colour-tinted capsule marking a pull request's state or attribute: "Draft"/"Review" in the
/// pull-requests pane (#76), or "Merged"/"Closed" next to a worktree row's `PR #NNN` line (f-119). The
/// caller picks the words and tint; this only fixes the chip's shape and treatment so every PR badge
/// reads as the same kind of thing and the two call sites can't drift apart. Mirrors the issues pane's
/// `LabelChip`, but with a caller-supplied fixed tint rather than a per-item GitHub colour.
struct PullRequestBadge: View {
    let text: String
    let tint: Color

    var body: some View {
        Text(text)
            .font(.caption2)
            .lineLimit(1)
            .padding(.horizontal, 5)
            .padding(.vertical, 1)
            .background(Capsule().fill(tint.opacity(0.22)))
            .overlay(Capsule().strokeBorder(tint.opacity(0.5)))
    }
}
