import Foundation

/// A git command that ran but failed, carrying a human-readable message (git's own output, or a
/// launch-failure note) for the UI to surface in an alert. The one error type every git write
/// service (stage, sync, pull, worktree) returns, so `ChangedFilesView.perform` surfaces any of
/// them — a stage/unstage/discard or a fetch/pull/push — through one code path (f-176).
struct GitActionError: Error, Equatable {
    let message: String
}

extension GitActionError {
    /// Map a `GitProcess` result to success/failure: a nil result is a launch failure, a non-zero
    /// status is a git error whose merged output becomes the message (falling back to the exit code
    /// when git said nothing). The shared tail of every git write service's command runner.
    static func outcome(
        of result: (status: Int32, stdout: Data)?,
        context: String
    ) -> Result<Void, GitActionError> {
        guard let result else {
            return .failure(GitActionError(message: "\(context): could not launch git."))
        }
        if result.status == 0 { return .success(()) }
        let output = String(decoding: result.stdout, as: UTF8.self)
            .trimmingCharacters(in: .whitespacesAndNewlines)
        let detail = output.isEmpty ? "git exited with status \(result.status)." : output
        return .failure(GitActionError(message: "\(context):\n\(detail)"))
    }
}
