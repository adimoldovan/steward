import Foundation

/// Runs the system `git` for the read-only git features (the changed-files pane #28 and the diff
/// viewer #37).
///
/// The app isn't sandboxed (see `Steward.entitlements`), so it shells out to the system `git` at
/// `/usr/bin/git` — the standard macOS shim that dispatches to the active developer-dir git, present
/// on any Mac set up to build this project. Shared by `GitStatusReader` and `GitDiffReader` so both
/// launch git the same way.
enum GitProcess {
    /// Run `/usr/bin/git` with `arguments` in `directory`, returning its exit status and stdout, or
    /// `nil` if the process couldn't be launched. Runs on a background queue (git I/O blocks) and
    /// bridges back via a continuation; stderr is discarded since callers only act on the exit code.
    static func run(_ arguments: [String], in directory: URL) async -> (status: Int32, stdout: Data)? {
        await withCheckedContinuation { continuation in
            DispatchQueue.global(qos: .userInitiated).async {
                let process = Process()
                process.executableURL = URL(fileURLWithPath: "/usr/bin/git")
                process.arguments = arguments
                process.currentDirectoryURL = directory
                let output = Pipe()
                process.standardOutput = output
                // Send stderr to /dev/null rather than an unread `Pipe`: only stdout is drained
                // below, so a git command that wrote more than the ~64KB stderr pipe buffer (advice,
                // warnings) would block on the write and never close stdout, deadlocking the
                // `readDataToEndOfFile` here. We discard stderr anyway, so the null device is both
                // safe and deadlock-proof.
                process.standardError = FileHandle.nullDevice
                do {
                    try process.run()
                } catch {
                    continuation.resume(returning: nil)
                    return
                }
                // Read before waiting: draining the pipe lets git finish writing without filling and
                // blocking on the (bounded) pipe buffer. A diff can be large, so this matters — a
                // process whose output overran the buffer would deadlock on `waitUntilExit`.
                let data = output.fileHandleForReading.readDataToEndOfFile()
                process.waitUntilExit()
                continuation.resume(returning: (process.terminationStatus, data))
            }
        }
    }
}
