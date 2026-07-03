import Foundation

/// Resolves a Fizzy board's web URL from its board id, for the "open board in Fizzy" convenience link
/// in the issues pane header when a workspace's issue source is Fizzy (#63).
///
/// The board id alone can't be turned into a URL locally — the web URL is account-scoped
/// (`https://app.fizzy.do/<account>/boards/<id>`) and the account isn't known here — so it's fetched
/// with `fizzy board show <id>`, whose envelope carries the ready-made `url`. Runs through the same
/// login-shell runner as `FizzyCardsReader`, so it picks up the user's Fizzy auth and the per-project
/// `.fizzy.yaml` account. `parse` is pure, so the envelope handling is unit-tested without spawning
/// `fizzy`.
enum FizzyBoardURL {
    /// Build the `fizzy board show` command. The board id is single-quote-escaped before interpolation
    /// (it's user-entered and run through a shell) exactly as `FizzyCardsReader.command` does, so a
    /// bogus id just yields a clean "not found" — surfaced here as a nil URL (the link is hidden).
    static func command(boardID: String) -> String {
        let escaped = boardID.replacingOccurrences(of: "'", with: "'\\''")
        return "fizzy board show '\(escaped)'"
    }

    /// The board's web URL, or nil when it can't be resolved (fizzy missing, not authenticated, unknown
    /// board, malformed output) — the header simply hides the link then. Runs `fizzy` off the main
    /// thread and resumes on the caller's actor.
    static func read(boardID: String, workspaceRoot: URL) async -> URL? {
        guard case let .completed(_, stdout, _) = await LoginShellCLI.run(
            command(boardID: boardID),
            workingDirectory: workspaceRoot
        ) else {
            return nil
        }
        // Raw stdout first (the clean case), then an object-slice fallback for a login-interactive shell
        // that prepends rc chatter — the same two-step `FizzyCardsReader` uses.
        return parse(stdout) ?? parse(LoginShellCLI.jsonObjectSlice(of: stdout))
    }

    /// Parse the board web URL out of `fizzy board show`'s envelope
    /// (`{"success":true,"data":{"url":…}}`), or nil when the bytes aren't that envelope or it carries
    /// no usable url (an error envelope, malformed output).
    static func parse(_ output: Data) -> URL? {
        guard let envelope = try? JSONDecoder().decode(Envelope.self, from: output),
              envelope.success else {
            return nil
        }
        return envelope.data?.url
    }

    /// Convenience for callers (and tests) holding the output as text.
    static func parse(_ output: String) -> URL? {
        parse(Data(output.utf8))
    }

    /// The `fizzy board show` response envelope — only the board `url` is needed; the many other keys
    /// `fizzy` emits are ignored by `Decodable`.
    private struct Envelope: Decodable {
        let success: Bool
        let data: Board?
        struct Board: Decodable {
            let url: URL
        }
    }
}
