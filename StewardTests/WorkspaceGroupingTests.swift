import XCTest
@testable import Steward

/// Unit tests for `WorkspaceGrouping` (f-249): the sidebar's split of the ordered roots into collapsible
/// group sections and standalone ungrouped rows — a group sits where its first member does and gathers
/// every later member, and ungrouped workspaces keep their own place.
final class WorkspaceGroupingTests: XCTestCase {
    private func root(_ id: String, group: String? = nil) -> Workspace {
        Workspace(id: id, name: id, path: "~/\(id)", group: group)
    }

    /// With nothing grouped, every workspace is its own headerless section, in input order — the
    /// sidebar as it was before groups existed.
    func testUngroupedRootsEachFormTheirOwnSection() {
        let sections = WorkspaceGrouping.sections(roots: [root("a"), root("b")])

        XCTAssertEqual(sections.map(\.name), [nil, nil])
        XCTAssertEqual(sections.map { $0.roots.map(\.id) }, [["a"], ["b"]])
    }

    /// A group takes the position of its first member and pulls in later members, even across an
    /// ungrouped workspace sitting between them — the whole point of grouping a hand-ordered file.
    func testGroupGathersLaterMembersAtItsFirstPosition() {
        let sections = WorkspaceGrouping.sections(
            roots: [root("a", group: "Work"), root("b"), root("c", group: "Work")])

        XCTAssertEqual(sections.map(\.name), ["Work", nil])
        XCTAssertEqual(sections.map { $0.roots.map(\.id) }, [["a", "c"], ["b"]])
    }

    /// Several groups keep their first-appearance order, and an ungrouped workspace before them keeps
    /// its own place ahead of both.
    func testMultipleGroupsKeepFirstAppearanceOrder() {
        let sections = WorkspaceGrouping.sections(
            roots: [root("a"), root("b", group: "Personal"), root("c", group: "Work"),
                    root("d", group: "Personal")])

        XCTAssertEqual(sections.map(\.name), [nil, "Personal", "Work"])
        XCTAssertEqual(sections.map { $0.roots.map(\.id) }, [["a"], ["b", "d"], ["c"]])
    }

    /// A blank or whitespace-only group name is ungrouped (`resolvedGroup` collapses it), so a cleared
    /// field can't produce a section headed by an empty string. Names are matched trimmed, so a stray
    /// space doesn't split one group in two.
    func testBlankNamesAreUngroupedAndNamesMatchTrimmed() {
        let sections = WorkspaceGrouping.sections(
            roots: [root("a", group: "   "), root("b", group: "Work"), root("c", group: " Work ")])

        XCTAssertEqual(sections.map(\.name), [nil, "Work"])
        XCTAssertEqual(sections.map { $0.roots.map(\.id) }, [["a"], ["b", "c"]])
    }

    /// A hand-written name spanning two lines is flattened to one, so it can't split the sidebar's
    /// newline-separated record of which groups are folded shut — nor read as two groups.
    func testMultiLineNameIsFlattenedToOneGroup() {
        let sections = WorkspaceGrouping.sections(
            roots: [root("a", group: "Work\nStuff"), root("b", group: "Work Stuff")])

        XCTAssertEqual(sections.map(\.name), ["Work Stuff"])
        XCTAssertEqual(sections.map { $0.roots.map(\.id) }, [["a", "b"]])
    }

    /// `displayOrder` is the sections flattened — what a sidebar drag reorders and the store persists,
    /// so it must be lossless and match the rendered order.
    func testDisplayOrderIsTheFlattenedSections() {
        let roots = [root("a", group: "Work"), root("b"), root("c", group: "Work")]

        XCTAssertEqual(WorkspaceGrouping.displayOrder(roots: roots).map(\.id), ["a", "c", "b"])
    }

    /// `names` lists the existing groups once each, in display order — what the row's Group submenu
    /// offers.
    func testNamesListsEachGroupOnceInDisplayOrder() {
        let roots = [root("a"), root("b", group: "Work"), root("c", group: "Personal"),
                     root("d", group: "Work")]

        XCTAssertEqual(WorkspaceGrouping.names(roots: roots), ["Work", "Personal"])
    }

    // MARK: - Collapsed state

    /// The stored record decodes to the folded-shut names, and an empty record to nothing folded.
    func testCollapsedNamesDecodesTheStoredRecord() {
        XCTAssertEqual(
            WorkspaceGrouping.collapsedNames(stored: "Personal\nWork", existing: ["Work", "Personal"]),
            ["Work", "Personal"])
        XCTAssertEqual(
            WorkspaceGrouping.collapsedNames(stored: "", existing: ["Work"]), [])
    }

    /// A name no group carries anymore folds nothing. (The sidebar writes this filtering back when the
    /// list changes, so the name is dropped for good rather than lying in wait for a group re-created
    /// under it — see `WorkspaceListView.pruneCollapsedGroups`.)
    func testCollapsedNamesDropsGroupsThatNoLongerExist() {
        XCTAssertEqual(
            WorkspaceGrouping.collapsedNames(stored: "Gone\nWork", existing: ["Work"]), ["Work"])
        XCTAssertEqual(
            WorkspaceGrouping.collapsedNames(stored: "Work", existing: []), [])
    }

    /// Toggling folds a group shut, then open again, and writes the record sorted.
    func testTogglingCollapseFoldsShutThenOpen() {
        let existing = ["Work", "Personal"]
        let folded = WorkspaceGrouping.togglingCollapse(of: "Work", stored: "", existing: existing)
        XCTAssertEqual(folded, "Work")

        let both = WorkspaceGrouping.togglingCollapse(
            of: "Personal", stored: folded, existing: existing)
        XCTAssertEqual(both, "Personal\nWork", "stored sorted, so the defaults value is stable")

        XCTAssertEqual(
            WorkspaceGrouping.togglingCollapse(of: "Work", stored: both, existing: existing),
            "Personal")
    }

    /// Toggling also prunes, so the stored record doesn't accumulate names of groups that are gone.
    func testTogglingCollapsePrunesVanishedGroups() {
        XCTAssertEqual(
            WorkspaceGrouping.togglingCollapse(of: "Work", stored: "Gone", existing: ["Work"]),
            "Work")
    }
}
