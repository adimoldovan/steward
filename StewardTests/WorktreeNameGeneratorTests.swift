import XCTest
@testable import Steward

/// Unit tests for `WorktreeNameGenerator` — the one-click "+" picks a worktree name automatically
/// (#55), so the load-bearing behavior is "never return a name that's already in use." Randomness is
/// exercised by narrowing the pool so exactly one choice is free (deterministic) rather than by
/// controlling the RNG.
final class WorktreeNameGeneratorTests: XCTestCase {
    /// The shipped pool is all lowercase-ASCII single words — valid as both a git branch name and a
    /// folder name, which the create flow relies on (the name is used verbatim for both).
    func testShippedNamesAreBranchAndFolderSafe() {
        let safe = CharacterSet(charactersIn: "abcdefghijklmnopqrstuvwxyz")
        for name in WorktreeNameGenerator.names {
            XCTAssertFalse(name.isEmpty)
            XCTAssertTrue(
                name.unicodeScalars.allSatisfy { safe.contains($0) },
                "\(name) is not lowercase-ASCII-only"
            )
        }
    }

    /// The pool has no duplicates — otherwise "distinct enough to tell apart" wouldn't hold and the
    /// exclusion math would be off.
    func testShippedNamesAreUnique() {
        XCTAssertEqual(WorktreeNameGenerator.names.count, Set(WorktreeNameGenerator.names).count)
    }

    /// With every pooled name excluded but one, that one is returned — proving excluded names are
    /// never handed back.
    func testReturnsTheOnlyFreeName() {
        let pool = ["alpha", "bravo", "charlie"]
        let name = WorktreeNameGenerator.generate(excluding: ["alpha", "charlie"], pool: pool)
        XCTAssertEqual(name, "bravo")
    }

    /// A generated name is never one of the excluded names, across many draws from the full pool.
    func testNeverReturnsAnExcludedName() {
        let excluded: Set<String> = ["aurora", "cobalt", "zephyr", "nebula"]
        for _ in 0..<200 {
            let name = WorktreeNameGenerator.generate(excluding: excluded)
            XCTAssertFalse(excluded.contains(name))
        }
    }

    /// When the whole pool is taken, it falls back to a `<base>-<n>` name that isn't excluded — so
    /// the generator always yields a usable name rather than colliding.
    func testFallsBackWhenPoolExhausted() {
        let pool = ["solo"]
        let name = WorktreeNameGenerator.generate(excluding: ["solo"], pool: pool)
        XCTAssertEqual(name, "solo-2")
    }

    /// The suffix fallback skips already-used numbers, landing on the first free one.
    func testFallbackSkipsUsedSuffixes() {
        let pool = ["solo"]
        let name = WorktreeNameGenerator.generate(excluding: ["solo", "solo-2", "solo-3"], pool: pool)
        XCTAssertEqual(name, "solo-4")
    }
}
