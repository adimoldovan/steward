import Foundation

/// Flattens a workspace's file tree into a list of file matches for the command palette's file
/// search (#87). Unlike `FileNode` — which loads one level at a time on demand to drive the
/// browser's disclosure triangles — this produces the *whole* tree once so the palette can match a
/// query against every file, then filters the cached result in memory as the user types.
///
/// ### Tiered scan (#92)
/// The list comes from the first of three scanners that succeeds, each cheaper in fidelity:
///
/// 1. **ripgrep** (`rg --files`), when an `rg` binary is discoverable — respects `.gitignore`
///    (nested files, `.git/info/exclude`, global excludes) natively and is the fastest walk.
/// 2. **git** (`git ls-files --cached --others --exclude-standard`), when the root is inside a
///    git repository — the same `.gitignore` fidelity with no external dependency, since git
///    ships with the Xcode command-line tools on any machine this app runs on.
/// 3. **native walk** (`FileManager`), always available — falls back to the hardcoded
///    `defaultIgnoredNames` set, so a non-git tree without ripgrep behaves exactly as before.
///
/// Sourcing ignores from `.gitignore` adapts per project: the file budget (`limit`) is spent on
/// real source instead of build output we'd otherwise have to guess by name, and a `build/` or
/// `dist/` a project actually tracks stays searchable. The file *browser* (`FileNode`) keeps its
/// static conservative set by design — it's the authoritative navigator, while the palette is a
/// convenience search where over-hiding only costs a ⌘K jump.
///
/// The scan is synchronous I/O (a process wait or a disk walk), so it runs on a detached
/// background task rather than the main actor. Because it's detached it does not inherit
/// cancellation — the scan always runs to completion — so a `limit` on files bounds it (the
/// subprocess tiers stop reading and terminate the tool at `limit`; the native walk additionally
/// has a hard `maxEntriesScanned` backstop). The palette is a convenience over a bounded set,
/// not an index.
enum WorkspaceFileEnumerator {
    /// The most files a single enumeration returns (#87). Sized to hold a large monorepo's source
    /// (WooCommerce and the like run well past the old 5000, which silently truncated the walk so
    /// files in later-enumerated directories could never match); at ~50k lightweight URLs the cache
    /// is a few MB. Hitting it still means the palette searches the first `limit` files in
    /// enumeration order rather than blocking on a runaway walk — a convenience over a bounded set,
    /// so a cap beats an unbounded scan — but the ceiling is high enough that realistic trees
    /// aren't truncated, especially now that `.gitignore`-aware tiers spend it only on real source.
    static let defaultLimit = 50_000

    /// Hard backstop on total entries *visited* (files + directories) by the native walk,
    /// independent of `limit`. `limit` alone bounds only files, so a tree that is mostly empty
    /// directories (deep `node_modules`-style fan-out that slips the ignore set) could still walk
    /// indefinitely; this caps the walk regardless. Set well above the entry count of a realistic
    /// project (a 50k-file tree visits far fewer than this once directories are counted) so it
    /// never truncates one — it only stops a pathological tree. The subprocess tiers don't need
    /// it: they stop at `limit` *files read* and terminate the tool, which bounds them directly.
    static let maxEntriesScanned = 200_000

    /// The native walk's ignore set: everything the browser hides (`FileNode.defaultIgnoredNames`)
    /// plus generated build/tooling output the browser keeps visible. These bare names (`build`,
    /// `out`, `coverage`, `dist`) can collide with directories a developer actually wrote, which is
    /// why they live here and *not* in the browser's set — the palette is a convenience search, so
    /// over-hiding a folder only costs a ⌘K jump (the browser still shows it), whereas hiding it
    /// from the browser would drop it from the authoritative navigator with no un-ignore
    /// affordance. Since #92 this hardcoded list is only the *fallback* ignore source, used when
    /// neither ripgrep nor git is available to prune from `.gitignore` instead.
    static let defaultIgnoredNames: Set<String> = FileNode.defaultIgnoredNames.union([
        "vendor",
        "dist", "build", "out", "coverage",
        ".next", ".nuxt", ".turbo", ".parcel-cache",
    ])

    // MARK: - Tool discovery

    /// The `rg` binary to use, discovered once per app run (`static let` — a GUI app's PATH doesn't
    /// change mid-run). `nil` when ripgrep isn't installed, which just skips the tier.
    nonisolated static let ripgrepExecutable: URL? = findExecutable(named: "rg")

    /// The `git` binary to use, discovered once per app run. `/usr/bin/git` exists on every macOS
    /// install (the Xcode command-line tools shim), so this is effectively always found; if the
    /// developer tools are genuinely missing it fails at run time and the tier falls through.
    nonisolated static let gitExecutable: URL? = findExecutable(named: "git")

    /// First executable named `name` on the app's `PATH`, then in the common Homebrew/MacPorts and
    /// system locations. The extra directories matter because a GUI app launched from Finder gets
    /// the stock `/usr/bin:/bin:/usr/sbin:/sbin` PATH, which doesn't include Homebrew.
    nonisolated static func findExecutable(named name: String) -> URL? {
        let pathDirectories = (ProcessInfo.processInfo.environment["PATH"] ?? "")
            .split(separator: ":").map(String.init)
        let fallbackDirectories = ["/opt/homebrew/bin", "/usr/local/bin", "/opt/local/bin", "/usr/bin"]
        for directory in pathDirectories + fallbackDirectories where !directory.isEmpty {
            let candidate = URL(fileURLWithPath: directory, isDirectory: true)
                .appendingPathComponent(name)
            var isDirectory: ObjCBool = false
            guard FileManager.default.fileExists(atPath: candidate.path, isDirectory: &isDirectory),
                  !isDirectory.boolValue,
                  FileManager.default.isExecutableFile(atPath: candidate.path) else { continue }
            return candidate
        }
        return nil
    }

    // MARK: - Entry point

    /// The palette's file matches under `root`: every file (not directory), each paired with its
    /// `root`-relative display path, from the first scanner tier that succeeds (see the type doc).
    /// The whole scan — subprocess wait or disk walk, plus the mapping over up to `limit` paths —
    /// runs off the main actor. `ignoredNames` applies only to the native fallback tier; the
    /// ripgrep/git tiers prune from `.gitignore` instead.
    static func matches(
        under root: URL,
        ignoredNames: Set<String> = defaultIgnoredNames,
        limit: Int = defaultLimit
    ) async -> [PaletteFileMatch] {
        await Task.detached(priority: .userInitiated) {
            scan(
                under: root,
                ripgrep: ripgrepExecutable,
                git: gitExecutable,
                ignoredNames: ignoredNames,
                limit: limit
            )
        }.value
    }

    /// The tier chain, with the tools injectable so tests can pin a tier (pass `nil` to skip one,
    /// or a stub executable to fake one) instead of depending on what's installed on the machine.
    /// A tier returning `nil` means "not applicable here" (tool failed or not a repo) and falls
    /// through; an *empty array* is a real answer (an empty tree) and is returned as-is.
    nonisolated static func scan(
        under root: URL,
        ripgrep: URL?,
        git: URL?,
        ignoredNames: Set<String>,
        limit: Int
    ) -> [PaletteFileMatch] {
        guard limit > 0 else { return [] }
        if let ripgrep, let matches = ripgrepMatches(under: root, executable: ripgrep, limit: limit) {
            return matches
        }
        if let git, let matches = gitMatches(under: root, executable: git, limit: limit) {
            return matches
        }
        return nativeMatches(under: root, ignoredNames: ignoredNames, limit: limit)
    }

    // MARK: - Tier 1: ripgrep

    /// `rg --files` under `root`, or `nil` when the tool fails (unreadable root, crash, nonzero
    /// exit — including rg's "no files found" exit 1, where falling through gives the same empty
    /// answer). Output paths are already `root`-relative, so they map straight to matches.
    nonisolated static func ripgrepMatches(
        under root: URL,
        executable: URL,
        limit: Int
    ) -> [PaletteFileMatch]? {
        let arguments = [
            "--files",
            // Dotfiles like `.gitignore`/`.env` are wanted (same policy as the browser), but
            // `--hidden` would also surface VCS internals, which no `.gitignore` covers — so the
            // metadata dirs the browser hardcodes are excluded here by glob.
            "--hidden",
            "--glob", "!.git", "--glob", "!.svn", "--glob", "!.hg",
            // Deterministic behavior: don't let a user-level ripgrep config file alter the walk.
            "--no-config",
            // Honor `.gitignore` files even when the workspace isn't a git repository (by default
            // rg only respects them inside one) — "adapts per project" shouldn't require git.
            "--no-require-git",
            "--null",
        ]
        guard let paths = nulSeparatedOutput(
            of: executable, arguments: arguments, in: root, limit: limit
        ) else { return nil }
        return fileMatches(root: root, relativePaths: paths)
    }

    // MARK: - Tier 2: git

    /// `git ls-files --cached --others --exclude-standard` under `root`, or `nil` when git fails —
    /// most commonly exit 128 for "not a git repository", which is exactly the fall-through signal.
    /// Lists tracked plus untracked-but-not-ignored files, i.e. git's own `.gitignore` semantics
    /// (nested files, `info/exclude`, global excludes) with no dependency beyond git itself. Run
    /// from a repo subdirectory it lists only files under it, relative to it — so a workspace
    /// rooted inside a larger repo works. `--deduplicate` collapses the per-index-stage repeats
    /// `--cached` emits for a conflicted file mid-merge (git ≥ 2.31; the CLT git this targets is
    /// well past that). Accepted edge cases, all marginal for a palette: a tracked-but-deleted
    /// file is still listed (`--cached` reads the index, not the disk), a submodule appears as its
    /// single root entry rather than its contents, and — trust assumption, not oversight — git
    /// honors the repo's local config, so index-reading commands in a *hostile* repo could run a
    /// configured helper (`core.fsmonitor`); fine for a personal app opening the user's own
    /// workspaces, where shells and agents already run.
    nonisolated static func gitMatches(
        under root: URL,
        executable: URL,
        limit: Int
    ) -> [PaletteFileMatch]? {
        let arguments = ["ls-files", "--cached", "--others", "--exclude-standard", "--deduplicate", "-z"]
        guard let paths = nulSeparatedOutput(
            of: executable, arguments: arguments, in: root, limit: limit
        ) else { return nil }
        return fileMatches(root: root, relativePaths: paths)
    }

    // MARK: - Tier 3: native walk

    /// The `FileManager` fallback: `enumerate`'s URLs mapped to matches with their `root`-relative
    /// display paths. Never fails — an unreadable or nonexistent root yields `[]`.
    nonisolated static func nativeMatches(
        under root: URL,
        ignoredNames: Set<String>,
        limit: Int
    ) -> [PaletteFileMatch] {
        enumerate(under: root, ignoredNames: ignoredNames, limit: limit).map { url in
            PaletteFileMatch(
                url: url,
                relativePath: FilePathFormatter.relativePath(of: url, to: root) ?? url.lastPathComponent
            )
        }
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

    // MARK: - Subprocess plumbing

    /// Wrap tool-emitted `root`-relative paths (`/`-separated, exactly what both `rg --null` and
    /// `git ls-files -z` print) into palette matches without re-deriving the relative path.
    private nonisolated static func fileMatches(
        root: URL,
        relativePaths: [String]
    ) -> [PaletteFileMatch] {
        relativePaths.map { path in
            PaletteFileMatch(url: root.appendingPathComponent(path), relativePath: path)
        }
    }

    /// The most bytes `nulSeparatedOutput` holds while waiting for a NUL separator. A legitimate
    /// path is at most `PATH_MAX` (~1 KB), so a megabyte of separator-less output means the tool
    /// isn't speaking the protocol (a PATH-shadowed impostor, or a flag drift) — fail the tier
    /// rather than buffering its output without bound.
    private static let maxPendingEntryBytes = 1 << 20

    /// Run `executable` with `arguments` in `root` and collect its NUL-separated stdout as up to
    /// `limit` strings. Reads incrementally and *terminates* the tool once `limit` paths have
    /// arrived, so a huge tree costs `limit` paths of pipe I/O, not a full listing. Returns `nil`
    /// when the tool can't run (bad executable or working directory), exits nonzero without
    /// having been cut off at `limit`, or streams `maxPendingEntryBytes` without a separator —
    /// each the caller's signal to fall through to the next tier. Once `limit` is reached the
    /// exit status is deliberately ignored: cutting the tool off makes it ambiguous (our SIGTERM
    /// vs. its own late failure), and `limit` entries are a usable answer either way. stderr is
    /// discarded: a tier failing is expected (e.g. "not a git repository"), not noise worth
    /// logging on every palette open. NUL separation (not newlines) keeps filenames containing
    /// newlines intact; non-UTF-8 entries are skipped, and so is a trailing entry with no closing
    /// NUL at EOF (`rg --null`/`git -z` terminate every entry, so one only appears if the tool
    /// died mid-write — a fragment, not a path). A tool that blocks forever *without writing*
    /// would park this thread — accepted: real `rg`/`git` don't, and the scan already runs
    /// detached off the main actor.
    nonisolated static func nulSeparatedOutput(
        of executable: URL,
        arguments: [String],
        in root: URL,
        limit: Int
    ) -> [String]? {
        let process = Process()
        process.executableURL = executable
        process.arguments = arguments
        process.currentDirectoryURL = root
        let stdout = Pipe()
        process.standardOutput = stdout
        process.standardError = FileHandle.nullDevice
        do {
            try process.run()
        } catch {
            return nil
        }

        let reader = stdout.fileHandleForReading
        var buffer = Data()
        var paths: [String] = []
        while paths.count < limit {
            let chunk = reader.availableData
            if chunk.isEmpty { break } // EOF — the tool finished (or died; exit status decides).
            buffer.append(chunk)
            // Consume complete entries with a moving cursor and trim the buffer once per chunk —
            // removing each entry from the front individually would re-shift the whole remainder
            // per entry, going quadratic on a chunk holding thousands of short paths.
            var cursor = buffer.startIndex
            while paths.count < limit, let nulIndex = buffer[cursor...].firstIndex(of: 0) {
                let entry = buffer.subdata(in: cursor..<nulIndex)
                cursor = buffer.index(after: nulIndex)
                if let path = String(data: entry, encoding: .utf8), !path.isEmpty {
                    paths.append(path)
                }
            }
            buffer.removeSubrange(buffer.startIndex..<cursor)
            // Only meaningful while still parsing: at `limit` the remainder is discarded anyway.
            if paths.count < limit, buffer.count > maxPendingEntryBytes {
                if process.isRunning { process.terminate() }
                try? reader.close()
                process.waitUntilExit()
                return nil
            }
        }

        // Reaching `limit` cuts the tool off mid-stream: stop it (it may be blocked writing to the
        // now-unread pipe) and accept the truncated list — same semantics as the native walk's cap.
        let truncated = paths.count >= limit
        if truncated, process.isRunning {
            process.terminate()
        }
        try? reader.close()
        process.waitUntilExit()
        guard truncated || process.terminationStatus == 0 else { return nil }
        return paths
    }
}
