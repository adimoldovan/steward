import Foundation

/// Loads and persists the list of `Workspace`s from a hand-editable JSON5 file at
/// `~/.config/steward/workspaces.json`, and exposes add / remove / reorder mutations
/// that write back. The sidebar (M2) observes this; `TerminalSessionManager` keys its
/// retained sessions off the workspace `id`s it publishes.
///
/// ### Hand-edit safety (PLAN.md, "Workspace config" + "Edge cases")
/// The file is parsed with `JSONSerialization`'s `.json5Allowed` so `//` comments and
/// trailing commas survive — plain `JSONDecoder` rejects both. Because a person and the
/// app both write this file, a **malformed file is never overwritten**: a parse failure
/// sets `loadError`, keeps the last-known workspaces in memory, and disables `save()`, so
/// an accidental syntax error while hand-editing can't be clobbered by an app mutation.
/// The app's own writes are plain (canonical) JSON, so programmatic save drops comments —
/// the accepted "app-closed-only hand-edit" tradeoff from PLAN.md.
@MainActor
final class WorkspaceStore: ObservableObject {
    /// The workspaces, in user-defined order. Mutated only through `add`/`remove`/`move`.
    @Published private(set) var workspaces: [Workspace] = []

    /// The decoded global idle-eviction policy (#17), or nil when the config has no
    /// `idleEviction` block. Consumers (the sidebar → `TerminalSessionManager`) treat nil
    /// as disabled. Set on each successful load; preserved verbatim on `save()` so an app
    /// mutation never drops a hand-written block.
    @Published private(set) var idleEviction: IdleEvictionConfig?

    /// Non-nil when the on-disk file exists but couldn't be parsed. While set, `save()`
    /// is disabled so the unparseable file is preserved for the user to fix. Cleared by a
    /// subsequent successful `load()`. The UI surfaces this; the app stays usable.
    @Published private(set) var loadError: String?

    /// Non-nil when the last `save()` failed to write the file (e.g. a permissions error).
    /// Unlike `loadError` this does not disable future saves — the file isn't the problem,
    /// so a later mutation may well succeed. Cleared by the next successful save, or by a `load()`
    /// that left memory agreeing with the file (including the missing-file branch, which empties the
    /// list). The failing `load()` branches keep it: they preserve the unwritten in-memory mutation,
    /// so the divergence it reports is still real. The sidebar renders it (card-#166).
    @Published private(set) var saveError: String?

    /// Absolute location of the config file. Injectable so tests can point at a temp dir.
    let configURL: URL

    /// Default config location: `~/.config/steward/workspaces.json`.
    static var defaultConfigURL: URL {
        FileManager.default.homeDirectoryForCurrentUser
            .appendingPathComponent(".config/steward/workspaces.json")
    }

    init(configURL: URL = WorkspaceStore.defaultConfigURL) {
        self.configURL = configURL
        load()
    }

    // MARK: - Loading

    /// (Re)read the config file into `workspaces`.
    ///
    /// - Missing file → empty list, no error (first run is not a failure).
    /// - Readable + valid JSON5 → decoded workspaces, `loadError` cleared.
    /// - Present but malformed → `loadError` set, existing `workspaces` left untouched,
    ///   and saving stays disabled so the file is never clobbered.
    func load() {
        guard FileManager.default.fileExists(atPath: configURL.path) else {
            workspaces = []
            idleEviction = nil
            loadError = nil
            saveError = nil
            return
        }

        do {
            let raw = try Data(contentsOf: configURL)

            // An empty or whitespace-only file is "freshly created, not yet written" —
            // treat it like a missing file (empty list, no error) rather than a parse
            // failure, so a `touch`ed config can still be bootstrapped from the app
            // instead of wedging persistence.
            if String(data: raw, encoding: .utf8)?
                .trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ?? false {
                workspaces = []
                idleEviction = nil
                loadError = nil
                saveError = nil
                return
            }

            // Strip JSON5 niceties (comments, trailing commas) by round-tripping through
            // JSONSerialization, then decode the canonical JSON with the type-safe decoder.
            let object = try JSONSerialization.jsonObject(with: raw, options: [.json5Allowed])
            let canonical = try JSONSerialization.data(withJSONObject: object)
            let file = try JSONDecoder().decode(WorkspaceFile.self, from: canonical)

            // Duplicate ids break SwiftUI list identity and make `remove(id:)` ambiguous
            // (it would drop only the first match) — easy to introduce by copy-pasting a
            // block while hand-editing. Reject rather than load a corrupt-by-construction
            // list; the no-clobber guarantee then protects the file like any parse error.
            let ids = file.workspaces.map(\.id)
            if let duplicate = firstDuplicate(in: ids) {
                loadError = "Duplicate workspace id \"\(duplicate)\" in \(configURL.path); "
                    + "ids must be unique."
                return
            }

            workspaces = file.workspaces
            idleEviction = file.idleEviction
            loadError = nil
            // Only the branches that actually resynced memory from disk clear `saveError`: on the
            // failure branches (duplicate ids, and the `catch`) the never-written mutation is still
            // in memory, so the banner (card-#166) must keep reporting the divergence.
            saveError = nil
        } catch {
            // Keep the previous in-memory workspaces; do NOT touch the file.
            loadError = "Could not read \(configURL.path): \(error.localizedDescription)"
        }
    }

    /// The first value that appears more than once in `ids`, or nil if all are unique.
    private func firstDuplicate(in ids: [String]) -> String? {
        var seen = Set<String>()
        for id in ids where !seen.insert(id).inserted { return id }
        return nil
    }

    // MARK: - Worktrees (#55)

    /// Ids of the *true* top-level workspaces — those with no `parentID`. Worktree nesting is a
    /// single level deep (a worktree's parent is always a top-level repo), so only these ids are
    /// valid parents. Used to classify every workspace as a root or a child without being fooled by
    /// a hand-edited self-reference or cycle.
    private var topLevelIDs: Set<Workspace.ID> {
        Set(workspaces.lazy.filter { $0.parentID == nil }.map(\.id))
    }

    /// The top-level workspaces, in order — everything the sidebar renders as a root row. A
    /// workspace is a root when it has no `parentID`, and *defensively* also when its `parentID`
    /// doesn't point at a genuine top-level workspace (a hand-edited orphan, self-reference, or
    /// cycle), so a dangling/looping reference surfaces the workspace at top level rather than
    /// hiding it entirely.
    var rootWorkspaces: [Workspace] {
        let tops = topLevelIDs
        return workspaces.filter { workspace in
            guard let parentID = workspace.parentID else { return true }
            return !tops.contains(parentID)
        }
    }

    /// Whether `workspace` is a linked worktree — a genuine child of a top-level workspace — rather
    /// than a root row (#78). Mirrors `rootWorkspaces`/`worktrees(of:)`: a workspace whose `parentID`
    /// is missing, or dangles/cycles instead of naming a real top-level workspace, is surfaced as a
    /// root, so it is *not* a worktree here. Used to hide the repository-wide issues/PR pane, which
    /// only belongs on the main worktree.
    func isWorktree(_ workspace: Workspace) -> Bool {
        guard let parentID = workspace.parentID else { return false }
        return topLevelIDs.contains(parentID)
    }

    /// The *active* worktrees nested under the workspace with `parentID`, in array order (the sidebar
    /// renders these as indented sub-rows). Returns empty unless `parentID` is a genuine top-level
    /// workspace, so a self-reference (`parentID == id`) or deeper/cyclic nesting can't pull a
    /// workspace in as its own child — it surfaces as a root instead (see `rootWorkspaces`), and every
    /// workspace still appears exactly once. Archived worktrees (#89) are excluded here — they leave
    /// the sidebar for the archive modal (`archivedWorktrees`) — while still living in `workspaces` so
    /// unarchive can restore them.
    func worktrees(of parentID: Workspace.ID) -> [Workspace] {
        guard topLevelIDs.contains(parentID) else { return [] }
        return workspaces.filter { $0.parentID == parentID && !$0.isArchived }
    }

    /// Every worktree nested under `parentID`, *including archived ones* (#89) — the form the sidebar
    /// uses when cascading a top-level delete, so an archived child's entry and persisted state are
    /// reclaimed with its parent rather than stranded with a `parentID` that no longer resolves (which
    /// would leak its state and leave it un-deletable from the archive modal). Same top-level-parent
    /// guard as `worktrees(of:)`; the only difference is it doesn't drop archived children.
    func allWorktrees(of parentID: Workspace.ID) -> [Workspace] {
        guard topLevelIDs.contains(parentID) else { return [] }
        return workspaces.filter { $0.parentID == parentID }
    }

    /// The workspace rooted at `path`, if the folder is already added — what "Add Workspace" resolves
    /// a duplicate pick to (f-169), and what adopting an existing worktree checks before adding a row.
    /// `path` is an expanded path, so a `~/…` entry and its absolute form count as the same folder;
    /// symlinks are resolved too (`Workspace.pathKey`, which touches the filesystem — keep this on
    /// user-initiated paths), so a folder reached through a link
    /// — the spelling git reports for a worktree, and one a folder pick can produce — doesn't read as a
    /// new one and get a second row. Several rows can share one folder (a plain worktree shares its
    /// parent's, f-189), so this prefers the row the user would expect to land on: a visible one over an
    /// archived one, and a root over a worktree.
    func workspace(atExpandedPath path: String) -> Workspace? {
        let key = Workspace.pathKey(path)
        let matches = workspaces.filter { Workspace.pathKey($0.expandedPath) == key }
        return matches.first { !$0.isArchived && !isWorktree($0) }
            ?? matches.first { !$0.isArchived }
            ?? matches.first { !isWorktree($0) }
            ?? matches.first
    }

    // MARK: - Archive (#89)

    /// Every archived worktree, most recently archived first — what the archive modal lists. Archiving
    /// is an app-only soft delete: the entry stays in `workspaces`, so unarchive restores it along with
    /// the state that outlives its torn-down terminal session (see `WorktreeCoordinator.commitArchive`),
    /// but is hidden from the sidebar via `worktrees(of:)`. Not scoped to a parent: the modal shows the
    /// whole archive across all repos. Sorted by `archivedAt` descending so the newest archive is on
    /// top; every entry here is archived, so `archivedAt` is non-nil.
    var archivedWorktrees: [Workspace] {
        workspaces
            .filter(\.isArchived)
            .sorted { ($0.archivedAt ?? .distantPast) > ($1.archivedAt ?? .distantPast) }
    }

    /// Archive the worktree with `id` (#89): stamp `archivedAt` with `date` (now by default) so it
    /// leaves the sidebar for the archive modal and the retention clock starts. No-op if the id isn't
    /// present, is already archived, or while `canMutate` is false. The `date` parameter is injectable
    /// so tests can pin the archival time. Touches nothing on disk — the worktree is removed with
    /// `git worktree remove` only on a later permanent delete.
    func archive(id: Workspace.ID, at date: Date = Date()) {
        guard canMutate, let index = workspaces.firstIndex(where: { $0.id == id }),
              !workspaces[index].isArchived else { return }
        workspaces[index].archivedAt = date
        save()
    }

    /// Unarchive the worktree with `id` (#89): clear `archivedAt` so it returns to the sidebar under
    /// its parent. No-op if the id isn't present, isn't archived, or while `canMutate` is false.
    func unarchive(id: Workspace.ID) {
        guard canMutate, let index = workspaces.firstIndex(where: { $0.id == id }),
              workspaces[index].isArchived else { return }
        workspaces[index].archivedAt = nil
        save()
    }

    /// Set (or, with `nil`, clear) the manual work-status of the worktree with `id` (f-199) and persist —
    /// the "Set Status"/"Clear Status" right-click actions. No-op if the id isn't present, or while
    /// `canMutate` is false (the unparseable-config guard the other mutations share). Passing the value
    /// already held is harmless: it re-saves the same file.
    func setWorkStatus(_ status: WorkStatus?, for id: Workspace.ID) {
        guard canMutate, let index = workspaces.firstIndex(where: { $0.id == id }) else { return }
        workspaces[index].workStatus = status
        save()
    }

    /// Retention window before an archived worktree (#89) is permanently deleted: one week.
    static let archiveRetention: TimeInterval = 7 * 24 * 60 * 60

    /// Ids of archived worktrees whose retention window has elapsed by `now` — the set the auto-purge
    /// permanently deletes (`git worktree remove` + drop). Pure and injectable (`now`, `retention`) so
    /// the expiry cutoff is unit-testable without the disk-touching removal around it. An archived
    /// worktree expires once `now` is at least `retention` past its `archivedAt`.
    func expiredArchivedIDs(
        now: Date = Date(),
        retention: TimeInterval = WorkspaceStore.archiveRetention
    ) -> Set<Workspace.ID> {
        Set(
            archivedWorktrees
                .filter { workspace in
                    guard let archivedAt = workspace.archivedAt else { return false }
                    return now.timeIntervalSince(archivedAt) >= retention
                }
                .map(\.id)
        )
    }

    /// Append a worktree child and persist, returning whether it was actually inserted. The child is
    /// inserted immediately after its parent's existing block (the parent followed by any worktrees
    /// already under it), so the flat stored array stays grouped and the JSON reads top-down.
    /// Returns false (no-op) if `parentID` is missing/unknown or while `canMutate` is false — the
    /// caller checks this because the on-disk `git worktree` may already exist, so a silent drop
    /// would orphan it.
    @discardableResult
    func addWorktree(_ workspace: Workspace) -> Bool {
        guard canMutate,
              let parentID = workspace.parentID,
              workspaces.contains(where: { $0.id == parentID })
        else { return false }
        workspaces.insert(workspace, at: insertionIndexForChild(of: parentID))
        save()
        return true
    }

    /// Index just past the parent and any worktrees already grouped under it — where a new child is
    /// inserted to keep the parent's block contiguous.
    private func insertionIndexForChild(of parentID: Workspace.ID) -> Int {
        guard let parentIndex = workspaces.firstIndex(where: { $0.id == parentID }) else {
            return workspaces.count
        }
        var index = parentIndex + 1
        while index < workspaces.count, workspaces[index].parentID == parentID {
            index += 1
        }
        return index
    }

    /// Remove every workspace whose id is in `ids` and persist once. Used for the worktree delete
    /// button (a single id) and for cascading a top-level delete to its worktree children (the
    /// parent id plus its children's). No-op while `canMutate` is false or nothing matches.
    func remove(ids: Set<Workspace.ID>) {
        guard canMutate, !ids.isEmpty else { return }
        let before = workspaces.count
        workspaces.removeAll { ids.contains($0.id) }
        guard workspaces.count != before else { return }
        save()
    }

    /// Move the top-level workspaces `ids` so they sit immediately before `beforeID` — or last, when
    /// it's nil — and put them in the sidebar group `group` (f-249), persisting once. This is what a
    /// sidebar drag commits: `beforeID` is the row the drop landed above and `group` the section it
    /// landed in, so a workspace dragged into a group's block joins it in the same gesture.
    ///
    /// Ordering is applied to the *display* order (`WorkspaceGrouping`), not the raw stored order, so a
    /// drop lands where the user saw the insertion line even when a group gathers members that aren't
    /// adjacent in the file — and the stored order converges on the displayed one. The flat array is
    /// then rebuilt as each root followed by its worktrees; any workspace the one-level regroup wouldn't
    /// place (e.g. a hand-edited deeper nesting) is appended so no row is ever dropped. No-op while
    /// `canMutate` is false.
    func moveRoots(ids: [Workspace.ID], before beforeID: Workspace.ID?, group: String?) {
        // Only *roots* can be reordered here. Anything else — a worktree id, an id that has since gone —
        // would be inserted into the root order and then emitted twice by the regroup below (once from
        // its parent's block), writing a file the next `load()` rejects for duplicate ids. The caller
        // never passes one; this keeps a future one from corrupting the config rather than misbehaving.
        let rootIDs = Set(rootWorkspaces.map(\.id))
        let ids = ids.filter(rootIDs.contains)
        guard canMutate, !ids.isEmpty else { return }
        let moved = Set(ids)
        var order = WorkspaceGrouping.displayOrder(roots: rootWorkspaces)
            .map(\.id)
            .filter { !moved.contains($0) }
        // A `beforeID` that was itself dragged (or has since gone) falls back to the end, matching the
        // nil case, rather than dropping the move.
        let insertion = beforeID.flatMap { order.firstIndex(of: $0) } ?? order.count
        order.insert(contentsOf: ids, at: insertion)

        // Normalized like `setGroup`, so both ways into a group store the name in the one form the
        // sidebar matches on.
        let group = Workspace.normalizedGroup(group)
        for id in ids {
            guard let index = workspaces.firstIndex(where: { $0.id == id }) else { continue }
            workspaces[index].group = group
        }
        let byID = Dictionary(workspaces.map { ($0.id, $0) }, uniquingKeysWith: { first, _ in first })
        var regrouped = order.compactMap { byID[$0] }.flatMap { [$0] + worktrees(of: $0.id) }
        let placed = Set(regrouped.map(\.id))
        regrouped.append(contentsOf: workspaces.filter { !placed.contains($0.id) })
        workspaces = regrouped
        save()
    }

    /// Set (or, with `nil`, clear) the sidebar group of the workspace with `id` (f-249) and persist —
    /// the row's "Group" menu. No-op if the id isn't present, or while `canMutate` is false (the
    /// unparseable-config guard the other mutations share). The workspace keeps its place in the stored
    /// order; `WorkspaceGrouping` gathers it into its group's block when the sidebar renders.
    ///
    /// The name is stored normalized, so what's written is exactly what the sidebar matches on. Only a
    /// top-level workspace is grouped — the sidebar draws a worktree under its parent — but setting one
    /// on a worktree is merely inert, not corrupting, so it isn't refused here.
    func setGroup(_ group: String?, for id: Workspace.ID) {
        guard canMutate, let index = workspaces.firstIndex(where: { $0.id == id }) else { return }
        workspaces[index].group = Workspace.normalizedGroup(group)
        save()
    }

    // MARK: - Mutations

    /// Whether mutations can be applied and persisted. False while the on-disk file is
    /// unparseable: mutating then would either be silently dropped by `save()`'s guard
    /// (leaving the in-memory list diverged from disk) or, if it persisted, clobber the
    /// user's recoverable hand-edit. The UI should disable add/remove/reorder while this
    /// is false and show `loadError` instead.
    var canMutate: Bool { loadError == nil }

    /// Append a workspace and persist. No-op while `canMutate` is false (see its docs).
    func add(_ workspace: Workspace) {
        guard canMutate else { return }
        workspaces.append(workspace)
        save()
    }

    /// Replace the custom commands (#29) of the workspace with `id` and persist. Used by the
    /// settings sheet's command management (f-105), committed alongside the other settings on Done.
    /// No-op if the id isn't present, or while `canMutate` is false (the unparseable-config guard the
    /// other mutations share). Storing an empty array keeps the `commands` key present-but-empty;
    /// that's harmless and decodes back to no buttons.
    func setCommands(_ commands: [WorkspaceCommand], for id: Workspace.ID) {
        guard canMutate, let index = workspaces.firstIndex(where: { $0.id == id }) else { return }
        workspaces[index].commands = commands
        save()
    }

    /// Set the per-workspace settings-sheet fields of the workspace with `id` and persist. Used by the
    /// per-workspace settings sheet. No-op if the id isn't present, or while `canMutate` is false (the
    /// unparseable-config guard the other mutations share). All values are written together — the sheet
    /// edits them as a group — so a single settings change persists once.
    ///
    /// `issueSource`/`fizzyBoardID` (#95) pick which service backs the issues pane and, for Fizzy, which
    /// board. The board id is stored as the sheet passed it (already trimmed there); an empty string is
    /// kept as-is and reads back as "no board" via `Workspace.fizzyBoard`.
    ///
    /// `pullRequestsFilter` (#99) replaces the old on/off bool. Saving also clears the legacy
    /// `pullRequestsEnabled` key so it can't linger and contradict the filter — the filter is now the
    /// sole authority, and dropping the stale key keeps the hand-edited config clean.
    ///
    /// `ghCommand` is the CLI run in place of `gh` for this workspace's GitHub operations (e.g. `ghe` for
    /// an enterprise instance); the sheet passes it already trimmed, nil-collapsed when blank, so an
    /// emptied field drops the key rather than storing `""`.
    ///
    /// `autoPullOnActivate` (f-103) is whether this workspace fast-forward-pulls from origin when it
    /// becomes active; stored as a plain bool from the sheet's toggle.
    ///
    /// Returns the ids whose remote command changed — this workspace and any worktree it cascaded to —
    /// so the caller can evict their sessions. A session bakes the prefix in at init, and only the
    /// *selected* workspace is ever looked up again; the sheet is routinely opened for another one (a
    /// right-clicked row, or the File menu, which resolves a selected worktree up to its parent).
    @discardableResult
    func setWorkspaceSettings(
        _ settings: WorkspaceSettings, for id: Workspace.ID
    ) -> [Workspace.ID] {
        guard canMutate, let index = workspaces.firstIndex(where: { $0.id == id }) else { return [] }
        workspaces[index].issuesEnabled = settings.issuesEnabled
        workspaces[index].pullRequestsFilter = settings.pullRequestsFilter
        workspaces[index].pullRequestsEnabled = nil
        workspaces[index].issueSource = settings.issueSource
        workspaces[index].fizzyBoardID = settings.fizzyBoardID
        workspaces[index].ghCommand = settings.ghCommand
        workspaces[index].autoPullOnActivate = settings.autoPullOnActivate
        workspaces[index].browserURL = settings.browserURL
        let previousRemote = workspaces[index].resolvedRemoteCommand
        workspaces[index].remoteCommand = settings.remoteCommand
        // A worktree runs in the same place as the repo it branched from, so the remote command
        // cascades to this workspace's existing worktrees. `forWorktree` copies it for children made
        // later; without this, worktrees that already existed when the parent was marked remote would
        // keep auto-pulling and running claude Mac-side — the leak the remote gate exists to stop.
        //
        // Only when it actually changed, since a worktree may carry its own: an unrelated save on the
        // parent (toggling Issues) must not wipe the child's. Compares the resolved values so a
        // hand-edited stray space doesn't read as a change.
        //
        // Plain worktrees (f-189) are left out of a *set* — they share their parent's folder and
        // depend on Claude session pinning, which a prefixed command silently drops, so pushing one
        // down would produce the state the sidebar refuses to create. A *clear* still reaches them,
        // or a prefix already there (an earlier build's cascade, a hand-edit) could never be undone.
        // Only ever cascades *down*: `allWorktrees` returns nothing for a worktree's own id.
        let remote = workspaces[index].resolvedRemoteCommand
        guard remote != previousRemote else {
            save()
            return []
        }
        // Resolved on both sides, like the parent's own check: a child differing only by a stray space
        // resolves to the same prefix, so rewriting it would evict a session the detail view — keyed
        // on the resolved value — never re-resolves, leaving stopped panes on screen.
        var changed: [Workspace.ID] = [id]
        for child in allWorktrees(of: id) where remote == nil || !child.isPlainWorktree {
            guard let childIndex = workspaces.firstIndex(where: { $0.id == child.id }),
                workspaces[childIndex].resolvedRemoteCommand != remote
            else { continue }
            workspaces[childIndex].remoteCommand = settings.remoteCommand
            changed.append(child.id)
        }
        save()
        return changed
    }

    // MARK: - Saving

    /// Write `workspaces` back to the config file as pretty-printed JSON.
    ///
    /// Refuses to run while `loadError` is set: the file on disk is unparseable and
    /// overwriting it would destroy the user's recoverable hand-edit (PLAN.md). Creates
    /// the `~/.config/steward` directory on first write. Writes atomically so a crash
    /// mid-write can't leave a truncated file.
    func save() {
        guard loadError == nil else { return }

        let encoder = JSONEncoder()
        encoder.outputFormatting = [.prettyPrinted, .sortedKeys, .withoutEscapingSlashes]

        do {
            let data = try encoder.encode(
                WorkspaceFile(workspaces: workspaces, idleEviction: idleEviction))
            try FileManager.default.createDirectory(
                at: configURL.deletingLastPathComponent(),
                withIntermediateDirectories: true
            )
            try data.write(to: configURL, options: .atomic)
            saveError = nil
        } catch {
            // A write failure (e.g. permissions) leaves memory and disk diverged; surface
            // it rather than swallowing.
            saveError = "Could not write \(configURL.path): \(error.localizedDescription)"
        }
    }
}
