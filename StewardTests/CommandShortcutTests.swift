import SwiftUI
import XCTest
@testable import Steward

/// Unit tests for `CommandShortcut` — the pure parser behind assignable command shortcuts (#90). No
/// view involved: these pin the token parsing, the ⌘-required and ⌘K-reserved guards, invalid-string
/// rejection (must be ignored, never crash), and the menu-style display formatting.
final class CommandShortcutTests: XCTestCase {

    // MARK: - Valid parsing

    func testParsesCommandPlusLetter() {
        let shortcut = CommandShortcut(parsing: "cmd+b")
        XCTAssertEqual(shortcut?.character, "b")
        XCTAssertEqual(shortcut?.modifiers, .command)
    }

    func testParsesCommandShiftLetter() {
        let shortcut = CommandShortcut(parsing: "cmd+shift+b")
        XCTAssertEqual(shortcut?.character, "b")
        XCTAssertEqual(shortcut?.modifiers, [.command, .shift])
    }

    func testParsesAllModifiers() {
        let shortcut = CommandShortcut(parsing: "ctrl+opt+shift+cmd+b")
        XCTAssertEqual(shortcut?.character, "b")
        XCTAssertEqual(shortcut?.modifiers, [.control, .option, .shift, .command])
    }

    /// Long modifier names and the `alt`/`option` aliases are all accepted.
    func testAcceptsModifierAliases() {
        XCTAssertEqual(CommandShortcut(parsing: "command+b")?.modifiers, .command)
        XCTAssertEqual(CommandShortcut(parsing: "cmd+option+b")?.modifiers, [.command, .option])
        XCTAssertEqual(CommandShortcut(parsing: "cmd+alt+b")?.modifiers, [.command, .option])
        XCTAssertEqual(CommandShortcut(parsing: "cmd+control+b")?.modifiers, [.command, .control])
    }

    /// The mac modifier symbols work as tokens too (e.g. from a paste), joined by `+`.
    func testAcceptsSymbolTokens() {
        let shortcut = CommandShortcut(parsing: "⌘+⇧+b")
        XCTAssertEqual(shortcut?.character, "b")
        XCTAssertEqual(shortcut?.modifiers, [.command, .shift])
    }

    /// Parsing is case-insensitive and the key is normalized to lowercase (⇧ carries the case).
    func testIsCaseInsensitiveAndLowercasesKey() {
        XCTAssertEqual(CommandShortcut(parsing: "CMD+SHIFT+B")?.character, "b")
        XCTAssertEqual(CommandShortcut(parsing: "Cmd+B")?.character, "b")
    }

    /// Whitespace around tokens is ignored.
    func testIgnoresSurroundingWhitespace() {
        let shortcut = CommandShortcut(parsing: "  cmd + shift + b  ")
        XCTAssertEqual(shortcut?.character, "b")
        XCTAssertEqual(shortcut?.modifiers, [.command, .shift])
    }

    /// Digits and punctuation are valid single-character keys. `4` rather than `1`: ⌘1–⌘3 are the
    /// app's pane-focus shortcuts and so reserved at bare ⌘ (f-159).
    func testAcceptsDigitAndPunctuationKeys() {
        XCTAssertEqual(CommandShortcut(parsing: "cmd+4")?.character, "4")
        XCTAssertEqual(CommandShortcut(parsing: "cmd+/")?.character, "/")
    }

    /// A reserved digit is only reserved at *bare* ⌘ — adding a modifier makes it usable, the same
    /// escape hatch the reserved letters have.
    func testAcceptsReservedDigitWithExtraModifier() {
        let shortcut = CommandShortcut(parsing: "cmd+shift+1")
        XCTAssertEqual(shortcut?.character, "1")
        XCTAssertEqual(shortcut?.modifiers, [.command, .shift])
    }

    // MARK: - Guards: ⌘ required, ⌘K reserved

    /// A shortcut with no Command modifier is rejected (bare key, shift-only, ctrl-only, opt-only).
    func testRejectsShortcutsWithoutCommand() {
        XCTAssertNil(CommandShortcut(parsing: "b"))
        XCTAssertNil(CommandShortcut(parsing: "shift+b"))
        XCTAssertNil(CommandShortcut(parsing: "ctrl+b"))
        XCTAssertNil(CommandShortcut(parsing: "opt+b"))
    }

    /// ⌘K is reserved for the command palette and must not be assignable.
    func testRejectsReservedCommandK() {
        XCTAssertNil(CommandShortcut(parsing: "cmd+k"))
        XCTAssertNil(CommandShortcut(parsing: "CMD+K"))
    }

    /// The other bare-⌘ system/app shortcuts (copy/paste/save/close/quit/… and Preferences `,`) are
    /// reserved too, so a command can't silently shadow them.
    func testRejectsBareCommandSystemShortcuts() {
        for key in ["a", "c", "f", "h", "m", "n", "o", "p", "q", "s", "t", "v", "w", "x", "z", ","] {
            XCTAssertNil(CommandShortcut(parsing: "cmd+\(key)"), "cmd+\(key) should be reserved")
        }
    }

    /// ⌘L focuses the browser's address bar (f-162), so it's reserved at bare ⌘ like ⌘K and ⌘S — a
    /// command bound to it would fire only while the Browser tab is *not* showing.
    func testRejectsReservedCommandL() {
        XCTAssertEqual(CommandShortcut.parse("cmd+l"), .failure(.reservedKey))
        XCTAssertNil(CommandShortcut(parsing: "CMD+L"))
        XCTAssertEqual(CommandShortcut(parsing: "cmd+shift+l")?.character, "l", "an extra modifier escapes it")
    }

    /// A bare-⌘ letter that isn't reserved is accepted.
    func testAllowsUnreservedBareCommandLetter() {
        XCTAssertEqual(CommandShortcut(parsing: "cmd+b")?.character, "b")
        XCTAssertEqual(CommandShortcut(parsing: "cmd+g")?.character, "g")
    }

    /// Only the *bare* ⌘ form is reserved — adding any other modifier (⌘⇧K, ⌥⌘C, …) escapes the
    /// reservation, exactly like the app's own ⌘K/⌘S live at bare ⌘.
    func testAllowsReservedKeysWithExtraModifiers() {
        XCTAssertEqual(CommandShortcut(parsing: "cmd+shift+k")?.modifiers, [.command, .shift])
        XCTAssertEqual(CommandShortcut(parsing: "cmd+opt+c")?.modifiers, [.command, .option])
        XCTAssertEqual(CommandShortcut(parsing: "ctrl+cmd+w")?.character, "w")
    }

    // MARK: - Invalid strings are ignored, not crashes

    func testRejectsEmptyAndWhitespace() {
        XCTAssertNil(CommandShortcut(parsing: ""))
        XCTAssertNil(CommandShortcut(parsing: "   "))
    }

    /// A modifier with no key, or two keys, is malformed.
    func testRejectsMissingOrMultipleKeys() {
        XCTAssertNil(CommandShortcut(parsing: "cmd"))
        XCTAssertNil(CommandShortcut(parsing: "cmd+shift"))
        XCTAssertNil(CommandShortcut(parsing: "cmd+a+b"))
    }

    /// A repeated modifier is malformed rather than silently collapsed.
    func testRejectsRepeatedModifier() {
        XCTAssertNil(CommandShortcut(parsing: "cmd+cmd+b"))
    }

    /// An unknown multi-character token (a misspelled modifier or unsupported special key) is invalid.
    func testRejectsUnknownToken() {
        XCTAssertNil(CommandShortcut(parsing: "cmd+foo+b"))
        XCTAssertNil(CommandShortcut(parsing: "meta+b"))
        XCTAssertNil(CommandShortcut(parsing: "cmd+esc"))
    }

    /// Empty tokens from stray, leading, trailing, or doubled `+` are rejected.
    func testRejectsEmptyTokensFromStrayPlus() {
        XCTAssertNil(CommandShortcut(parsing: "cmd+b+"))
        XCTAssertNil(CommandShortcut(parsing: "+cmd+b"))
        XCTAssertNil(CommandShortcut(parsing: "cmd++b"))
    }

    // MARK: - Display

    func testDisplayUsesMacModifierOrder() {
        XCTAssertEqual(CommandShortcut(parsing: "cmd+b")?.display, "⌘B")
        XCTAssertEqual(CommandShortcut(parsing: "cmd+shift+b")?.display, "⇧⌘B")
        XCTAssertEqual(CommandShortcut(parsing: "ctrl+opt+shift+cmd+b")?.display, "⌃⌥⇧⌘B")
    }

    /// The display key is uppercased regardless of the input case.
    func testDisplayUppercasesKey() {
        XCTAssertEqual(CommandShortcut(parsing: "cmd+B")?.display, "⌘B")
    }

    // MARK: - Key equivalent

    /// The SwiftUI `keyEquivalent` carries the lowercased key character — ⇧ is kept in `modifiers`, so
    /// an uppercase input doesn't leak into the key equivalent as an implicit shift.
    func testKeyEquivalentUsesLowercasedCharacter() {
        XCTAssertEqual(CommandShortcut(parsing: "cmd+B")?.keyEquivalent.character, "b")
        XCTAssertEqual(CommandShortcut(parsing: "cmd+shift+g")?.keyEquivalent.character, "g")
    }

    // MARK: - Parse failure reasons

    /// A well-formed combo missing ⌘ reports `.missingCommand`, not a generic `.malformed` — the UI
    /// hint depends on telling these apart (#94).
    func testParseReportsMissingCommand() {
        XCTAssertEqual(CommandShortcut.parse("b"), .failure(.missingCommand))
        XCTAssertEqual(CommandShortcut.parse("shift+b"), .failure(.missingCommand))
        XCTAssertEqual(CommandShortcut.parse("ctrl+opt+b"), .failure(.missingCommand))
    }

    /// Every bare-⌘ reserved key reports `.reservedKey`, so the hint can say "reserved" rather than
    /// naming only ⌘K (#94).
    func testParseReportsReservedKey() {
        for key in ["a", "c", "f", "h", "k", "l", "m", "n", "o", "p", "q", "s", "t", "v", "w", "x", "z",
                    ",", "1", "2", "3"] {
            XCTAssertEqual(CommandShortcut.parse("cmd+\(key)"), .failure(.reservedKey),
                           "cmd+\(key) should report .reservedKey")
        }
    }

    /// The workspace-stepping menu shortcuts (f-160) are reserved as whole combos, not just by key: a
    /// menu key equivalent beats a window's, so a command bound to one would parse and then never fire.
    func testParseReportsReservedMenuCombos() {
        for direction in WorkspaceSidebarNavigation.Direction.allCases {
            XCTAssertEqual(CommandShortcut.parse("ctrl+cmd+\(direction.key)"), .failure(.reservedKey),
                           "ctrl+cmd+\(direction.key) should report .reservedKey")
        }
    }

    /// The reservation is on the exact combo: the same keys at bare ⌘, or with a different modifier,
    /// stay available — nothing in the app binds those.
    func testMenuComboKeysAreFreeWithOtherModifiers() {
        for direction in WorkspaceSidebarNavigation.Direction.allCases {
            XCTAssertNotNil(CommandShortcut(parsing: "cmd+\(direction.key)"))
            XCTAssertNotNil(CommandShortcut(parsing: "cmd+shift+\(direction.key)"))
        }
    }

    /// Structural problems — no key, two keys, unknown or repeated tokens, stray `+` — report
    /// `.malformed`.
    func testParseReportsMalformed() {
        for raw in ["", "   ", "cmd", "cmd+shift", "cmd+a+b", "cmd+cmd+b", "cmd+foo+b", "cmd+b+"] {
            XCTAssertEqual(CommandShortcut.parse(raw), .failure(.malformed),
                           "\"\(raw)\" should report .malformed")
        }
    }

    /// A bare-⌘ reserved key with an extra modifier parses successfully — that reservation is on the
    /// key at bare ⌘ only.
    func testParseSucceedsForValidCombo() {
        XCTAssertEqual(CommandShortcut.parse("cmd+shift+s"), .success(CommandShortcut(parsing: "cmd+shift+s")!))
    }

    // MARK: - WorkspaceCommand bridge

    func testParsedShortcutOnWorkspaceCommand() {
        let withShortcut = WorkspaceCommand(name: "build", command: "make", shortcut: "cmd+b")
        XCTAssertEqual(withShortcut.parsedShortcut?.character, "b")

        let noShortcut = WorkspaceCommand(name: "build", command: "make")
        XCTAssertNil(noShortcut.parsedShortcut)

        let invalid = WorkspaceCommand(name: "build", command: "make", shortcut: "nonsense")
        XCTAssertNil(invalid.parsedShortcut)
    }

    // MARK: - shortcutDisplays(excluding:) — the command editor's duplicate-shortcut guard (f-105)

    /// A nil exclusion (the add case) keeps every command's shortcut display, and commands without a
    /// parseable shortcut contribute nothing.
    func testShortcutDisplaysExcludingNilKeepsAll() {
        let commands = [
            WorkspaceCommand(name: "build", command: "make", shortcut: "cmd+b"),
            WorkspaceCommand(name: "test", command: "make test", shortcut: "cmd+shift+t"),
            WorkspaceCommand(name: "run", command: "make run"),           // no shortcut
            WorkspaceCommand(name: "lint", command: "swiftlint", shortcut: "nonsense") // invalid
        ]
        XCTAssertEqual(commands.shortcutDisplays(), ["⌘B", "⇧⌘T"])
        XCTAssertEqual(commands.shortcutDisplays(excluding: nil), ["⌘B", "⇧⌘T"])
    }

    /// Excluding an index drops that command's own shortcut — so editing it doesn't flag its unchanged
    /// shortcut as a duplicate against itself.
    func testShortcutDisplaysExcludesEditedCommand() {
        let commands = [
            WorkspaceCommand(name: "build", command: "make", shortcut: "cmd+b"),
            WorkspaceCommand(name: "test", command: "make test", shortcut: "cmd+shift+t")
        ]
        XCTAssertEqual(commands.shortcutDisplays(excluding: 0), ["⇧⌘T"])
        XCTAssertEqual(commands.shortcutDisplays(excluding: 1), ["⌘B"])
    }

    /// Displays are canonical, so shortcuts that render identically (`cmd+b` vs `CMD+B`) collapse to a
    /// single entry — which is exactly what makes them collide in the editor's guard.
    func testShortcutDisplaysAreCanonical() {
        let commands = [
            WorkspaceCommand(name: "a", command: "a", shortcut: "cmd+b"),
            WorkspaceCommand(name: "b", command: "b", shortcut: "CMD+B")
        ]
        XCTAssertEqual(commands.shortcutDisplays(), ["⌘B"])
    }

    /// An out-of-range exclusion index (never equal to any offset) excludes nothing — a defensive
    /// property so a stale index can't accidentally drop a real shortcut.
    func testShortcutDisplaysOutOfRangeExclusionKeepsAll() {
        let commands = [WorkspaceCommand(name: "build", command: "make", shortcut: "cmd+b")]
        XCTAssertEqual(commands.shortcutDisplays(excluding: 5), ["⌘B"])
        XCTAssertEqual(commands.shortcutDisplays(excluding: -1), ["⌘B"])
    }
}
