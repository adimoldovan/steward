import Foundation

/// Picks a memorable name for a new git worktree (#55). The "+" button creates a worktree with a
/// single click — no name prompt — so the branch/folder name is chosen automatically from a curated
/// pool of short, evocative words.
///
/// Every name here is a valid **git branch name** and a valid **folder name**: lowercase ASCII
/// letters only, no spaces or punctuation, so it can be used verbatim as both `-b <branch>` and the
/// worktree's leaf directory. Keep new entries to that shape.
enum WorktreeNameGenerator {
    /// The pool to draw from — celestial/nature words, distinct enough to tell two worktrees apart
    /// at a glance in the sidebar.
    static let names: [String] = [
        "aurora", "basalt", "cascade", "cedar", "cinder", "cobalt", "comet", "coral",
        "delta", "drift", "dune", "ember", "fjord", "flint", "glacier", "grove",
        "harbor", "indigo", "ivory", "lagoon", "lichen", "marsh", "meadow", "mesa",
        "nebula", "onyx", "opal", "pebble", "quartz", "quasar", "reef", "ridge",
        "saffron", "slate", "solar", "summit", "thicket", "tundra", "vale", "verdant",
        "willow", "zephyr",
    ]

    /// A name not present in `used`, drawn at random from `pool`. When every pooled name is taken,
    /// falls back to a `<base>-<n>` form (n ≥ 2) that isn't in `used`, so the generator always
    /// returns *some* free name rather than colliding.
    ///
    /// `pool` is injectable so tests can drive a small, known set; production uses `names`.
    static func generate(excluding used: Set<String>, pool: [String] = names) -> String {
        let available = pool.filter { !used.contains($0) }
        if let pick = available.randomElement() { return pick }

        // Pool exhausted — every base name is in use. Suffix a random base with the first free
        // number so we still hand back a usable, unused name.
        let base = pool.randomElement() ?? "worktree"
        var suffix = 2
        while used.contains("\(base)-\(suffix)") { suffix += 1 }
        return "\(base)-\(suffix)"
    }
}
