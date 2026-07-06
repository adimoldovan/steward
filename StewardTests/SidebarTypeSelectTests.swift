import SwiftUI
import XCTest

@testable import Steward

final class SidebarTypeSelectTests: XCTestCase {
    func testSwallowsBareLetters() {
        XCTAssertTrue(SidebarTypeSelect.shouldSwallow(characters: "a", modifiers: []))
        XCTAssertTrue(SidebarTypeSelect.shouldSwallow(characters: "Z", modifiers: [.shift]))
    }

    func testSwallowsBareNumbers() {
        XCTAssertTrue(SidebarTypeSelect.shouldSwallow(characters: "5", modifiers: []))
    }

    func testSwallowsBarePunctuationAndSymbols() {
        // Type-select matches any leading character, so a workspace named `.dotfiles` / `_scratch`
        // would still be jumped to by these — swallow them too (card-#100 "disable that").
        XCTAssertTrue(SidebarTypeSelect.shouldSwallow(characters: ".", modifiers: []))
        XCTAssertTrue(SidebarTypeSelect.shouldSwallow(characters: "_", modifiers: []))
        XCTAssertTrue(SidebarTypeSelect.shouldSwallow(characters: "-", modifiers: []))
    }

    func testLetsCommandShortcutsThrough() {
        // ⌘K, ⌘1, etc. are real commands — never swallowed.
        XCTAssertFalse(SidebarTypeSelect.shouldSwallow(characters: "k", modifiers: [.command]))
        XCTAssertFalse(SidebarTypeSelect.shouldSwallow(characters: "1", modifiers: [.command]))
    }

    func testLetsControlShortcutsThrough() {
        XCTAssertFalse(SidebarTypeSelect.shouldSwallow(characters: "a", modifiers: [.control]))
    }

    func testSwallowsOptionProducedCharacters() {
        // ⌥ is not exempted: `⌥a` yields a printable "å" that type-select would match, so it's
        // swallowed like any other printable key. Pinned so the behavior is intentional, not accidental.
        XCTAssertTrue(SidebarTypeSelect.shouldSwallow(characters: "å", modifiers: [.option]))
    }

    func testLetsNavigationAndEditingKeysThrough() {
        // These arrive with real (non-empty) characters — return `\r`, delete `\u{7f}`, escape
        // `\u{1b}`, arrows as private-use function-key scalars — and must pass through so list
        // navigation/editing keeps working.
        XCTAssertFalse(SidebarTypeSelect.shouldSwallow(characters: "\r", modifiers: []))       // Return
        XCTAssertFalse(SidebarTypeSelect.shouldSwallow(characters: "\t", modifiers: []))       // Tab
        XCTAssertFalse(SidebarTypeSelect.shouldSwallow(characters: "\u{1b}", modifiers: []))   // Escape
        XCTAssertFalse(SidebarTypeSelect.shouldSwallow(characters: "\u{7f}", modifiers: []))   // Delete
        XCTAssertFalse(SidebarTypeSelect.shouldSwallow(characters: "\u{F700}", modifiers: [])) // Up arrow
        XCTAssertFalse(SidebarTypeSelect.shouldSwallow(characters: " ", modifiers: []))        // Space
    }

    func testIgnoresEmptyCharacters() {
        // Keys with no printable characters arrive as "" — never swallowed.
        XCTAssertFalse(SidebarTypeSelect.shouldSwallow(characters: "", modifiers: []))
    }
}
