import SwiftUI

/// The archive modal (#89): a sheet listing every archived worktree with an unarchive action and a
/// permanent-delete action. Archiving is an app-only soft delete — the worktree stays on disk and in
/// the config (see `Workspace.archivedAt`) — so this is where a user either restores one or disposes
/// of it for good before the 1-week auto-purge does. Reads the list live from the `WorkspaceStore`;
/// unarchive is a pure store mutation done here, while the disk-touching permanent delete
/// (`git worktree remove`) is handed back to the sidebar via `onDelete` so its error handling and
/// in-flight gating live in one place.
struct ArchivedWorktreesView: View {
    @ObservedObject var store: WorkspaceStore

    /// Ids whose permanent delete is in flight, so that row shows a spinner and its buttons disable —
    /// mirrors the sidebar's `removingWorktreeIDs`.
    let deletingIDs: Set<Workspace.ID>

    /// Permanently delete an archived worktree — routed back to the sidebar, which runs
    /// `git worktree remove` (no force here: git refuses a dirty tree and the message is surfaced).
    let onDelete: (Workspace) -> Void

    @Environment(\.dismiss) private var dismiss

    var body: some View {
        VStack(spacing: 0) {
            header
            Divider()
            content
            Divider()
            footer
        }
        .frame(minWidth: 420, minHeight: 320)
    }

    private var header: some View {
        HStack {
            Label("Archived Worktrees", systemImage: "archivebox")
                .font(.headline)
            Spacer()
        }
        .padding()
    }

    @ViewBuilder
    private var content: some View {
        let archived = store.archivedWorktrees
        if archived.isEmpty {
            ContentUnavailableView {
                Label("No Archived Worktrees", systemImage: "archivebox")
            } description: {
                Text("Archive a worktree from the sidebar to keep it here before deleting it.")
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
        } else {
            // Scrollback lives only in the terminal views archiving evicts, so unarchive can't bring it
            // back while everything else does (see `WorktreeCoordinator.commitArchive`) — f-201. Stated
            // beside the Unarchive buttons rather than in the header, so it's absent from the empty
            // state, where there's nothing to unarchive.
            Text("Unarchiving restores the pane layout, open files, and the Claude conversation — "
                 + "but not terminal history.")
                .font(.caption)
                .foregroundStyle(.secondary)
                .fixedSize(horizontal: false, vertical: true)
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(.horizontal)
                .padding(.top, 8)
                .padding(.bottom, 6)
            List(archived) { worktree in
                ArchivedWorktreeRow(
                    worktree: worktree,
                    parentName: store.workspaces.first { $0.id == worktree.parentID }?.name,
                    isDeleting: deletingIDs.contains(worktree.id),
                    onUnarchive: { store.unarchive(id: worktree.id) },
                    onDelete: { onDelete(worktree) }
                )
            }
        }
    }

    private var footer: some View {
        HStack {
            Spacer()
            Button("Done") { dismiss() }
                .keyboardShortcut(.defaultAction)
        }
        .padding()
        .background {
            // Escape dismisses the sheet (f-184): a zero-size cancel-role button gives this Done-only
            // footer a `.cancelAction` responder without adding a visible second button.
            Button("", role: .cancel) { dismiss() }
                .keyboardShortcut(.cancelAction)
                .hidden()
        }
    }
}

/// One row in the archive modal (#89): a worktree's name and parent repo, how long it's been archived
/// and when the auto-purge will delete it, plus Unarchive and Delete actions.
private struct ArchivedWorktreeRow: View {
    let worktree: Workspace
    /// The parent repository's display name, or nil if the parent can't be resolved (a hand-edited
    /// orphan) — then the parent line is dropped rather than showing a blank.
    let parentName: String?
    let isDeleting: Bool
    let onUnarchive: () -> Void
    let onDelete: () -> Void

    var body: some View {
        HStack(spacing: 10) {
            Image(systemName: "arrow.triangle.branch")
                .foregroundStyle(.secondary)

            VStack(alignment: .leading, spacing: 2) {
                Text(worktree.name)
                    .font(.callout)
                    .lineLimit(1)
                    .truncationMode(.middle)
                if let parentName {
                    Text(parentName)
                        .font(.caption)
                        .foregroundStyle(.secondary)
                        .lineLimit(1)
                }
                if let retention = retentionDescription {
                    Text(retention)
                        .font(.caption2)
                        .foregroundStyle(.secondary)
                }
            }

            Spacer(minLength: 8)

            if isDeleting {
                ProgressView()
                    .controlSize(.small)
            } else {
                Button("Unarchive", action: onUnarchive)
                // Trailing ellipsis (f-84): the permanent delete always opens a confirmation first
                // (WorkspaceDeletionGuard.confirmPermanentWorktreeDelete) — irreversible, so never one-click.
                Button("Delete…", role: .destructive, action: onDelete)
            }
        }
        .padding(.vertical, 4)
    }

    /// "Archived <ago> · deletes <when>" — the archived age and the auto-purge deadline
    /// (`archivedAt` + the retention window), or nil if somehow not archived. Uses a relative
    /// formatter so it stays readable ("2 days ago", "in 5 days") without a live clock.
    private var retentionDescription: String? {
        guard let archivedAt = worktree.archivedAt else { return nil }
        let formatter = RelativeDateTimeFormatter()
        formatter.unitsStyle = .full
        let deletionDate = archivedAt.addingTimeInterval(WorkspaceStore.archiveRetention)
        let archived = formatter.localizedString(for: archivedAt, relativeTo: Date())
        let deletes = formatter.localizedString(for: deletionDate, relativeTo: Date())
        return "Archived \(archived) · deletes \(deletes)"
    }
}
