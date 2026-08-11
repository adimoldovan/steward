import SwiftUI

/// The Activity pane (f-242): a read-only list of the commands Steward ran on this workspace's behalf —
/// auto-pull, the git reads, worktree creation, and the `gh`/`fizzy` calls behind the issues, cards, PR,
/// and CI panes. It exists because all of that was invisible: an auto-pull that quietly stopped working
/// looked exactly like a workspace that was up to date.
///
/// Sits along the bottom of the middle column on every workspace and is **collapsed by default**, so it
/// costs a header row until asked for. The collapsed header deliberately shows no count: a badge would
/// mean observing `ActivityLog` while shut, and every background command would then re-render the pane
/// for a number nobody is reading. The observation lives in `ActivityList`, which only exists while
/// expanded.
///
/// `expanded` is owned by `WorkspaceView`, not held here, because the two states are different layouts —
/// see `WorkspaceView.middleColumn`. Expanded, this view fills a `SplitView` pane and the list takes
/// whatever height the user has dragged it to; collapsed, it's just the header.
struct ActivityPane: View {
    /// Workspace root — the key the log files launches under. Expect an already-`~`-expanded file URL
    /// (see `Workspace.expandedPath`), the same value the panes and readers pass to the CLIs.
    let root: URL

    @Binding var expanded: Bool

    var body: some View {
        VStack(spacing: 0) {
            header
            if expanded {
                Divider()
                ActivityList(root: root)
            }
        }
    }

    /// The tappable header. Driven by our own chevron rather than a `DisclosureGroup` for the reasons
    /// `ChangedFilesView.sectionHeader` documents — an always-visible arrow and a full-width click
    /// target — and styled to match it.
    private var header: some View {
        HStack(spacing: 4) {
            Image(systemName: "chevron.right")
                .font(.caption.weight(.semibold))
                .foregroundStyle(.secondary)
                .rotationEffect(.degrees(expanded ? 90 : 0))
            Text("Activity")
                .font(.callout)
            Spacer(minLength: 0)
        }
        .padding(.horizontal, 8)
        .padding(.vertical, 5)
        .contentShape(Rectangle())
        .onTapGesture { withAnimation(.snappy(duration: 0.15)) { expanded.toggle() } }
        .help(expanded ? "Collapse Activity" : "Expand Activity")
        .accessibilityElement(children: .combine)
        .accessibilityIdentifier("activity-pane-header")
        .accessibilityLabel("Activity")
        .accessibilityValue(expanded ? "expanded" : "collapsed")
        .accessibilityAddTraits(.isButton)
        .accessibilityAction { expanded.toggle() }
    }
}

/// The expanded list itself, split out so `ActivityLog` is observed only while the pane is open (see
/// `ActivityPane`). Newest launch first.
private struct ActivityList: View {
    /// The log key for this workspace, resolved here rather than inside `ActivityLog.entries(forKey:)`.
    /// Resolving symlinks hits the filesystem, and the read happens from `body`, which re-runs on every
    /// command recorded anywhere — so keeping the resolve out of the lookup stops it repeating per row
    /// and per store access. A recorded command re-evaluates `body` without re-initialising the struct,
    /// so the stored key survives and no resolve happens then; it re-runs only when the parent rebuilds
    /// this view value. That's a handful of cached `lstat`s, and only while the pane is open.
    private let key: String

    @ObservedObject private var log = ActivityLog.shared

    init(root: URL) { self.key = ActivityLog.key(for: root) }

    var body: some View {
        let entries = log.entries(forKey: key)
        if entries.isEmpty {
            Text("Nothing run yet.")
                .font(.caption)
                .foregroundStyle(.secondary)
                .frame(maxWidth: .infinity, maxHeight: .infinity)
        } else {
            List(entries) { ActivityRow(entry: $0) }
                .listStyle(.plain)
        }
    }
}

/// One launch: a single-line summary that discloses its captured output.
private struct ActivityRow: View {
    let entry: ActivityEntry

    var body: some View {
        DisclosureGroup {
            Text(entry.output.isEmpty ? "No output." : entry.output)
                .font(.system(.caption, design: .monospaced))
                .foregroundStyle(entry.output.isEmpty ? .secondary : .primary)
                .textSelection(.enabled)
                .frame(maxWidth: .infinity, alignment: .leading)
        } label: {
            HStack(spacing: 6) {
                Image(systemName: entry.outcome.isFailure ? "xmark.circle.fill" : "checkmark.circle")
                    .foregroundStyle(entry.outcome.isFailure ? .red : .secondary)
                Text(entry.command)
                    .lineLimit(1)
                    .truncationMode(.middle)
                Spacer(minLength: 4)
                Text(statusLabel)
                    .foregroundStyle(entry.outcome.isFailure ? .red : .secondary)
                Text(durationLabel)
                    .foregroundStyle(.secondary)
                    .monospacedDigit()
                Text(entry.startedAt, format: .dateTime.hour().minute().second())
                    .foregroundStyle(.secondary)
                    .monospacedDigit()
            }
            .font(.caption)
            .help(entry.command)
        }
    }

    /// The exit status, shown only when it says something a clean run doesn't.
    private var statusLabel: String {
        switch entry.outcome {
        case .exited(0): ""
        case let .exited(status): "exit \(status)"
        // The launcher's own message is in `output`, where the disclosure shows it.
        case .launchFailed: "launch failed"
        case .timedOut: "timed out"
        }
    }

    /// Sub-second runs — most git reads — read better in milliseconds than as "0.0s".
    private var durationLabel: String {
        entry.duration < 1
            ? "\(Int((entry.duration * 1000).rounded()))ms"
            : String(format: "%.1fs", entry.duration)
    }
}
