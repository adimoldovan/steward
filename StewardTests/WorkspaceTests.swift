import XCTest
@testable import Steward

/// Unit tests for `Workspace`'s pure computed accessors — the nil-collapsing defaults that the rest
/// of the app reads instead of re-spelling `?? true` / `?? []`.
final class WorkspaceTests: XCTestCase {
    /// The issues toggle (#94) defaults to *on* when absent (nil), and otherwise reflects the stored
    /// value. `showsIssues` is what gates the issues pane, so this pins the default a hand-written/older
    /// config (no `issuesEnabled` key) relies on.
    func testIssuesToggleDefaultsToOnWhenAbsent() {
        let untouched = Workspace(id: "a", name: "Alpha", path: "~/a")
        XCTAssertNil(untouched.issuesEnabled)
        XCTAssertTrue(untouched.showsIssues)

        let off = Workspace(id: "b", name: "Bravo", path: "~/b", issuesEnabled: false)
        XCTAssertFalse(off.showsIssues)
    }

    /// The auto-pull toggle (f-103) defaults to *on* when absent (nil), and otherwise reflects the
    /// stored value. `autoPullsOnActivate` is what gates the on-activate pull, so this pins the default
    /// a hand-written/older config (no `autoPullOnActivate` key) relies on.
    func testAutoPullDefaultsToOnWhenAbsent() {
        let untouched = Workspace(id: "a", name: "Alpha", path: "~/a")
        XCTAssertNil(untouched.autoPullOnActivate)
        XCTAssertTrue(untouched.autoPullsOnActivate)

        let off = Workspace(id: "b", name: "Bravo", path: "~/b", autoPullOnActivate: false)
        XCTAssertFalse(off.autoPullsOnActivate)

        let on = Workspace(id: "c", name: "Charlie", path: "~/c", autoPullOnActivate: true)
        XCTAssertTrue(on.autoPullsOnActivate)
    }

    /// The PR filter (#99) defaults to `.mine` when absent, reflects a stored filter when set, and — for
    /// configs written before the filter existed — falls back to the legacy `pullRequestsEnabled` bool
    /// (`false` → none, else → mine). `showsPullRequests` tracks it: on unless the filter is none.
    func testPullRequestsFilterResolutionAndLegacyFallback() {
        let untouched = Workspace(id: "a", name: "Alpha", path: "~/a")
        XCTAssertNil(untouched.pullRequestsFilter)
        XCTAssertNil(untouched.pullRequestsEnabled)
        XCTAssertEqual(untouched.resolvedPullRequestsFilter, .mine)
        XCTAssertTrue(untouched.showsPullRequests)

        // A stored filter wins outright.
        let all = Workspace(id: "b", name: "Bravo", path: "~/b", pullRequestsFilter: .all)
        XCTAssertEqual(all.resolvedPullRequestsFilter, .all)
        XCTAssertTrue(all.showsPullRequests)

        let none = Workspace(id: "c", name: "Charlie", path: "~/c", pullRequestsFilter: .noPullRequests)
        XCTAssertEqual(none.resolvedPullRequestsFilter, .noPullRequests)
        XCTAssertFalse(none.showsPullRequests)

        // Legacy configs (no `pullRequestsFilter` key) map the old on/off bool onto the filter.
        let legacyOff = Workspace(id: "d", name: "Delta", path: "~/d", pullRequestsEnabled: false)
        XCTAssertEqual(legacyOff.resolvedPullRequestsFilter, .noPullRequests)
        XCTAssertFalse(legacyOff.showsPullRequests)

        let legacyOn = Workspace(id: "e", name: "Echo", path: "~/e", pullRequestsEnabled: true)
        XCTAssertEqual(legacyOn.resolvedPullRequestsFilter, .mine)
        XCTAssertTrue(legacyOn.showsPullRequests)

        // When both keys are present the new filter takes precedence over the stale legacy bool.
        let bothSet = Workspace(
            id: "f", name: "Foxtrot", path: "~/f",
            pullRequestsEnabled: true, pullRequestsFilter: .noPullRequests)
        XCTAssertEqual(bothSet.resolvedPullRequestsFilter, .noPullRequests)
        XCTAssertFalse(bothSet.showsPullRequests)
    }

    /// The issue source (#95) defaults to GitHub when absent (nil), and otherwise reflects the stored
    /// value — the default a hand-written/older config (no `issueSource` key) relies on.
    func testIssueSourceDefaultsToGitHubWhenAbsent() {
        let untouched = Workspace(id: "a", name: "Alpha", path: "~/a")
        XCTAssertNil(untouched.issueSource)
        XCTAssertEqual(untouched.resolvedIssueSource, .github)

        let fizzy = Workspace(id: "b", name: "Bravo", path: "~/b", issueSource: .fizzy)
        XCTAssertEqual(fizzy.resolvedIssueSource, .fizzy)
    }

    /// `fizzyBoard` trims surrounding whitespace and collapses a blank/absent value to nil, so the Fizzy
    /// pane's "configure a board" prompt keys off a single accessor rather than re-checking empty/nil.
    func testFizzyBoardTrimsAndCollapsesBlank() {
        XCTAssertNil(Workspace(id: "a", name: "Alpha", path: "~/a").fizzyBoard)
        XCTAssertNil(Workspace(id: "b", name: "Bravo", path: "~/b", fizzyBoardID: "   ").fizzyBoard)
        XCTAssertEqual(
            Workspace(id: "c", name: "Charlie", path: "~/c", fizzyBoardID: "  board-1 ").fizzyBoard,
            "board-1")
    }

    /// `resolvedGhCommand` defaults to `gh` when the override is absent, blank, or whitespace-only (so an
    /// emptied field can't produce a leading-command-less ` issue list`), trims a set value, and otherwise
    /// uses it verbatim — the per-workspace `ghe`-for-enterprise override the GitHub readers run.
    func testResolvedGhCommandDefaultsAndTrims() {
        XCTAssertEqual(Workspace(id: "a", name: "Alpha", path: "~/a").resolvedGhCommand, "gh")
        XCTAssertEqual(
            Workspace(id: "b", name: "Bravo", path: "~/b", ghCommand: "   ").resolvedGhCommand, "gh")
        XCTAssertEqual(
            Workspace(id: "c", name: "Charlie", path: "~/c", ghCommand: "ghe").resolvedGhCommand, "ghe")
        XCTAssertEqual(
            Workspace(id: "d", name: "Delta", path: "~/d", ghCommand: "  ghe ").resolvedGhCommand, "ghe")
    }

    /// The `ghCommand` key decodes from a hand-written config and is nil when absent (the no-migration
    /// path), so an older `workspaces.json` reads back as the default `gh` via `resolvedGhCommand`.
    func testGhCommandRoundTripsThroughCodable() throws {
        let json = Data("""
        { "id": "a", "name": "Alpha", "path": "~/a", "ghCommand": "ghe" }
        """.utf8)
        let decoded = try JSONDecoder().decode(Workspace.self, from: json)
        XCTAssertEqual(decoded.ghCommand, "ghe")
        XCTAssertEqual(decoded.resolvedGhCommand, "ghe")

        let absent = try JSONDecoder().decode(
            Workspace.self, from: Data(#"{ "id": "b", "name": "Bravo", "path": "~/b" }"#.utf8))
        XCTAssertNil(absent.ghCommand)
        XCTAssertEqual(absent.resolvedGhCommand, "gh")
    }

    /// `resolvedBrowserURL` (f-138) defaults to `about:blank` when the field is absent, blank, or
    /// whitespace-only, trims a set value, and otherwise uses it verbatim — the per-workspace address the
    /// in-workspace browser opens at.
    func testResolvedBrowserURLDefaultsAndTrims() {
        XCTAssertEqual(Workspace(id: "a", name: "Alpha", path: "~/a").resolvedBrowserURL, "about:blank")
        XCTAssertEqual(
            Workspace(id: "b", name: "Bravo", path: "~/b", browserURL: "   ").resolvedBrowserURL,
            "about:blank")
        XCTAssertEqual(
            Workspace(id: "c", name: "Charlie", path: "~/c", browserURL: "http://localhost:3000")
                .resolvedBrowserURL,
            "http://localhost:3000")
        XCTAssertEqual(
            Workspace(id: "d", name: "Delta", path: "~/d", browserURL: "  http://localhost:5173 ")
                .resolvedBrowserURL,
            "http://localhost:5173")
    }

    /// The `browserURL` key decodes from a hand-written config and is nil when absent (the no-migration
    /// path), so an older `workspaces.json` reads back as the default `about:blank` via `resolvedBrowserURL`.
    func testBrowserURLRoundTripsThroughCodable() throws {
        let json = Data("""
        { "id": "a", "name": "Alpha", "path": "~/a", "browserURL": "http://localhost:3000" }
        """.utf8)
        let decoded = try JSONDecoder().decode(Workspace.self, from: json)
        XCTAssertEqual(decoded.browserURL, "http://localhost:3000")
        XCTAssertEqual(decoded.resolvedBrowserURL, "http://localhost:3000")

        let absent = try JSONDecoder().decode(
            Workspace.self, from: Data(#"{ "id": "b", "name": "Bravo", "path": "~/b" }"#.utf8))
        XCTAssertNil(absent.browserURL)
        XCTAssertEqual(absent.resolvedBrowserURL, "about:blank")
    }

    /// `WorkStatus`'s raw values are the persisted config tokens (f-199) — the on-disk schema — so a rename
    /// would silently break existing `workspaces.json` files. This pins them, and pins that every case has
    /// a distinct, non-empty display name and glyph the menu/row read.
    func testWorkStatusTokensAndPresentationAreStable() {
        XCTAssertEqual(WorkStatus.waitingForAuthorReply.rawValue, "waiting-for-author-reply")
        XCTAssertEqual(WorkStatus.waitingForCI.rawValue, "waiting-for-ci")
        XCTAssertEqual(WorkStatus.workOnItLater.rawValue, "work-on-it-later")

        let names = WorkStatus.allCases.map(\.displayName)
        let glyphs = WorkStatus.allCases.map(\.systemImage)
        XCTAssertFalse(names.contains(where: \.isEmpty))
        XCTAssertFalse(glyphs.contains(where: \.isEmpty))
        XCTAssertEqual(Set(names).count, WorkStatus.allCases.count, "display names are distinct")
        XCTAssertEqual(Set(glyphs).count, WorkStatus.allCases.count, "glyphs are distinct")
    }
}
