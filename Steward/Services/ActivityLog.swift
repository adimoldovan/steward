import Foundation

/// One recorded subprocess launch, as the Activity pane renders it (f-242).
struct ActivityEntry: Identifiable, Sendable {
    /// How the launch ended — the three shapes `ProcessRunner.Outcome` can take, with the launch
    /// error reduced to its message so the entry stays `Sendable`.
    enum Outcome: Sendable, Equatable {
        case exited(Int32)
        case launchFailed
        case timedOut

        /// Anything but a clean exit, which is what the pane colours red.
        var isFailure: Bool {
            if case .exited(0) = self { return false }
            return true
        }
    }

    let id = UUID()
    let startedAt: Date
    let duration: TimeInterval
    /// The command as run, unwrapped from its login-shell flags and redacted (see `ActivityLog`).
    let command: String
    let outcome: Outcome
    /// What the launch produced, truncated to `ActivityLog.maxOutputBytes` and redacted: the captured
    /// streams for a completed run, the launch error's message for one that never started, empty for a
    /// timeout or a run that discarded both streams.
    let output: String
}

/// The in-memory record of every command Steward ran on a workspace's behalf (f-242) — auto-pull, the
/// git status/branch/diff reads, worktree creation, and the `gh`/`fizzy` calls behind the issues, cards,
/// PR, and CI panes. `ProcessRunner.run` is the one chokepoint they all funnel through, so recording
/// there covers every caller for free — only the handful that run outside the workspace they belong to
/// say anything about it (see the attribution note below).
///
/// **Attribution is by working directory**, unless the launch names another. A launch is filed under
/// `Configuration.directory`, which for almost every git/`gh`/`fizzy` call is the workspace root the work
/// was done for — so the pane reads back its own workspace's entries by root URL with nothing threaded
/// through the call sites. The directory isn't stored per entry because it's the key: every row in a pane
/// ran in the same place, so showing it would be a constant column.
///
/// A launch that runs somewhere other than the workspace root either names the workspace it belongs to
/// — `Configuration.attributionDirectory`, which documents the rule and which of git's readers set it
/// (f-250) — or lands where it ran:
/// - A launch with **neither a directory nor an attribution** (the `ExternalApps` launchers) is dropped
///   — no workspace to file it under.
/// - **`git worktree add`** runs in the parent repo, so it files under the parent, not the worktree it
///   creates.
///
/// The readers that do name one (`GitDiffReader`, `GitStageService`, `GitSyncService`, all running in
/// the repository root of a workspace that may sit below it) take `attributedTo` as a **required**
/// argument, rather than one defaulting to the cwd: forgetting it would cost a pane its diff, stage,
/// and sync rows while leaving it looking like it works, which is not a failure anyone reports.
///
/// **Captured output can carry a credential, so it's redacted.** Steward passes no secret in an argument
/// or an environment variable (the one credential the app holds, the Linear API key, goes over
/// `URLSession`; `gh` and `fizzy` read their own auth from their own config, and the only environment
/// injected is git's non-interactive flags — which is why `Configuration.environment` is never recorded).
/// But *what a command prints* is a different question, and at least one call site prints a secret:
/// `GitHubRemoteURL.repoURL` runs `git remote get-url origin`, which returns the remote verbatim — and a
/// repo cloned with a PAT has one like `https://user:ghp_…@github.com/o/r.git`. `GitPullService`'s merged
/// stderr can quote the same URL back in a transport error. So both the command line and the captured
/// output go through `redacting`, at the chokepoint rather than per call site, and the pane never shows
/// the password half of a URL.
///
/// Memory is bounded three ways: `maxEntriesPerWorkspace` per ring, `maxOutputBytes` per entry (a
/// `git diff` read is large enough to matter), and `maxDirectories` rings in total — the sidebar's PR/CI
/// detectors run commands in every linked worktree, none of which ever gets a pane, so without the last
/// bound a long session accumulates rings nothing can read. Nothing is persisted; the log starts empty
/// each launch.
@MainActor
final class ActivityLog: ObservableObject {
    static let shared = ActivityLog()

    /// Ring size per workspace. Deep enough to cover a session's worth of pane refreshes and still
    /// bounded; the oldest entries fall off the back.
    nonisolated static let maxEntriesPerWorkspace = 200

    /// Cap on the captured output kept per entry. A `git diff` read can run to megabytes, and the pane
    /// only ever shows enough to tell what happened.
    nonisolated static let maxOutputBytes = 4096

    /// How far past `maxOutputBytes` redaction still looks, so a URL straddling the truncation boundary
    /// is matched whole rather than losing its `@` to the cut. Comfortably longer than any remote URL
    /// git emits — a *userinfo* longer than this straddling the window's far edge would still show a
    /// prefix, which no real remote comes near — and small enough that the scan stays sub-millisecond
    /// (see `capturedOutput`).
    nonisolated static let redactionSlack = 2048

    /// How many directories keep a ring. Comfortably more than the workspaces and worktrees one session
    /// touches; past it the least-recently-used ring is dropped whole.
    nonisolated static let maxDirectories = 32

    /// Rings by directory key, each held **oldest first** so trimming drops the genuine oldest.
    @Published private var entriesByDirectory: [String: [ActivityEntry]] = [:]

    /// Directory keys in least-recently-recorded order, so the cap evicts the ring that has gone
    /// quietest rather than an arbitrary one.
    private var directoryOrder: [String] = []

    /// The launches recorded for `directory`, newest first. Takes an already-resolved key rather than
    /// a `URL` because this is read from a SwiftUI `body`: resolving here would put a filesystem
    /// syscall on every pass — and on a remote workspace that syscall crosses the OrbStack bridge
    /// mount, which is not free when the VM is stopped. `ActivityPane` resolves once and holds it.
    func entries(forKey key: String) -> [ActivityEntry] {
        (entriesByDirectory[key] ?? []).reversed()
    }

    /// Directory keys currently holding a ring, least-recently-recorded first. Exposed for the tests
    /// that pin the directory cap and the drop of an unattributable launch.
    var recordedDirectories: [String] { directoryOrder }

    func record(_ entry: ActivityEntry, forKey key: String) {
        var ring = entriesByDirectory[key] ?? []
        // Insert by start time, not arrival: recording hops to the main actor asynchronously, so a slow
        // command finishes after ones that started later. Appending would let that stale entry outlive
        // newer ones at the trim, leaving the list missing rows newer than the ones it shows. Nearly
        // every insert is still an append, which `lastIndex` finds on its first step.
        let position = ring.lastIndex { $0.startedAt <= entry.startedAt }.map { $0 + 1 } ?? 0
        ring.insert(entry, at: position)
        if ring.count > Self.maxEntriesPerWorkspace {
            ring.removeFirst(ring.count - Self.maxEntriesPerWorkspace)
        }
        entriesByDirectory[key] = ring

        directoryOrder.removeAll { $0 == key }
        directoryOrder.append(key)
        while directoryOrder.count > Self.maxDirectories {
            entriesByDirectory.removeValue(forKey: directoryOrder.removeFirst())
        }
    }

    /// Only for tests — the app never clears the log.
    func removeAll() {
        entriesByDirectory.removeAll()
        directoryOrder.removeAll()
    }

    /// Path key for a directory, resolved so the *same* directory reached two ways lands in one ring.
    /// Called off the main thread (from the `nonisolated` recorder) and once per pane, never per render:
    /// it hits the filesystem, and `record` runs for *every* subprocess whether a pane is open or not.
    /// Kept because two spellings of one directory would otherwise split into two rings, and the pane
    /// reads only the one it asks for — showing a workspace missing a whole category of command while
    /// looking like it works. The case that proved it: keys taken from a path git reported (`rev-parse
    /// --show-toplevel` returns the **physical** one) against a workspace root reached through a
    /// symlink (`~/code` → an external volume, anything under `/tmp`). Attribution now keeps those
    /// particular launches on the workspace's own spelling, so this is insurance rather than a live
    /// pairing — at one `realpath` per spawn, nothing beside the spawn.
    ///
    /// Safe for a remote workspace: an OrbStack bridge path (`~/OrbStack/<machine>/…`) is a real mount,
    /// not a symlink, so resolving leaves it exactly as it is.
    nonisolated static func key(for directory: URL) -> String {
        directory.resolvingSymlinksInPath().path
    }

    // MARK: - Recording

    /// Record a completed `ProcessRunner` launch. Called from the runner's background queue, so it
    /// builds the (`Sendable`) entry here and hands it to the main actor without awaiting — the caller
    /// gets its result back at once and the pane picks the entry up on the next update.
    nonisolated static func record(
        configuration: ProcessRunner.Configuration,
        outcome: ProcessRunner.Outcome,
        startedAt: Date,
        endedAt: Date = Date()
    ) {
        // The workspace this belongs to: the one the launch names, else the one it runs in. Neither
        // means there's nothing to file it under — see the attribution note above.
        guard let workspace = configuration.attributionDirectory ?? configuration.directory else { return }
        // Resolved here, on the cooperative pool, so the main actor never does filesystem work for a
        // command nobody may ever look at.
        let key = key(for: workspace)
        let entry = ActivityEntry(
            startedAt: startedAt,
            duration: endedAt.timeIntervalSince(startedAt),
            command: redacting(commandLine(
                executable: configuration.executableURL, arguments: configuration.arguments)),
            outcome: outcome.activityOutcome,
            output: capturedOutput(of: outcome)
        )
        Task { @MainActor in shared.record(entry, forKey: key) }
    }

    /// How a launch reads in the pane. A `LoginShellCLI` run arrives as the shell plus its wrapper flags
    /// (`-l -i -c "gh pr list …"`); showing that buries the command that was actually run under four
    /// tokens of plumbing, so the exact wrapper shape is unwrapped to its payload. Anything else renders
    /// as the executable's name and its arguments.
    /// An argument containing whitespace is quoted, so `git diff -- 'my file.txt'` can't read as two
    /// paths; `ShellQuoting` is reused for it rather than a second escaping idiom.
    nonisolated static func commandLine(executable: URL, arguments: [String]) -> String {
        if arguments.count == 4, arguments.prefix(3).elementsEqual(["-l", "-i", "-c"]) {
            return arguments[3]
        }
        let words = arguments.map {
            $0.isEmpty || $0.contains(where: \.isWhitespace) ? ShellQuoting.singleQuoted($0) : $0
        }
        return ([executable.lastPathComponent] + words).joined(separator: " ")
    }

    /// Replace the **whole userinfo** of any `scheme://…@host` in `text` with `***`, keeping the scheme
    /// and host so the line still says which remote it was. A URL userinfo field is the one place a
    /// secret has a *syntax*, so it can be stripped without guessing at content.
    ///
    /// All of it goes, not just a password half: `git clone https://<token>@github.com/o/r.git` — the
    /// form GitHub's own docs use — puts the PAT in the *user* position with no colon at all, so a
    /// pattern that required `user:secret@` would miss the commonest case entirely. There's no way to
    /// tell a username from a token by looking, and losing the `git@`/`adi@` half costs nothing.
    /// A scp-style `git@host:o/r.git` has no `://` and carries no secret, so it's left alone.
    ///
    /// The userinfo class stops only at `/` and whitespace, deliberately *not* at `@`: git delimits on
    /// the last `@` before the host, so it accepts a password containing one (`https://adi:p@ss@host`),
    /// and a class that stopped at the first `@` would leave the rest of the secret on screen.
    ///
    /// The leading boundary group is what keeps this **linear**, and it isn't optional. Without it the
    /// scheme prefix restarts at every offset inside a run of scheme-class characters, consuming the run
    /// and failing on `://` each time — cost is the sum of squared run lengths. Any few-KB line with no
    /// `/` and no whitespace (a sha blob, a minified bundle line, a token list) then costs hundreds of
    /// milliseconds, on the thread `ProcessRunner.run` returns through. Anchoring each attempt to a
    /// run's *start* makes those restarts fail immediately: measured on 6 KB of unbroken alphanumerics,
    /// 651 ms → under 1 ms, with byte-identical output. It's a consumed-and-re-emitted group rather than
    /// a lookbehind because Swift Regex has none.
    ///
    /// The scheme group therefore can't require a leading letter, even though a real scheme has one: the
    /// boundary means a match may only begin where a run does, so `1https://user:tok@host` — a URL glued
    /// to a preceding digit, which stderr does produce — would have no legal start position at all and
    /// would leak whole. Matching a digit-initial pseudo-scheme instead costs nothing; it only ever
    /// redacts more.
    ///
    /// One accepted gap, from the boundary being consumed rather than looked behind: back-to-back URLs
    /// with no separator (`https://a@https://b@h`) leave the second unredacted. Git and `gh` always
    /// separate URLs with whitespace or a quote.
    nonisolated static func redacting(_ text: String) -> String {
        // Fast path: the overwhelming majority of captured output (porcelain status, diffs) has no URL
        // in it at all.
        guard text.contains("://") else { return text }
        return text.replacing(#/(^|[^a-zA-Z0-9+.\-])([a-zA-Z0-9+.\-]*://)[^/\s]*@/#) {
            "\($0.1)\($0.2)***@"
        }
    }

    /// What the launch produced, redacted and then truncated to `maxOutputBytes`. A launch failure has
    /// no streams, so it carries its error message instead: that case ("is `gh` installed?", "no such
    /// shell") is precisely what the pane exists to explain, and the row would otherwise read
    /// "launch failed / No output."
    ///
    /// Redaction runs **before** truncation, and the order is load-bearing: cutting first can land the
    /// byte boundary inside `https://adi:ghp_…@github.com`, taking the `@` with it — the pattern then
    /// no longer matches and the surviving prefix leaks the first bytes of the token.
    ///
    /// It runs over a *window*, not the whole stream, and that bound is load-bearing too. `redacting`'s
    /// scheme prefix restarts at every position inside a run of URL-ish characters, so its cost is the
    /// sum of squared run lengths: fine on a few KB, seconds on a megabyte of base64 (an `.ipynb` diff),
    /// and this is called before `ProcessRunner.run` returns — the diff pane would sit on its spinner
    /// for all of it. Only `maxOutputBytes` can ever be displayed, so the rest is scanned for a
    /// credential that could never appear; `redactionSlack` past the cut is what still lets a URL
    /// straddling the boundary be matched whole.
    ///
    /// Truncating by byte can split a multi-byte scalar; `String(decoding:)` substitutes a replacement
    /// character rather than failing, the right trade for a display-only excerpt.
    private nonisolated static func capturedOutput(of outcome: ProcessRunner.Outcome) -> String {
        switch outcome {
        case let .launchFailed(error):
            return redacting(error.localizedDescription)
        case .timedOut:
            return ""
        case let .completed(_, stdout, stderr):
            var data = stdout
            if !stderr.isEmpty {
                if !data.isEmpty, data.last != UInt8(ascii: "\n") { data.append(UInt8(ascii: "\n")) }
                data.append(stderr)
            }
            let window = redacting(
                String(decoding: data.prefix(maxOutputBytes + redactionSlack), as: UTF8.self))
            guard data.count > maxOutputBytes else { return window }
            // Every redaction *shortens* the window, which slides later bytes forward — including
            // material from past the window's end, whose `@` the window cut severed so it was never
            // matched. Cutting at a fixed `maxOutputBytes` would then display it unredacted. Give back
            // exactly what redaction removed, so the displayed text never reaches past what was scanned
            // whole. With no shrinkage this is `maxOutputBytes`, so the ordinary path is unchanged.
            // True when the *window cut* severed the text — i.e. bytes exist that redaction never saw.
            let hasUnscannedBytes = data.count > maxOutputBytes + redactionSlack
            let cut = hasUnscannedBytes
                ? min(maxOutputBytes, max(0, window.utf8.count - redactionSlack))
                : maxOutputBytes
            return String(decoding: window.utf8.prefix(cut), as: UTF8.self)
                + "\n… truncated (\(data.count) bytes)"
        }
    }
}

extension ProcessRunner.Outcome {
    /// The `Sendable` shape the activity log stores. The launch error's *message* isn't kept here — it
    /// goes into the entry's `output`, where the pane already has somewhere to show it.
    var activityOutcome: ActivityEntry.Outcome {
        switch self {
        case let .completed(status, _, _): .exited(status)
        case .launchFailed: .launchFailed
        case .timedOut: .timedOut
        }
    }
}
