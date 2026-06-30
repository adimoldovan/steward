import Foundation

/// The result of reading git status for a workspace: which repo (if any) it belongs to and its
/// changed files split into the two groups (#28).
struct GitStatusResult: Equatable {
    /// The repository's top-level directory, or `nil` when the workspace isn't inside a git repo.
    /// Paths in `staged`/`unstaged` are relative to this, so the pane resolves files against it.
    let repositoryRoot: URL?
    let staged: [GitFileStatus]
    let unstaged: [GitFileStatus]

    /// Whether the workspace is inside a git repository at all. When false the pane shows an
    /// explanatory empty state rather than an empty list.
    var isRepository: Bool { repositoryRoot != nil }

    var isEmpty: Bool { staged.isEmpty && unstaged.isEmpty }

    /// The result for a directory that isn't inside any git repository.
    static let notARepository = GitStatusResult(repositoryRoot: nil, staged: [], unstaged: [])
}

/// Runs `git` to read a workspace's status for the changed-files pane (#28).
///
/// The app isn't sandboxed (see `Steward.entitlements`), so it shells out to the system `git` at
/// `/usr/bin/git` — the standard macOS shim that dispatches to the active developer-dir git, present
/// on any Mac set up to build this project. Two invocations: `rev-parse --show-toplevel` to find the
/// repo root (and detect "not a repo"), then `status --porcelain=v1 -z` parsed by `GitStatusParser`.
///
/// `git`'s output (notably `--show-toplevel`) is relative to the repository root, not the directory
/// it ran in, so the reader runs from the workspace root but resolves file URLs against the repo
/// root — correct even when the workspace is a subdirectory of a larger repo.
enum GitStatusReader {
    static func read(workspaceRoot: URL) async -> GitStatusResult {
        guard let top = await run(["rev-parse", "--show-toplevel"], in: workspaceRoot),
              top.status == 0 else {
            // Non-zero (typically 128) means "not a git repository", as does a failure to launch.
            return .notARepository
        }
        let trimmed = String(decoding: top.stdout, as: UTF8.self).trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return .notARepository }
        let repositoryRoot = URL(fileURLWithPath: trimmed, isDirectory: true)

        // `--no-optional-locks` keeps this read-only poll from taking `.git/index.lock` to
        // opportunistically refresh the index. That matters because the pane re-runs on every
        // FSEvents batch: a plain `git status` can rewrite `.git/index`, which the workspace watcher
        // sees, bumping the change token and re-triggering this read — a feedback loop — and it would
        // contend with a concurrent git command in the terminal pane. GUI git tools poll this way.
        guard let status = await run(["--no-optional-locks", "status", "--porcelain=v1", "-z"], in: workspaceRoot),
              status.status == 0 else {
            // It's a repo, but the status read failed — show it as a clean repo rather than claiming
            // it isn't one.
            return GitStatusResult(repositoryRoot: repositoryRoot, staged: [], unstaged: [])
        }
        let output = String(decoding: status.stdout, as: UTF8.self)
        let parsed = GitStatusParser.parse(porcelainZ: output)
        return GitStatusResult(repositoryRoot: repositoryRoot, staged: parsed.staged, unstaged: parsed.unstaged)
    }

    /// Run `/usr/bin/git` with `arguments` in `directory`, returning its exit status and stdout, or
    /// `nil` if the process couldn't be launched. Runs on a background queue (git I/O blocks) and
    /// bridges back via a continuation; stderr is discarded since callers only act on the exit code.
    private static func run(_ arguments: [String], in directory: URL) async -> (status: Int32, stdout: Data)? {
        await withCheckedContinuation { continuation in
            DispatchQueue.global(qos: .userInitiated).async {
                let process = Process()
                process.executableURL = URL(fileURLWithPath: "/usr/bin/git")
                process.arguments = arguments
                process.currentDirectoryURL = directory
                let output = Pipe()
                process.standardOutput = output
                process.standardError = Pipe()
                do {
                    try process.run()
                } catch {
                    continuation.resume(returning: nil)
                    return
                }
                // Read before waiting: draining the pipe lets git finish writing without filling and
                // blocking on the (bounded) pipe buffer. Status output is small, so this is safe.
                let data = output.fileHandleForReading.readDataToEndOfFile()
                process.waitUntilExit()
                continuation.resume(returning: (process.terminationStatus, data))
            }
        }
    }
}
