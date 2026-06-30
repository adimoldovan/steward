import XCTest
@testable import Steward

/// Unit tests for `GitStatusParser` — the pure parsing of `git status --porcelain=v1 -z` behind the
/// changed-files pane (#28). The `-z` records are NUL-separated with no trailing newline; the tests
/// build that format with explicit `\0` so the expected wire shape is visible.
final class GitStatusParserTests: XCTestCase {
    /// A single staged modification (`M ` — index modified, worktree clean) → one staged entry.
    func testStagedModification() {
        let (staged, unstaged) = GitStatusParser.parse(porcelainZ: "M  file.swift\0")

        XCTAssertEqual(unstaged.count, 0)
        XCTAssertEqual(staged.count, 1)
        XCTAssertEqual(staged.first?.path, "file.swift")
        XCTAssertEqual(staged.first?.kind, .modified)
    }

    /// A single unstaged modification (` M`) → one unstaged entry, none staged.
    func testUnstagedModification() {
        let (staged, unstaged) = GitStatusParser.parse(porcelainZ: " M file.swift\0")

        XCTAssertEqual(staged.count, 0)
        XCTAssertEqual(unstaged.count, 1)
        XCTAssertEqual(unstaged.first?.kind, .modified)
    }

    /// `MM` (modified, then further modified after staging) lands in *both* groups, matching git's
    /// own dual listing — the key behavior the pane must preserve.
    func testModifiedInBothGroups() {
        let (staged, unstaged) = GitStatusParser.parse(porcelainZ: "MM both.swift\0")

        XCTAssertEqual(staged.map(\.path), ["both.swift"])
        XCTAssertEqual(unstaged.map(\.path), ["both.swift"])
        XCTAssertEqual(staged.first?.kind, .modified)
        XCTAssertEqual(unstaged.first?.kind, .modified)
    }

    /// An untracked file (`??`) is reported as an unstaged, `.untracked` entry — never staged.
    func testUntrackedIsUnstaged() {
        let (staged, unstaged) = GitStatusParser.parse(porcelainZ: "?? new.txt\0")

        XCTAssertEqual(staged.count, 0)
        XCTAssertEqual(unstaged.count, 1)
        XCTAssertEqual(unstaged.first?.kind, .untracked)
        XCTAssertEqual(unstaged.first?.path, "new.txt")
    }

    /// A staged add (`A `) and a staged delete (`D `) map to their kinds in the staged group.
    func testStagedAddAndDelete() {
        let (staged, unstaged) = GitStatusParser.parse(porcelainZ: "A  added.txt\0D  gone.txt\0")

        XCTAssertEqual(unstaged.count, 0)
        XCTAssertEqual(staged.count, 2)
        XCTAssertEqual(staged[0].kind, .added)
        XCTAssertEqual(staged[1].kind, .deleted)
    }

    /// A rename (`R `) carries its source as the following NUL-separated token; the entry's path is
    /// the destination and `originalPath` the source.
    func testRenameCapturesOriginalPath() {
        let (staged, unstaged) = GitStatusParser.parse(porcelainZ: "R  new.txt\0old.txt\0")

        XCTAssertEqual(unstaged.count, 0)
        XCTAssertEqual(staged.count, 1)
        XCTAssertEqual(staged.first?.kind, .renamed)
        XCTAssertEqual(staged.first?.path, "new.txt")
        XCTAssertEqual(staged.first?.originalPath, "old.txt")
    }

    /// A rename followed by another record: the parser must consume the source token and *not*
    /// mistake the next record for it.
    func testRenameThenAnotherRecord() {
        let (staged, unstaged) = GitStatusParser.parse(porcelainZ: "R  new.txt\0old.txt\0?? fresh.txt\0")

        XCTAssertEqual(staged.map(\.path), ["new.txt"])
        XCTAssertEqual(unstaged.map(\.path), ["fresh.txt"])
        XCTAssertEqual(unstaged.first?.kind, .untracked)
    }

    /// An unmerged path (`UU`) is a single `.conflicted` entry in the unstaged group, not split.
    func testConflictIsSingleUnstagedEntry() {
        let (staged, unstaged) = GitStatusParser.parse(porcelainZ: "UU conflict.swift\0")

        XCTAssertEqual(staged.count, 0)
        XCTAssertEqual(unstaged.count, 1)
        XCTAssertEqual(unstaged.first?.kind, .conflicted)
    }

    /// The other unmerged forms — both-deleted (`DD`), both-added (`AA`), and a `U` in only one half
    /// (`AU`) — are each a single `.conflicted` unstaged entry, never split across the two groups.
    func testAllConflictFormsAreSingleConflictedEntry() {
        for code in ["DD", "AA", "AU", "UD", "UA", "DU"] {
            let (staged, unstaged) = GitStatusParser.parse(porcelainZ: "\(code) conflict.swift\0")

            XCTAssertEqual(staged.count, 0, "\(code) should not produce a staged entry")
            XCTAssertEqual(unstaged.map(\.kind), [.conflicted], "\(code) should be one conflicted entry")
        }
    }

    /// A staged copy (`C `) maps to `.copied` and captures its source like a rename.
    func testCopyCapturesOriginalPath() {
        let (staged, _) = GitStatusParser.parse(porcelainZ: "C  copy.txt\0source.txt\0")

        XCTAssertEqual(staged.map(\.kind), [.copied])
        XCTAssertEqual(staged.first?.path, "copy.txt")
        XCTAssertEqual(staged.first?.originalPath, "source.txt")
    }

    /// A type change (`T`) maps to `.typeChanged` in whichever half reports it.
    func testTypeChange() {
        let (_, unstaged) = GitStatusParser.parse(porcelainZ: " T link\0")

        XCTAssertEqual(unstaged.map(\.kind), [.typeChanged])
    }

    /// An untracked directory is reported by git as a collapsed trailing-slash entry; the path keeps
    /// the slash so the row can detect it (and treat it as non-openable).
    func testUntrackedDirectoryKeepsTrailingSlash() {
        let (_, unstaged) = GitStatusParser.parse(porcelainZ: "?? newdir/\0")

        XCTAssertEqual(unstaged.map(\.path), ["newdir/"])
        XCTAssertEqual(unstaged.first?.kind, .untracked)
    }

    /// A rename record at the very end with its source token missing (truncated output) doesn't read
    /// past the end — the entry is kept with no `originalPath` rather than crashing.
    func testTruncatedRenameMissingSource() {
        let (staged, _) = GitStatusParser.parse(porcelainZ: "R  new.txt\0")

        XCTAssertEqual(staged.map(\.path), ["new.txt"])
        XCTAssertNil(staged.first?.originalPath)
    }

    /// A record too short to hold `XY␠P` is skipped without affecting the records around it.
    func testMalformedShortRecordSkipped() {
        let (staged, unstaged) = GitStatusParser.parse(porcelainZ: "M\0 M real.txt\0")

        XCTAssertEqual(staged.count, 0)
        XCTAssertEqual(unstaged.map(\.path), ["real.txt"])
    }

    /// Paths with spaces survive — `-z` makes the path the rest of the record, so embedded spaces
    /// aren't a delimiter.
    func testPathWithSpaces() {
        let (_, unstaged) = GitStatusParser.parse(porcelainZ: " M my file.swift\0")

        XCTAssertEqual(unstaged.first?.path, "my file.swift")
    }

    /// Empty output (a clean tree) yields no entries.
    func testCleanTreeIsEmpty() {
        let (staged, unstaged) = GitStatusParser.parse(porcelainZ: "")

        XCTAssertEqual(staged.count, 0)
        XCTAssertEqual(unstaged.count, 0)
    }

    /// A path with valid UTF-8 (including non-ASCII) keeps `pathIsValid == true` and stays openable —
    /// the common case, so the non-UTF-8 guard must not over-trigger on ordinary Unicode names.
    func testValidUTF8PathStaysOpenable() {
        let (_, unstaged) = GitStatusParser.parse(porcelainZ: " M café.txt\0")

        XCTAssertEqual(unstaged.first?.path, "café.txt")
        XCTAssertEqual(unstaged.first?.pathIsValid, true)
        XCTAssertEqual(unstaged.first?.isOpenable, true)
    }

    /// A path containing non-UTF-8 bytes (#36) is still listed — with a lossy display name — but
    /// flagged `pathIsValid == false` and therefore non-openable, since the mangled path can't
    /// resolve to the real on-disk file. Built as raw bytes (`0xFF` is never valid UTF-8) via the
    /// `Data` entry point, matching what git emits in `-z` mode.
    func testNonUTF8PathIsFlaggedAndNotOpenable() {
        var bytes = Data(" M caf".utf8) // ` M ` status prefix + start of the path
        bytes.append(0xFF) // an invalid UTF-8 byte inside the file name
        bytes.append(contentsOf: Data(".txt\0".utf8))

        let (staged, unstaged) = GitStatusParser.parse(porcelainZ: bytes)

        XCTAssertEqual(staged.count, 0)
        XCTAssertEqual(unstaged.count, 1)
        XCTAssertEqual(unstaged.first?.pathIsValid, false)
        XCTAssertEqual(unstaged.first?.isOpenable, false)
        XCTAssertEqual(unstaged.first?.kind, .modified)
    }

    /// A rename whose *source* path has non-UTF-8 bytes still renders the source lossily and, crucially,
    /// doesn't drag down the destination: the entry stays openable because only the destination (the
    /// path that exists on disk) gates `pathIsValid`. The destination here is plain ASCII.
    func testNonUTF8RenameSourceDoesNotAffectDestination() {
        var bytes = Data("R  new.txt\0old".utf8) // rename record, then start of the source token
        bytes.append(0xFF) // invalid UTF-8 byte inside the *source* name
        bytes.append(contentsOf: Data(".txt\0".utf8))

        let (staged, _) = GitStatusParser.parse(porcelainZ: bytes)

        XCTAssertEqual(staged.count, 1)
        XCTAssertEqual(staged.first?.path, "new.txt")
        XCTAssertEqual(staged.first?.kind, .renamed)
        XCTAssertEqual(staged.first?.pathIsValid, true)
        XCTAssertEqual(staged.first?.isOpenable, true)
        XCTAssertEqual(staged.first?.originalPath, "old\u{FFFD}.txt") // lossy source rendering
    }

    /// The real multi-record sample captured from `git status --porcelain=v1 -z` (a staged rename, a
    /// both-groups modification, and an untracked file) parses into the expected groups end to end.
    func testRealisticMixedOutput() {
        let output = "R  new.txt\0old.txt\0MM sub/keep.txt\0?? fresh.txt\0"
        let (staged, unstaged) = GitStatusParser.parse(porcelainZ: output)

        XCTAssertEqual(staged.map(\.path), ["new.txt", "sub/keep.txt"])
        XCTAssertEqual(staged.map(\.kind), [.renamed, .modified])
        XCTAssertEqual(unstaged.map(\.path), ["sub/keep.txt", "fresh.txt"])
        XCTAssertEqual(unstaged.map(\.kind), [.modified, .untracked])
    }
}
