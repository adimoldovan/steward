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
    /// so a later mutation may well succeed. Cleared by the next successful save.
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

    /// Remove the workspace with the given id and persist. No-op if not present, or while
    /// `canMutate` is false.
    func remove(id: Workspace.ID) {
        guard canMutate, let index = workspaces.firstIndex(where: { $0.id == id }) else { return }
        workspaces.remove(at: index)
        save()
    }

    /// Remove workspaces at the given offsets and persist. Matches SwiftUI `List.onDelete`.
    /// No-op while `canMutate` is false.
    func remove(atOffsets offsets: IndexSet) {
        guard canMutate else { return }
        workspaces.remove(atOffsets: offsets)
        save()
    }

    /// Reorder workspaces and persist. Matches SwiftUI `List.onMove`. No-op while
    /// `canMutate` is false.
    func move(fromOffsets source: IndexSet, toOffset destination: Int) {
        guard canMutate else { return }
        workspaces.move(fromOffsets: source, toOffset: destination)
        save()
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
