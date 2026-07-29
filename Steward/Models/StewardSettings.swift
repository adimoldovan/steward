import Foundation

/// App-wide tunables for the background git/GitHub work — the sidebar's polling and the workspace panes'
/// remote lists — stored as `~/.config/steward/settings.json`, a file separate from `workspaces.json` so
/// the workspace list and these knobs are hand-edited independently. Every field is optional in the file
/// and falls back to a sane default, so an absent file (the common case), a partial one, or a hand-edited
/// one still yields a complete config. Read once at launch (`current`); edits take effect on the next
/// launch.
///
/// These bound how often Steward shells out to `gh`. The two freshness windows are the ones that stop the
/// same fact being re-queried on every trigger: `worktreeScanFreshnessSeconds` keeps a worktree add — or
/// an app-foreground return — from re-querying `gh` for *every* worktree, and `remoteListFreshnessSeconds`
/// keeps re-entering a workspace from re-listing its issues and pull requests.
struct StewardSettings: Equatable {
    /// Seconds a worktree's PR/CI discovery result stays "fresh": within this window a refresh skips the
    /// `gh` query for that worktree and keeps its last result. Zero disables the guard (always re-scan).
    var worktreeScanFreshnessSeconds: TimeInterval
    /// Seconds a workspace's issues / pull-requests *pane* list stays "fresh": re-entering a workspace
    /// within this window renders the cached list instead of re-running `gh`/`fizzy` (`RemoteListCache`).
    /// The panes' refresh button and the foreground refresh always re-read. Zero disables the cache.
    /// Separate from `worktreeScanFreshnessSeconds` because these are repo-wide lists a person reads and
    /// refreshes by hand, not the sidebar's per-worktree badges — so they tolerate a much longer window.
    var remoteListFreshnessSeconds: TimeInterval
    /// Minimum seconds between auto-pulls of the same worktree (f-103).
    var autoPullMinIntervalSeconds: TimeInterval
    /// The CI poll timer's base tick in seconds — a PR with a running check is re-polled this often.
    var ciPollBaseTickSeconds: Double
    /// A settled-but-open PR is re-polled once every this-many base ticks (a full sweep). At the defaults,
    /// 10 × 30s = 5 min.
    var ciSettledSweepEveryTicks: Int

    /// How many `gh`/`fizzy` login-shell spawns may run at once across all the sidebar detectors. Bounds
    /// the first-scan burst (one login-interactive shell per worktree, ~0.2s CPU each) so it doesn't
    /// saturate the cores the terminal renders on. Kept small deliberately.
    var maxConcurrentShellQueries: Int

    /// The values used when no file is present, matching the constants these knobs replaced.
    static let `default` = StewardSettings(
        worktreeScanFreshnessSeconds: 60,
        remoteListFreshnessSeconds: 300,
        autoPullMinIntervalSeconds: 60,
        ciPollBaseTickSeconds: 30,
        ciSettledSweepEveryTicks: 10,
        maxConcurrentShellQueries: 4)

    /// Default file location: `~/.config/steward/settings.json`, alongside `workspaces.json`.
    static var defaultURL: URL {
        FileManager.default.homeDirectoryForCurrentUser
            .appendingPathComponent(".config/steward/settings.json")
    }

    /// The settings read once for this process. A missing/unparseable file yields `.default`.
    static let current = load()

    /// The file written on first launch by `createFileIfAbsent`: every key at its default, commented, so
    /// there's something to edit and discover the knobs from. json5, matching `workspaces.json`. A fixed
    /// constant whose values ARE `.default` — keep the two in sync if a default changes (the round-trip is
    /// asserted in `WorktreeScanFreshnessTests`).
    static let defaultFileContents = """
    {
      // Steward tunables for its background git/GitHub work (read once at launch).
      // Every key is optional; a missing or invalid value falls back to the default shown here.
      // These values ARE the defaults — edit a number to override it.

      // Seconds a worktree's PR/CI scan stays "fresh": within this window, adding a worktree or
      // refocusing the app won't re-run `gh` for a worktree already scanned. 0 = always re-scan.
      "worktreeScanFreshnessSeconds": 60,

      // Seconds the issues / pull-requests panes' lists stay "fresh": within this window, re-entering a
      // workspace shows the list already read instead of re-running `gh`/`fizzy`. The panes' refresh
      // button and returning to the app still re-read. 0 = fetch on every visit.
      "remoteListFreshnessSeconds": 300,

      // Minimum seconds between auto-pulls of the same worktree.
      "autoPullMinIntervalSeconds": 60,

      // CI poll timer base tick (seconds): a PR with a running check is re-polled this often.
      // Floored at 1s.
      "ciPollBaseTickSeconds": 30,

      // A settled-but-open PR is re-polled once every this-many base ticks (10 x 30s = 5 min).
      "ciSettledSweepEveryTicks": 10,

      // How many `gh`/`fizzy` login-shell spawns may run at once across the sidebar detectors. Bounds
      // the first-scan burst so it doesn't saturate the cores the terminal renders on.
      "maxConcurrentShellQueries": 4
    }

    """

    /// Write `defaultFileContents` to `url` when nothing exists there yet, creating the directory if
    /// needed — so a fresh install gets a documented, editable settings file instead of an invisible
    /// defaults-only config. A no-op when the file already exists (it never overwrites a user's edits) or
    /// when the write fails: settings are optional, so the app runs on `.default` regardless.
    static func createFileIfAbsent(at url: URL = defaultURL) {
        guard !FileManager.default.fileExists(atPath: url.path) else { return }
        do {
            try FileManager.default.createDirectory(
                at: url.deletingLastPathComponent(), withIntermediateDirectories: true)
            try defaultFileContents.write(to: url, atomically: true, encoding: .utf8)
        } catch {
            // Best-effort: an unwritable config dir just means the app keeps running on defaults.
        }
    }

    /// Read and normalize the settings at `url`. Any failure — absent file, unparseable JSON, wrong
    /// shape — falls back to `.default` wholesale; a *present but partial* file fills its missing fields
    /// from `.default` (see `init(from:)`). Parsed with `.json5Allowed` so `//` comments and trailing
    /// commas are tolerated, matching `workspaces.json`.
    static func load(from url: URL = defaultURL) -> StewardSettings {
        guard let data = try? Data(contentsOf: url),
              let object = try? JSONSerialization.jsonObject(with: data, options: [.json5Allowed]),
              let strict = try? JSONSerialization.data(withJSONObject: object),
              let decoded = try? JSONDecoder().decode(StewardSettings.self, from: strict) else {
            return .default
        }
        return decoded
    }
}

extension StewardSettings: Codable {
    /// Decode leniently: a missing field takes its `.default`, and a nonsensical value (negative interval,
    /// non-positive tick/sweep — a hand-edit typo) also falls back rather than poisoning the poller, e.g. a
    /// zero base tick that would busy-loop the timer. A zero *freshness* is kept: it's a valid "always
    /// re-scan" choice.
    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        let d = StewardSettings.default
        worktreeScanFreshnessSeconds = Self.atLeast(
            0, try c.decodeIfPresent(TimeInterval.self, forKey: .worktreeScanFreshnessSeconds),
            default: d.worktreeScanFreshnessSeconds)
        remoteListFreshnessSeconds = Self.atLeast(
            0, try c.decodeIfPresent(TimeInterval.self, forKey: .remoteListFreshnessSeconds),
            default: d.remoteListFreshnessSeconds)
        autoPullMinIntervalSeconds = Self.atLeast(
            0, try c.decodeIfPresent(TimeInterval.self, forKey: .autoPullMinIntervalSeconds),
            default: d.autoPullMinIntervalSeconds)
        // Floor at 1s: a sub-second tick would busy-loop the poll timer with `gh` calls, and no real
        // cadence needs finer than that. A hand-edited `0.1` folds back to the default like `0` does.
        ciPollBaseTickSeconds = Self.atLeast(
            1, try c.decodeIfPresent(Double.self, forKey: .ciPollBaseTickSeconds),
            default: d.ciPollBaseTickSeconds)
        ciSettledSweepEveryTicks = Self.atLeastInt(
            1, try c.decodeIfPresent(Int.self, forKey: .ciSettledSweepEveryTicks),
            default: d.ciSettledSweepEveryTicks)
        // Floor at 1, ceil at 32: below 1 is nonsense, and a value in the dozens already reinstates the
        // unbounded burst this cap exists to prevent — so a fat-fingered `1000` can't defeat it.
        maxConcurrentShellQueries = min(32, Self.atLeastInt(
            1, try c.decodeIfPresent(Int.self, forKey: .maxConcurrentShellQueries),
            default: d.maxConcurrentShellQueries))
    }

    /// `value` when present and `>= minimum`, else `fallback`. Folds the missing-key and invalid-value
    /// cases together so both take the safe default.
    private static func atLeast(_ minimum: Double, _ value: Double?, default fallback: Double) -> Double {
        guard let value, value >= minimum else { return fallback }
        return value
    }

    private static func atLeastInt(_ minimum: Int, _ value: Int?, default fallback: Int) -> Int {
        guard let value, value >= minimum else { return fallback }
        return value
    }
}
