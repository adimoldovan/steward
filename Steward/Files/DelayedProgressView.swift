import SwiftUI

/// A `ProgressView` that stays invisible for a short delay before appearing (f-184). Used where a read
/// usually completes fast enough that a spinner would only flicker, but a slow one should still show
/// progress instead of a blank frame. If the host swaps this view out before the delay elapses (the
/// read finished), the spinner never shows.
///
/// Shared by `DiffPane` (waiting on a git diff read) and `FilePreviewPane` (waiting on a file's
/// off-main load before mounting the editor — see there for why the editor can't mount early).
struct DelayedProgressView: View {
    var delay: Duration = .milliseconds(400)

    @State private var visible = false

    var body: some View {
        ZStack {
            Color.clear
            if visible {
                ProgressView()
                    .controlSize(.small)
            }
        }
        .task {
            try? await Task.sleep(for: delay)
            visible = true
        }
    }
}
