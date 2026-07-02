import XCTest
@testable import Steward

/// Unit tests for `WorkspaceFileEnumerator` — the tiered whole-tree file scan behind the command
/// palette's file search (#87, #92). Each test builds a throwaway tree in a unique temp dir.
/// Tier-specific behavior is tested by pinning the tier: `scan(ripgrep:git:)` takes the tool URLs
/// as parameters, so a test passes `nil` to skip a tier or a stub executable to fake one, instead
/// of depending on what's installed on the machine. The git-tier tests use the real `git` (present
/// wherever the Xcode toolchain is); the one real-ripgrep test skips when `rg` isn't installed.
final class WorkspaceFileEnumeratorTests: XCTestCase {
    /// Per-test scratch directory holding `root` (the scanned tree) and any stub tools — the stubs
    /// live *outside* `root` so they never show up as scanned files.
    private var tempDir: URL!

    /// The workspace root every scan in these tests runs over.
    private var root: URL!

    override func setUp() async throws {
        tempDir = FileManager.default.temporaryDirectory
            .appendingPathComponent("steward-fileenum-tests-\(UUID().uuidString)", isDirectory: true)
        root = tempDir.appendingPathComponent("root", isDirectory: true)
        try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
    }

    override func tearDown() async throws {
        try? FileManager.default.removeItem(at: tempDir)
    }

    // MARK: - Helpers

    private func makeFile(_ path: String) throws {
        let url = root.appendingPathComponent(path)
        try FileManager.default.createDirectory(
            at: url.deletingLastPathComponent(), withIntermediateDirectories: true)
        try "x".write(to: url, atomically: true, encoding: .utf8)
    }

    private func makeDir(_ path: String) throws {
        try FileManager.default.createDirectory(
            at: root.appendingPathComponent(path), withIntermediateDirectories: true)
    }

    /// The scanned matches as relative display paths, sorted for order-independent asserts.
    private func paths(_ matches: [PaletteFileMatch]) -> [String] {
        matches.map(\.relativePath).sorted()
    }

    /// Native-tier scan (ripgrep and git tiers skipped) — the hardcoded-ignore-set walk.
    private func nativeScan(
        ignoredNames: Set<String> = WorkspaceFileEnumerator.defaultIgnoredNames,
        limit: Int = WorkspaceFileEnumerator.defaultLimit
    ) -> [PaletteFileMatch] {
        WorkspaceFileEnumerator.scan(
            under: root, ripgrep: nil, git: nil, ignoredNames: ignoredNames, limit: limit)
    }

    /// Writes an executable `/bin/sh` stub named `name` (outside `root`) whose body is `script`,
    /// standing in for `rg`/`git` so the subprocess plumbing is tested without either installed.
    private func makeStubTool(_ name: String, script: String) throws -> URL {
        let url = tempDir.appendingPathComponent(name)
        try ("#!/bin/sh\n" + script + "\n").write(to: url, atomically: true, encoding: .utf8)
        try FileManager.default.setAttributes(
            [.posixPermissions: 0o755], ofItemAtPath: url.path)
        return url
    }

    /// The real `git`, or skip — it's effectively always present on a dev Mac, so these run.
    private func realGit() throws -> URL {
        guard let git = WorkspaceFileEnumerator.gitExecutable else {
            throw XCTSkip("git is not installed")
        }
        return git
    }

    /// Run the real `git` with `arguments` inside `root` (repo setup for the git-tier tests).
    /// `expectSuccess: false` is for commands that fail by design (a conflicting merge).
    private func runGit(_ arguments: [String], expectSuccess: Bool = true) throws {
        let process = Process()
        process.executableURL = try realGit()
        process.arguments = arguments
        process.currentDirectoryURL = root
        process.standardOutput = FileHandle.nullDevice
        process.standardError = FileHandle.nullDevice
        try process.run()
        process.waitUntilExit()
        if expectSuccess {
            XCTAssertEqual(
                process.terminationStatus, 0, "git \(arguments.joined(separator: " ")) failed")
        }
    }

    /// Commit the index with a self-contained identity — the developer's global config may lack
    /// one (CI) or enable commit signing, and neither should decide a test.
    private func commit(_ message: String) throws {
        try runGit([
            "-c", "user.name=Steward Tests",
            "-c", "user.email=tests@example.invalid",
            "-c", "commit.gpgsign=false",
            "commit", "-q", "-m", message,
        ])
    }

    // MARK: - End-to-end (tier-agnostic)

    /// Files at every depth are returned with their root-relative display path; directories aren't.
    /// Goes through the real `matches` entry point: this fixture has no ignorable names and no
    /// `.gitignore`, so every tier — whichever this machine ends up on — must return the same list.
    func testReturnsFilesRecursivelyAndNotDirectories() async throws {
        try makeFile("a.txt")
        try makeFile("sub/b.swift")
        try makeFile("sub/deep/c.md")
        try makeDir("emptydir")

        let matches = await WorkspaceFileEnumerator.matches(under: root)
        XCTAssertEqual(paths(matches), ["a.txt", "sub/b.swift", "sub/deep/c.md"])
    }

    // MARK: - Native tier

    /// The match's `relativePath` is the `/`-joined path relative to the root, and its `url` is the
    /// real on-disk file.
    func testMatchCarriesRelativePathAndURL() throws {
        try makeFile("sub/b.swift")

        let matches = nativeScan()
        XCTAssertEqual(matches.count, 1)
        XCTAssertEqual(matches[0].relativePath, "sub/b.swift")
        XCTAssertEqual(matches[0].url.lastPathComponent, "b.swift")
    }

    /// An ignored directory (`.git`, `node_modules`, …) is skipped whole — none of its files appear.
    func testSkipsIgnoredDirectories() throws {
        try makeFile("keep.swift")
        try makeFile(".git/config")
        try makeFile("node_modules/pkg/index.js")

        XCTAssertEqual(paths(nativeScan()), ["keep.swift"])
    }

    /// The native tier prunes generated build/tooling output (`dist`, `build`, `vendor`,
    /// `coverage`, `.next`, …) so the file budget stays on real source — a wider set than the
    /// browser hides. See `WorkspaceFileEnumerator.defaultIgnoredNames`.
    func testSkipsBuildOutputDirectories() throws {
        try makeFile("src/app.swift")
        try makeFile("dist/bundle.js")
        try makeFile("build/artifact.o")
        try makeFile("out/index.html")
        try makeFile("coverage/report.xml")
        try makeFile("vendor/lib/autoload.php")
        try makeFile("web/.next/cache.bin")

        XCTAssertEqual(paths(nativeScan()), ["src/app.swift"])
    }

    /// The palette's default ignore set is a strict superset of the browser's, so anything the
    /// browser hides the palette hides too — the extra names only *add* pruning, never remove it.
    func testDefaultIgnoreSetIsSupersetOfBrowsers() {
        XCTAssertTrue(
            FileNode.defaultIgnoredNames.isSubset(of: WorkspaceFileEnumerator.defaultIgnoredNames))
    }

    /// An ignored *file* name (`.DS_Store`) is dropped at every depth — the ignore set applies to
    /// files too, not just directories, matching the browser's `FileNode`.
    func testSkipsIgnoredFiles() throws {
        try makeFile("keep.swift")
        try makeFile(".DS_Store")
        try makeFile("sub/.DS_Store")

        XCTAssertEqual(paths(nativeScan()), ["keep.swift"])
    }

    /// Dotfiles that aren't in the ignore set stay visible — same policy as the browser's `FileNode`.
    func testKeepsDotfiles() throws {
        try makeFile(".gitignore")
        try makeFile("src/.env")

        XCTAssertEqual(paths(nativeScan()), [".gitignore", "src/.env"])
    }

    /// A symlink — to a file or a directory — is returned as a leaf and never descended into (the
    /// enumerator doesn't follow symlinks), so a dir symlink yields no `linkdir/…` entries and can't
    /// form a cycle. Matches `FileNode`'s symlink-as-leaf treatment.
    func testSymlinksAreLeavesAndNotDescendedInto() throws {
        try makeFile("real.txt")
        try makeDir("realdir")
        try makeFile("realdir/inside.txt")
        try FileManager.default.createSymbolicLink(
            at: root.appendingPathComponent("linkfile.txt"),
            withDestinationURL: root.appendingPathComponent("real.txt"))
        try FileManager.default.createSymbolicLink(
            at: root.appendingPathComponent("linkdir"),
            withDestinationURL: root.appendingPathComponent("realdir"))

        // Both symlinks appear as leaves; the dir symlink wasn't descended into (no
        // `linkdir/inside.txt`). The real file and the real directory's file are present too.
        XCTAssertEqual(
            paths(nativeScan()),
            ["linkdir", "linkfile.txt", "real.txt", "realdir/inside.txt"])
    }

    /// The `limit` caps how many files come back.
    func testHonorsLimit() throws {
        for index in 0..<10 { try makeFile("file\(index).txt") }

        XCTAssertEqual(nativeScan(limit: 4).count, 4)
    }

    /// A custom ignore set overrides the default (here nothing is ignored, so `.git` is included).
    func testCustomIgnoredNamesOverrideDefault() throws {
        try makeFile("keep.swift")
        try makeFile(".git/config")

        XCTAssertEqual(paths(nativeScan(ignoredNames: [])), [".git/config", "keep.swift"])
    }

    /// A nonexistent root yields no files rather than throwing — on every tier: the subprocess
    /// tiers can't launch in a missing working directory and fall through, and the native walk
    /// returns nothing.
    func testNonexistentRootYieldsEmpty() async throws {
        let missing = tempDir.appendingPathComponent("does-not-exist", isDirectory: true)
        let matches = await WorkspaceFileEnumerator.matches(under: missing)
        XCTAssertTrue(matches.isEmpty)
    }

    // MARK: - Subprocess plumbing (stub tools)

    /// NUL-separated tool output becomes matches: each path is kept verbatim as the relative
    /// display path and appended to the root for the URL.
    func testStubToolOutputBecomesMatches() throws {
        let stub = try makeStubTool("rg", script: "printf 'a.txt\\0sub deep/b file.swift\\0'")

        let matches = WorkspaceFileEnumerator.scan(
            under: root, ripgrep: stub, git: nil, ignoredNames: [], limit: 10)
        XCTAssertEqual(paths(matches), ["a.txt", "sub deep/b file.swift"])
        XCTAssertEqual(
            matches.map(\.url.path).sorted(),
            [root.appendingPathComponent("a.txt").path,
             root.appendingPathComponent("sub deep/b file.swift").path].sorted())
    }

    /// A tool that streams more paths than `limit` is cut off: exactly `limit` come back, and the
    /// call returns promptly (no deadlock) even though the stub would emit far more than a pipe
    /// buffer holds. (The prompt return comes from terminate-plus-close of the read end; this test
    /// can't distinguish the two — a stub killed by SIGPIPE alone would behave the same.)
    func testStubToolIsCappedAtLimitWithoutDeadlock() throws {
        let stub = try makeStubTool("rg", script: """
            i=0
            while [ $i -lt 20000 ]; do
              printf 'file%d.txt\\0' $i
              i=$((i+1))
            done
            """)

        let matches = WorkspaceFileEnumerator.scan(
            under: root, ripgrep: stub, git: nil, ignoredNames: [], limit: 100)
        XCTAssertEqual(matches.count, 100)
    }

    /// NUL separation exists so a filename containing a *newline* survives intact — the failure
    /// mode line-based parsing would have.
    func testStubToolKeepsNewlineInFilename() throws {
        let stub = try makeStubTool("rg", script: "printf 'a\\nb.txt\\0'")

        let matches = WorkspaceFileEnumerator.scan(
            under: root, ripgrep: stub, git: nil, ignoredNames: [], limit: 10)
        XCTAssertEqual(paths(matches), ["a\nb.txt"])
    }

    /// A non-UTF-8 entry is skipped, without failing the tier or producing a garbage row.
    func testStubToolSkipsNonUTF8Entries() throws {
        let stub = try makeStubTool("rg", script: "printf '\\370\\0ok.txt\\0'")

        let matches = WorkspaceFileEnumerator.scan(
            under: root, ripgrep: stub, git: nil, ignoredNames: [], limit: 10)
        XCTAssertEqual(paths(matches), ["ok.txt"])
    }

    /// Entries split across pipe-buffer chunks reassemble correctly: with `limit` above the total,
    /// the parser must consume many reads (20k entries is far more than one ~64 KB pipe chunk) and
    /// still account for every entry exactly once.
    func testStubToolReassemblesEntriesAcrossChunks() throws {
        let stub = try makeStubTool("rg", script: """
            i=0
            while [ $i -lt 20000 ]; do
              printf 'file%d.txt\\0' $i
              i=$((i+1))
            done
            """)

        let matches = WorkspaceFileEnumerator.scan(
            under: root, ripgrep: stub, git: nil, ignoredNames: [], limit: 50000)
        XCTAssertEqual(matches.count, 20000)
        XCTAssertEqual(Set(matches.map(\.relativePath)).count, 20000)
    }

    /// A tool that streams output with *no* NUL separators isn't speaking the protocol: the tier
    /// fails after a bounded buffer instead of accumulating the stream without limit, and the scan
    /// falls through to the native walk.
    func testStubToolWithoutSeparatorsFallsThrough() throws {
        try makeFile("real.swift")
        let stub = try makeStubTool(
            "rg", script: "dd if=/dev/zero bs=1048576 count=2 2>/dev/null | tr '\\0' 'x'")

        let matches = WorkspaceFileEnumerator.scan(
            under: root, ripgrep: stub, git: nil,
            ignoredNames: WorkspaceFileEnumerator.defaultIgnoredNames,
            limit: WorkspaceFileEnumerator.defaultLimit)
        XCTAssertEqual(paths(matches), ["real.swift"])
    }

    /// A tool exiting nonzero is a tier failure, not a truncated answer — its partial output is
    /// discarded and the scan falls through (here to the native walk, which sees the real tree).
    func testStubToolFailureFallsThroughToNativeWalk() throws {
        try makeFile("real.swift")
        try makeFile("dist/bundle.js")
        let stub = try makeStubTool("rg", script: "printf 'phantom.txt\\0'; exit 3")

        let matches = WorkspaceFileEnumerator.scan(
            under: root, ripgrep: stub, git: nil,
            ignoredNames: WorkspaceFileEnumerator.defaultIgnoredNames,
            limit: WorkspaceFileEnumerator.defaultLimit)
        // Native-tier result: the phantom path is gone and the hardcoded set pruned `dist/`.
        XCTAssertEqual(paths(matches), ["real.swift"])
    }

    /// A missing tool binary can't launch — same fall-through as a failing one.
    func testMissingToolFallsThroughToNativeWalk() throws {
        try makeFile("real.swift")
        let missing = tempDir.appendingPathComponent("no-such-rg")

        let matches = WorkspaceFileEnumerator.scan(
            under: root, ripgrep: missing, git: nil,
            ignoredNames: WorkspaceFileEnumerator.defaultIgnoredNames,
            limit: WorkspaceFileEnumerator.defaultLimit)
        XCTAssertEqual(paths(matches), ["real.swift"])
    }

    /// A tool exiting 0 with no output is a *real* empty answer, not a failure: the scan returns
    /// empty rather than falling through to a tier that would see the tree differently.
    func testStubToolEmptySuccessIsAnswer() throws {
        try makeFile("real.swift")
        let stub = try makeStubTool("rg", script: "exit 0")

        let matches = WorkspaceFileEnumerator.scan(
            under: root, ripgrep: stub, git: nil,
            ignoredNames: WorkspaceFileEnumerator.defaultIgnoredNames,
            limit: WorkspaceFileEnumerator.defaultLimit)
        XCTAssertTrue(matches.isEmpty)
    }

    /// The first tier that succeeds wins: a working ripgrep stub means the git tier and the native
    /// walk are never consulted (the stub's fabricated answer comes back, not the on-disk tree).
    func testScanPrefersRipgrepOverLaterTiers() throws {
        try makeFile("ondisk.swift")
        let rgStub = try makeStubTool("rg", script: "printf 'from-rg.txt\\0'")
        let gitStub = try makeStubTool("git", script: "printf 'from-git.txt\\0'")

        let matches = WorkspaceFileEnumerator.scan(
            under: root, ripgrep: rgStub, git: gitStub,
            ignoredNames: WorkspaceFileEnumerator.defaultIgnoredNames,
            limit: WorkspaceFileEnumerator.defaultLimit)
        XCTAssertEqual(paths(matches), ["from-rg.txt"])
    }

    /// With no ripgrep, the git tier answers (stubbed here; the real git tier has its own tests).
    func testScanUsesGitTierWhenRipgrepIsMissing() throws {
        let gitStub = try makeStubTool("git", script: "printf 'from-git.txt\\0'")

        let matches = WorkspaceFileEnumerator.scan(
            under: root, ripgrep: nil, git: gitStub,
            ignoredNames: WorkspaceFileEnumerator.defaultIgnoredNames,
            limit: WorkspaceFileEnumerator.defaultLimit)
        XCTAssertEqual(paths(matches), ["from-git.txt"])
    }

    // MARK: - Git tier (real git)
    //
    // Production behavior deliberately honors the developer's *global* git excludes, so these
    // tests can't disable them — instead every fixture name is unusual (`swignored/`, `*.swlog`)
    // so no plausible global rule (`.env`, `dist/`, `*.log`, …) can swallow one and flake the test.

    /// In a git repo, `.gitignore` decides what's hidden — not the hardcoded set. Ignored paths
    /// (dir and glob patterns) are pruned; untracked-but-not-ignored files, dotfiles included,
    /// are listed; `.git` internals never appear.
    func testGitTierHonorsGitignore() throws {
        let git = try realGit()
        try runGit(["init", "-q"])
        try makeFile(".gitignore")
        try "swignored/\n*.swlog\n".write(
            to: root.appendingPathComponent(".gitignore"), atomically: true, encoding: .utf8)
        try makeFile("src/app.swift")
        try makeFile("swignored/bundle.js")
        try makeFile("debug.swlog")

        let matches = WorkspaceFileEnumerator.gitMatches(
            under: root, executable: git, limit: WorkspaceFileEnumerator.defaultLimit)
        XCTAssertEqual(paths(try XCTUnwrap(matches)), [".gitignore", "src/app.swift"])
    }

    /// A nested `.gitignore` prunes within its own directory — the per-directory semantics the
    /// hardcoded set never had.
    func testGitTierHonorsNestedGitignore() throws {
        let git = try realGit()
        try runGit(["init", "-q"])
        try makeFile("sub/.gitignore")
        try "swgen/\n".write(
            to: root.appendingPathComponent("sub/.gitignore"), atomically: true, encoding: .utf8)
        try makeFile("sub/real.js")
        try makeFile("sub/swgen/machine.js")
        try makeFile("swgen/kept.js") // the nested rule doesn't reach up to the root

        let matches = WorkspaceFileEnumerator.gitMatches(
            under: root, executable: git, limit: WorkspaceFileEnumerator.defaultLimit)
        XCTAssertEqual(
            paths(try XCTUnwrap(matches)),
            ["sub/.gitignore", "sub/real.js", "swgen/kept.js"])
    }

    /// A file the project *tracks* stays searchable even when an ignore rule matches it — the #92
    /// promise that a committed `dist/` is never hidden the way the hardcoded name list hid it.
    func testGitTierKeepsTrackedFilesMatchingIgnoreRules() throws {
        let git = try realGit()
        try runGit(["init", "-q"])
        try makeFile(".gitignore")
        try "swignored/\n".write(
            to: root.appendingPathComponent(".gitignore"), atomically: true, encoding: .utf8)
        try makeFile("swignored/bundle.js")
        try runGit(["add", "-f", "swignored/bundle.js"])

        let matches = WorkspaceFileEnumerator.gitMatches(
            under: root, executable: git, limit: WorkspaceFileEnumerator.defaultLimit)
        XCTAssertEqual(paths(try XCTUnwrap(matches)), [".gitignore", "swignored/bundle.js"])
    }

    /// `.git/info/exclude` rules are honored too (part of git's standard exclude sources).
    func testGitTierHonorsInfoExclude() throws {
        let git = try realGit()
        try runGit(["init", "-q"])
        try "sw-excluded.txt\n".write(
            to: root.appendingPathComponent(".git/info/exclude"), atomically: true, encoding: .utf8)
        try makeFile("sw-excluded.txt")
        try makeFile("sw-public.txt")

        let matches = WorkspaceFileEnumerator.gitMatches(
            under: root, executable: git, limit: WorkspaceFileEnumerator.defaultLimit)
        XCTAssertEqual(paths(try XCTUnwrap(matches)), ["sw-public.txt"])
    }

    /// Mid-merge, a conflicted file sits in the index at multiple stages, which `--cached` would
    /// list once *per stage* — `--deduplicate` keeps it a single palette row.
    func testGitTierListsConflictedFileOnce() throws {
        let git = try realGit()
        try runGit(["init", "-q", "-b", "main"])
        try makeFile("f.txt")
        try runGit(["add", "f.txt"])
        try commit("base")
        try runGit(["checkout", "-q", "-b", "side"])
        try "side\n".write(to: root.appendingPathComponent("f.txt"), atomically: true, encoding: .utf8)
        try runGit(["add", "f.txt"])
        try commit("side")
        try runGit(["checkout", "-q", "main"])
        try "main\n".write(to: root.appendingPathComponent("f.txt"), atomically: true, encoding: .utf8)
        try runGit(["add", "f.txt"])
        try commit("main")
        try runGit(["merge", "side"], expectSuccess: false) // conflicts by construction

        let matches = WorkspaceFileEnumerator.gitMatches(
            under: root, executable: git, limit: WorkspaceFileEnumerator.defaultLimit)
        XCTAssertEqual(paths(try XCTUnwrap(matches)), ["f.txt"])
    }

    /// Outside a git repository the tier reports "not applicable" (`nil`), so the scan falls
    /// through — it doesn't misread git's exit-128 complaint as an empty tree.
    func testGitTierIsNilOutsideRepo() throws {
        let git = try realGit()
        try makeFile("file.txt")

        let matches = WorkspaceFileEnumerator.gitMatches(
            under: root, executable: git, limit: WorkspaceFileEnumerator.defaultLimit)
        XCTAssertNil(matches)
    }

    /// The git tier honors `limit` like every other tier.
    func testGitTierHonorsLimit() throws {
        let git = try realGit()
        try runGit(["init", "-q"])
        for index in 0..<10 { try makeFile("file\(index).txt") }

        let matches = WorkspaceFileEnumerator.gitMatches(under: root, executable: git, limit: 4)
        XCTAssertEqual(try XCTUnwrap(matches).count, 4)
    }

    // MARK: - Ripgrep tier (real rg, when installed)

    /// With a real ripgrep, `.gitignore` decides what's hidden — even without a git repo
    /// (`--no-require-git`) — dotfiles stay, and `.git`-style VCS metadata is excluded by glob.
    /// Skips on machines without `rg`; the tier's plumbing is covered by the stub tests above.
    /// The dotfile is deliberately an unusual name: a common one like `.env` sits in many users'
    /// *global* gitignore, which rg (correctly) honors, and this test must not depend on that.
    func testRipgrepTierHonorsGitignoreWhenInstalled() throws {
        guard let rg = WorkspaceFileEnumerator.ripgrepExecutable else {
            throw XCTSkip("ripgrep is not installed")
        }
        try makeFile(".gitignore")
        try "dist/\n*.log\n".write(
            to: root.appendingPathComponent(".gitignore"), atomically: true, encoding: .utf8)
        try makeFile("src/app.swift")
        try makeFile("src/.steward-test-dotfile")
        try makeFile("dist/bundle.js")
        try makeFile("debug.log")
        try makeFile(".git/config")

        let matches = WorkspaceFileEnumerator.ripgrepMatches(
            under: root, executable: rg, limit: WorkspaceFileEnumerator.defaultLimit)
        XCTAssertEqual(
            paths(try XCTUnwrap(matches)),
            [".gitignore", "src/.steward-test-dotfile", "src/app.swift"])
    }
}
