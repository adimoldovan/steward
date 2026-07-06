import XCTest
@testable import Steward

/// Unit tests for the pure GitHub-issues logic behind the issues pane (#34): `GitHubIssuesParser`'s
/// JSON decode, and `LoginShellCLI`'s pure helpers (`jsonSlice`, `failureMessage`) shared by the readers.
/// The process runner and the SwiftUI view aren't exercised here — like the other readers, only the
/// pure parsing is unit-tested.
final class GitHubIssuesParserTests: XCTestCase {
    /// A typical `gh issue list --json …` array decodes into ordered issues with their fields.
    func testParsesIssueList() {
        let json = """
        [
          {"number": 34, "title": "Add Github issues pane", "state": "OPEN",
           "url": "https://github.com/adimoldovan/steward/issues/34", "labels": []},
          {"number": 12, "title": "Fix crash", "state": "CLOSED",
           "url": "https://github.com/adimoldovan/steward/issues/12", "labels": []}
        ]
        """

        let issues = GitHubIssuesParser.parse(json)

        XCTAssertEqual(issues?.count, 2)
        XCTAssertEqual(issues?.first?.number, 34)
        XCTAssertEqual(issues?.first?.title, "Add Github issues pane")
        XCTAssertEqual(issues?.first?.isOpen, true)
        XCTAssertEqual(issues?.last?.number, 12)
        XCTAssertEqual(issues?.last?.isOpen, false)
    }

    /// An empty array is a valid result (a repo with no issues) — decoded as `[]`, not `nil`, so the
    /// pane can tell "no issues" apart from a failed read.
    func testEmptyArrayDecodesToEmpty() {
        XCTAssertEqual(GitHubIssuesParser.parse("[]"), [])
    }

    /// Labels decode to name + colour; extra keys `gh` emits (id, description) are ignored.
    func testDecodesLabels() {
        let json = """
        [{"number": 1, "title": "t", "state": "OPEN", "url": "https://example.com/1",
          "labels": [
            {"id": "abc", "name": "bug", "description": "a bug", "color": "d73a4a"},
            {"id": "def", "name": "enhancement", "color": "0dd8ac"}
          ]}]
        """

        let labels = GitHubIssuesParser.parse(json)?.first?.labels

        XCTAssertEqual(labels?.map(\.name), ["bug", "enhancement"])
        XCTAssertEqual(labels?.first?.color, "d73a4a")
    }

    /// A label's hex colour parses into 0...1 RGB components for tinting its chip.
    func testLabelRGBParsesHex() {
        let label = Issue.Label(name: "bug", color: "ff8000")
        let rgb = label.rgb

        XCTAssertEqual(rgb?.red ?? -1, 1.0, accuracy: 0.001)
        XCTAssertEqual(rgb?.green ?? -1, 128.0 / 255.0, accuracy: 0.001)
        XCTAssertEqual(rgb?.blue ?? -1, 0.0, accuracy: 0.001)
    }

    /// A missing or malformed colour yields `nil` so the chip falls back to a neutral tint.
    func testLabelRGBIsNilForBadColor() {
        XCTAssertNil(Issue.Label(name: "x", color: "").rgb)
        XCTAssertNil(Issue.Label(name: "x", color: "fff").rgb)
        XCTAssertNil(Issue.Label(name: "x", color: "zzzzzz").rgb)
    }

    /// Malformed / non-JSON output returns `nil` so the caller shows a parse-error state rather than
    /// silently rendering an empty list.
    func testMalformedReturnsNil() {
        XCTAssertNil(GitHubIssuesParser.parse("not json"))
        XCTAssertNil(GitHubIssuesParser.parse(""))
    }

    /// One malformed element (here a bad `url`) is dropped, not fatal: the rest of the list still
    /// decodes so the pane keeps every good issue instead of collapsing to "Unavailable" (#f-90).
    func testOneBadElementIsSkipped() {
        let json = """
        [
          {"number": 1, "title": "good", "state": "OPEN", "url": "https://example.com/1", "labels": []},
          {"number": 2, "title": "bad url", "state": "OPEN", "url": "", "labels": []},
          {"number": 3, "title": "also good", "state": "CLOSED", "url": "https://example.com/3", "labels": []}
        ]
        """

        let issues = GitHubIssuesParser.parse(json)

        XCTAssertEqual(issues?.map(\.number), [1, 3])
    }

    /// A missing required key drops just that element, mirroring `FizzyCardsParser`'s per-card leniency.
    func testElementMissingRequiredKeyIsSkipped() {
        let json = """
        [
          {"title": "no number", "state": "OPEN", "url": "https://example.com/x", "labels": []},
          {"number": 7, "title": "ok", "state": "OPEN", "url": "https://example.com/7", "labels": []}
        ]
        """

        XCTAssertEqual(GitHubIssuesParser.parse(json)?.map(\.number), [7])
    }

    /// `isOpen` is case-insensitive, so a lower-cased state (a future `gh` change) still reads right.
    func testIsOpenIsCaseInsensitive() {
        let json = """
        [{"number": 1, "title": "t", "state": "open", "url": "https://example.com/1", "labels": []}]
        """
        XCTAssertEqual(GitHubIssuesParser.parse(json)?.first?.isOpen, true)
    }

    // MARK: - LoginShellCLI pure helpers

    /// `jsonSlice` trims leading shell-rc noise a login-interactive shell can prepend, keeping the
    /// bracketed array so the parser still decodes it.
    func testJSONSliceStripsLeadingNoise() {
        let noisy = Data("some rc chatter\n[{\"x\":1}]".utf8)
        let sliced = LoginShellCLI.jsonSlice(of: noisy)

        XCTAssertEqual(String(decoding: sliced, as: UTF8.self), "[{\"x\":1}]")
    }

    /// With no bracket pair, `jsonSlice` returns the input untouched so the parser fails and the
    /// caller surfaces the error rather than this silently masking it.
    func testJSONSliceWithoutBracketsReturnsInput() {
        let data = Data("no brackets here".utf8)
        XCTAssertEqual(LoginShellCLI.jsonSlice(of: data), data)
    }

    /// The list command fetches only open issues (#75), so closed issues never reach the pane. Guards
    /// against a regression that flips the filter back to `--state all`.
    func testCommandFetchesOnlyOpenIssues() {
        XCTAssertTrue(GitHubIssuesReader.command(gh: "gh").contains("--state open"))
    }

    /// A per-workspace gh override (e.g. `ghe` for enterprise) leads the list command — it replaces the
    /// `gh` prefix rather than being appended — so the workspace's aliased CLI runs.
    func testCommandUsesTheGivenGhOverride() {
        XCTAssertTrue(GitHubIssuesReader.command(gh: "ghe").hasPrefix("ghe issue list"))
        XCTAssertFalse(GitHubIssuesReader.command(gh: "ghe").contains("gh issue list"))
    }

    /// `failureMessage` surfaces `gh`'s first readable stderr line for the empty state.
    func testFailureMessageUsesFirstStderrLine() {
        let stderr = "\n  none of the git remotes configured for this repository point to a known GitHub host\n"
        XCTAssertEqual(
            LoginShellCLI.failureMessage(stderr: stderr, fallback: "fallback"),
            "none of the git remotes configured for this repository point to a known GitHub host"
        )
    }

    /// A silent failure (empty stderr) falls back to the caller's message rather than an empty string.
    func testFailureMessageFallsBackWhenSilent() {
        XCTAssertEqual(LoginShellCLI.failureMessage(stderr: "   \n  ", fallback: "fallback"), "fallback")
    }
}
