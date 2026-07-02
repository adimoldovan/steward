import XCTest
@testable import Steward

/// Unit tests for `CommandPaletteMatcher` — the pure search/ranking behind the command palette
/// (#87). No view involved: these pin the empty-query "show all commands", the substring matching
/// across both sources, and the name-over-body / earlier-match ranking.
final class CommandPaletteMatcherTests: XCTestCase {
    private let build = WorkspaceCommand(name: "build", command: "make build")
    private let test = WorkspaceCommand(name: "test", command: "swift test")
    private let deploy = WorkspaceCommand(name: "deploy", command: "./scripts/build-and-ship.sh")

    private func file(_ path: String) -> PaletteFileMatch {
        PaletteFileMatch(url: URL(fileURLWithPath: "/repo/\(path)"), relativePath: path)
    }

    // MARK: - Empty query

    /// An empty query shows every command and no files — the palette opens on the command list.
    func testEmptyQueryReturnsAllCommandsAndNoFiles() {
        let results = CommandPaletteMatcher.results(
            query: "",
            commands: [build, test],
            files: [file("Main.swift")]
        )
        XCTAssertEqual(results.commands, [build, test])
        XCTAssertTrue(results.files.isEmpty)
    }

    /// Whitespace-only is treated as empty, not as a query that matches nothing.
    func testWhitespaceQueryIsTreatedAsEmpty() {
        let results = CommandPaletteMatcher.results(
            query: "   ",
            commands: [build],
            files: [file("Main.swift")]
        )
        XCTAssertEqual(results.commands, [build])
        XCTAssertTrue(results.files.isEmpty)
    }

    // MARK: - Command matching

    /// A query matches a command by name, case-insensitively.
    func testMatchesCommandByNameCaseInsensitively() {
        let results = CommandPaletteMatcher.results(
            query: "BUI",
            commands: [build, test],
            files: []
        )
        XCTAssertEqual(results.commands, [build])
    }

    /// A query that isn't in any name still matches a command by its shell body.
    func testMatchesCommandByBody() {
        let results = CommandPaletteMatcher.results(
            query: "swift",
            commands: [build, test],
            files: []
        )
        XCTAssertEqual(results.commands, [test])
    }

    /// A name match outranks a body-only match: "build" (a name) sorts above "deploy" (which only
    /// mentions build in its script).
    func testNameMatchOutranksBodyMatch() {
        let results = CommandPaletteMatcher.results(
            query: "build",
            commands: [deploy, build],
            files: []
        )
        XCTAssertEqual(results.commands, [build, deploy])
    }

    // MARK: - File matching

    /// Files match by name and by any directory segment of the relative path.
    func testMatchesFilesByNameAndPath() {
        let results = CommandPaletteMatcher.results(
            query: "main",
            commands: [],
            files: [file("Sources/Main.swift"), file("Tests/HelperTests.swift"), file("main/notes.txt")]
        )
        XCTAssertEqual(
            results.files.map(\.relativePath),
            ["Sources/Main.swift", "main/notes.txt"]
        )
    }

    /// A filename match outranks a match found only in an ancestor directory: `main.swift` before
    /// `main/other.txt`.
    func testFileNameMatchOutranksDirectoryMatch() {
        let results = CommandPaletteMatcher.results(
            query: "main",
            commands: [],
            files: [file("main/other.txt"), file("Sources/main.swift")]
        )
        XCTAssertEqual(
            results.files.map(\.relativePath),
            ["Sources/main.swift", "main/other.txt"]
        )
    }

    /// An earlier (prefix) match ranks above a later substring match within the same field.
    func testEarlierMatchRanksHigher() {
        let alpha = WorkspaceCommand(name: "test-all", command: "x")   // "test" at offset 0
        let beta = WorkspaceCommand(name: "run-test", command: "y")    // "test" at offset 4
        let results = CommandPaletteMatcher.results(
            query: "test",
            commands: [beta, alpha],
            files: []
        )
        XCTAssertEqual(results.commands, [alpha, beta])
    }

    /// Equal-scored file matches break ties in natural (case- and number-aware) order, so `file2`
    /// sorts before `file10` rather than lexicographically after it.
    func testEqualScoreFilesUseNaturalOrder() {
        let results = CommandPaletteMatcher.results(
            query: "file",
            commands: [],
            files: [file("dir/file10.txt"), file("dir/file2.txt"), file("dir/file1.txt")]
        )
        XCTAssertEqual(
            results.files.map(\.relativePath),
            ["dir/file1.txt", "dir/file2.txt", "dir/file10.txt"]
        )
    }

    /// A query containing a path separator matches against the relative path (not just the filename),
    /// so `sources/main` finds `Sources/Main.swift`.
    func testQueryWithPathSeparatorMatchesRelativePath() {
        let results = CommandPaletteMatcher.results(
            query: "sources/main",
            commands: [],
            files: [file("Sources/Main.swift"), file("Tests/Main.swift")]
        )
        XCTAssertEqual(results.files.map(\.relativePath), ["Sources/Main.swift"])
    }

    /// The file result count is capped by `fileLimit`.
    func testFileLimitCapsResults() {
        let many = (0..<10).map { file("dir/file\($0).txt") }
        let results = CommandPaletteMatcher.results(
            query: "file",
            commands: [],
            files: many,
            fileLimit: 3
        )
        XCTAssertEqual(results.files.count, 3)
    }

    /// A query matching nothing yields empty results (and reports empty).
    func testNoMatchesIsEmpty() {
        let results = CommandPaletteMatcher.results(
            query: "zzz",
            commands: [build],
            files: [file("Main.swift")]
        )
        XCTAssertTrue(results.isEmpty)
    }
}
