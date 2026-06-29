import XCTest
@testable import Steward

/// Tests the pure presentation mapping behind the sidebar type badge (#7). The `Color`
/// part isn't easily asserted, but the per-case label and SF Symbol must be stable,
/// non-empty, and distinct so every workspace type is visually distinguishable.
final class WorkspaceTypeBadgeTests: XCTestCase {
    func testBadgeLabelsAreExpected() {
        XCTAssertEqual(WorkspaceType.code.badgeLabel, "CODE")
        XCTAssertEqual(WorkspaceType.vault.badgeLabel, "VAULT")
        XCTAssertEqual(WorkspaceType.docs.badgeLabel, "DOCS")
        XCTAssertEqual(WorkspaceType.misc.badgeLabel, "MISC")
    }

    func testEveryTypeHasADistinctNonEmptyLabel() {
        let labels = WorkspaceType.allCases.map(\.badgeLabel)
        XCTAssertFalse(labels.contains(where: { $0.isEmpty }))
        XCTAssertEqual(Set(labels).count, WorkspaceType.allCases.count, "Badge labels must be unique")
    }

    func testEveryTypeHasADistinctNonEmptySymbol() {
        let symbols = WorkspaceType.allCases.map(\.badgeSymbol)
        XCTAssertFalse(symbols.contains(where: { $0.isEmpty }))
        XCTAssertEqual(Set(symbols).count, WorkspaceType.allCases.count, "Badge symbols must be unique")
    }
}
