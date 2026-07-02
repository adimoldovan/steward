import Foundation

/// Flattens a workspace's file tree into a list of file matches for the command palette's file
/// search (#87). Unlike `FileNode` — which loads one level at a time on demand to drive the
/// browser's disclosure triangles — this walks the *whole* tree once so the palette can match a
/// query against every file, then filters the cached result in memory as the user types.
///
/// It uses `defaultIgnoredNames` — the browser's `FileNode.defaultIgnoredNames` plus generated
/// build/tooling output (`dist`, `build`, `.next`, …) the browser deliberately keeps visible.
/// The palette can prune more aggressively than the browser because it's a convenience search, not
/// the authoritative navigator: hiding a `build/` here just means "⌘K won't jump to it," and the
/// browser still shows it. Pruning that output also keeps the file budget (`limit`) spent on real
/// source rather than generated files. Ignored *names* are dropped whether they're a directory
/// (skipped whole, never descended into) or a file, with the same enumerator options as the browser
/// so package/bundle directories (`.xcodeproj`, `.xcassets`) are descended into. Directories
/// themselves aren't returned: the palette *opens* a result, and opening a folder is meaningless here.
///
/// The walk is synchronous disk I/O, so it runs on a detached background task rather than the main
/// actor (the browser's `FileNode` accepts main-thread `readdir` only because it lists one folder at
/// a time; walking a whole `~/code` tree there would jank the UI). Because it's detached it does not
/// inherit cancellation — the walk always runs to completion — so a `limit` on files and a hard
/// `maxEntriesScanned` backstop bound it: a huge or deep tree searches the first `limit` files rather
/// than spending unbounded time. The palette is a convenience over a bounded set, not an index.
enum WorkspaceFileEnumerator {
    /// The most files a single enumeration returns (#87). Sized to hold a large monorepo's source
    /// (WooCommerce and the like run well past the old 5000, which silently truncated the walk so
    /// files in later-enumerated directories could never match); at ~50k lightweight URLs the cache
    /// is a few MB. Hitting it still means the palette searches the first `limit` files in
    /// enumeration order rather than blocking on a runaway walk — a convenience over a bounded set,
    /// so a cap beats an unbounded scan — but the ceiling is now high enough that realistic trees
    /// aren't truncated; `maxEntriesScanned` is the practical backstop.
    static let defaultLimit = 50_000

    /// Hard backstop on total entries *visited* (files + directories), independent of `limit`. `limit`
    /// alone bounds only files, so a tree that is mostly empty directories (deep `node_modules`-style
    /// fan-out that slips the ignore set) could still walk indefinitely; this caps the walk regardless.
    /// Set well above the entry count of a realistic project (a 50k-file tree visits far fewer than
    /// this once directories are counted) so it never truncates one — it only stops a pathological tree.
    static let maxEntriesScanned = 200_000

    /// The palette's ignore set: everything the browser hides (`FileNode.defaultIgnoredNames`) plus
    /// generated build/tooling output the browser keeps visible. These bare names (`build`, `out`,
    /// `coverage`, `dist`) can collide with directories a developer actually wrote, which is why they
    /// live here and *not* in the browser's set — the palette is a convenience search, so over-hiding
    /// a folder only costs a ⌘K jump (the browser still shows it), whereas hiding it from the browser
    /// would drop it from the authoritative navigator with no un-ignore affordance. #92 will replace
    /// this hardcoded list with `.gitignore`-aware pruning, which adapts per project instead of guessing.
    static let defaultIgnoredNames: Set<String> = FileNode.defaultIgnoredNames.union([
        "vendor",
        "dist", "build", "out", "coverage",
        ".next", ".nuxt", ".turbo", ".parcel-cache",
    ])

    /// The palette's file matches under `root`: every file (not directory), skipping `ignoredNames`,
    /// each paired with its `root`-relative display path. Enumeration *and* the relative-path mapping
    /// run off the main actor (the mapping over up to `limit` URLs is not free). Symlinks follow
    /// `enumerate`'s rules below.
    static func matches(
        under root: URL,
        ignoredNames: Set<String> = defaultIgnoredNames,
        limit: Int = defaultLimit
    ) async -> [PaletteFileMatch] {
        await Task.detached(priority: .userInitiated) {
            enumerate(under: root, ignoredNames: ignoredNames, limit: limit).map { url in
                PaletteFileMatch(
                    url: url,
                    relativePath: FilePathFormatter.relativePath(of: url, to: root) ?? url.lastPathComponent
                )
            }
        }.value
    }

    /// The synchronous walk, kept `nonisolated` so it runs on the detached task's thread. An entry
    /// whose name is in `ignoredNames` is dropped — a directory is pruned via `skipDescendants()` so
    /// its subtree is never listed, a file is simply skipped. A symbolic link — to a file *or* a
    /// directory — is returned as a leaf and never descended into: `FileManager`'s enumerator doesn't
    /// follow symlinks, and `.isDirectoryKey` reports the link itself (not its target) as a
    /// non-directory, so it's collected like a file. That matches `FileNode`'s symlink-as-leaf
    /// treatment and sidesteps symlink cycles. Every other file is collected until `limit` files or
    /// `maxEntriesScanned` entries are reached. Returns `[]` for an unreadable or nonexistent root
    /// rather than throwing — an absent tree is an empty search source, not an error.
    nonisolated static func enumerate(
        under root: URL,
        ignoredNames: Set<String>,
        limit: Int
    ) -> [URL] {
        let keys: [URLResourceKey] = [.isDirectoryKey]
        // Match `FileNode.buildChildren`'s options exactly (`[]`): `.skipsHiddenFiles` is *not* set —
        // dotfiles like `.gitignore` are wanted, and genuine noise is removed by name via
        // `ignoredNames` — and packages/bundles are descended into, so their contents stay searchable
        // just as the browser shows them.
        guard limit > 0, let enumerator = FileManager.default.enumerator(
            at: root,
            includingPropertiesForKeys: keys,
            options: []
        ) else {
            return []
        }

        var files: [URL] = []
        var scanned = 0
        for case let url as URL in enumerator {
            scanned += 1
            if scanned > maxEntriesScanned { break }

            let isDirectory = (try? url.resourceValues(forKeys: [.isDirectoryKey]))?.isDirectory ?? false
            if ignoredNames.contains(url.lastPathComponent) {
                // Prune an ignored directory's whole subtree (`.git`, `node_modules`, …) rather than
                // listing it and filtering per file; drop an ignored file (`.DS_Store`) outright.
                if isDirectory { enumerator.skipDescendants() }
                continue
            }
            if isDirectory { continue }
            files.append(url)
            if files.count >= limit { break }
        }
        return files
    }
}
