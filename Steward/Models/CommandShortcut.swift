import SwiftUI

/// A parsed keyboard shortcut for a workspace command (#90): a single key plus its modifiers, ready
/// to hand to SwiftUI's `.keyboardShortcut(_:modifiers:)`.
///
/// The stored form in `workspaces.json` is a hand-editable token string joined by `+`, e.g.
/// `"cmd+shift+b"`. Parsing is deliberately total: any string that can't become a *valid* shortcut is
/// rejected rather than crashing — a stray or half-typed value in a hand-edited config must never trap.
/// `init(parsing:)` is the reason-less entry point (invalid → `nil`, i.e. no shortcut); `parse(_:)`
/// returns the specific `ParseFailure` so a UI can explain what to fix.
///
/// ### What counts as valid
/// - `+`-separated tokens, whitespace around each ignored, case-insensitive.
/// - Modifier tokens (names or the mac symbol): `cmd`/`command`/`⌘`, `shift`/`⇧`,
///   `opt`/`option`/`alt`/`⌥`, `ctrl`/`control`/`⌃`.
/// - Exactly one *key* token: a single character (a letter, digit, or punctuation like `/`).
/// - The modifiers **must include ⌘ (Command)**. A cmd-based combo is dispatched as an app key
///   equivalent, so it fires reliably even while a terminal pane holds focus, and it can't clobber
///   plain typing or a terminal's own ⌃-sequences the way a bare or ctrl-only key would.
/// - **Reserved combos are rejected**: a combo macOS or the app already owns — every bare-⌘ one
///   (copy/paste, save, the ⌘K palette, … — see `bareCommandReservedKeys`) plus the handful of
///   modified ones the app binds itself (see `reservedCombos`).
///
/// Anything else — no key, two keys, an unknown token, a missing ⌘, or a reserved combo — is invalid
/// and parses to `nil`.
struct CommandShortcut: Equatable {
    /// The key character, lowercased. `keyEquivalent` builds the SwiftUI value from it; ⇧ is carried
    /// in `modifiers`, so the character itself is always the unshifted form.
    let character: Character

    /// The modifier set, always containing at least `.command`.
    let modifiers: EventModifiers

    /// The SwiftUI key equivalent for `.keyboardShortcut`.
    var keyEquivalent: KeyEquivalent {
        KeyEquivalent(character)
    }

    /// The mac menu-style display string, e.g. `⌘⇧B` — modifiers in the conventional ⌃⌥⇧⌘ order
    /// followed by the uppercased key. Shown in the palette row and the command button's tooltip.
    var display: String {
        var result = ""
        if modifiers.contains(.control) { result += "⌃" }
        if modifiers.contains(.option) { result += "⌥" }
        if modifiers.contains(.shift) { result += "⇧" }
        if modifiers.contains(.command) { result += "⌘" }
        result += String(character).uppercased()
        return result
    }

    /// Why a raw string couldn't be turned into a valid shortcut. Lets a UI caller give a targeted
    /// hint — a reserved key needs a different fix (add a modifier) than a missing ⌘ or a typo (#94).
    enum ParseFailure: Error, Equatable {
        /// Not a recognizable combo: no key, two keys, a repeated/unknown token, or a stray `+`.
        case malformed
        /// A well-formed combo that's missing the required ⌘.
        case missingCommand
        /// A well-formed combo that macOS or the app already binds (see `bareCommandReservedKeys` and
        /// `reservedCombos`) — it needs different modifiers or a different key to be usable.
        case reservedKey
    }

    private init(character: Character, modifiers: EventModifiers) {
        self.character = character
        self.modifiers = modifiers
    }

    /// Parse a hand-written shortcut string (e.g. `"cmd+shift+b"`) per the rules above. Returns nil for
    /// any string that isn't a valid shortcut, so an unparseable config value is silently ignored. This
    /// is the total, reason-less wrapper (used where the reason doesn't matter, e.g. `parsedShortcut`);
    /// `parse(_:)` reports *why* it failed.
    init?(parsing raw: String) {
        guard case let .success(shortcut) = Self.parse(raw) else { return nil }
        self = shortcut
    }

    /// Parse a hand-written shortcut string, reporting the specific reason on failure so a UI can
    /// explain what to fix. Never crashes on a stray or half-typed value (its "never crash" contract).
    static func parse(_ raw: String) -> Result<CommandShortcut, ParseFailure> {
        let tokens = raw
            .split(separator: "+", omittingEmptySubsequences: false)
            .map { $0.trimmingCharacters(in: .whitespaces) }

        // A trailing/leading `+` or a doubled `++` leaves an empty token — reject rather than guess.
        guard !tokens.isEmpty, !tokens.contains(where: \.isEmpty) else { return .failure(.malformed) }

        var modifiers: EventModifiers = []
        var key: Character?

        for token in tokens {
            if let modifier = Self.modifier(for: token.lowercased()) {
                // A repeated modifier (`cmd+cmd+b`) is a malformed shortcut, not a no-op.
                guard !modifiers.contains(modifier) else { return .failure(.malformed) }
                modifiers.insert(modifier)
            } else if token.count == 1, let char = token.lowercased().first {
                // More than one key token (`cmd+a+b`) is ambiguous — reject. `token.count == 1`
                // guarantees a single grapheme; taking `.first` of its lowercased form (rather than
                // `Character(_: String)`, which traps on a non-single-grapheme string) keeps the
                // parser total per its "never crash" contract.
                guard key == nil else { return .failure(.malformed) }
                key = char
            } else {
                // Unknown multi-character token (a misspelled modifier, a special key name we don't
                // support): invalid.
                return .failure(.malformed)
            }
        }

        guard let key else { return .failure(.malformed) }
        // A cmd-based combo is required (see the type doc).
        guard modifiers.contains(.command) else { return .failure(.missingCommand) }
        let shortcut = CommandShortcut(character: key, modifiers: modifiers)
        guard !shortcut.isReserved else { return .failure(.reservedKey) }
        return .success(shortcut)
    }

    /// Whether this combo is one macOS or the app already binds, and so can't be handed to a command.
    /// Two tables, because most reservations are key-only: `bareCommandReservedKeys` reserves a *key*
    /// but only at bare ⌘, while `reservedCombos` reserves whole combos whatever their modifiers.
    /// Combos are matched by `display` for want of a `Hashable` conformance to build a set of shortcuts
    /// from — it's a faithful stand-in, being derived from exactly `modifiers` and `character`. Both
    /// tables are consulted (rather than one branch or the other): `reservedCombos` is derived from the
    /// menu's own table, so retuning a menu shortcut to bare ⌘ must not slip past this.
    private var isReserved: Bool {
        Self.reservedCombos.contains(display)
            || (modifiers == .command && Self.bareCommandReservedKeys.contains(character))
    }

    /// Keys reserved at bare ⌘ (no other modifier) because macOS or the app already binds them, and
    /// shadowing them would break core interaction: `k` (this app's command palette,
    /// `CommandPaletteView`), `s` (the editor's Save, `FileViewerView`), `l` (the browser's address bar,
    /// `BrowserPane`, f-162), and `1`/`2`/`3` (the pane-focus shortcuts, `WorkspaceView`, f-159); the
    /// rest are the standard system/menu commands —
    /// cut/copy/paste/select-all/undo, new/open/print, find, quit, close, minimize, hide, new-tab, and
    /// Preferences (`,`). A shortcut wanting one of these keys must add a modifier (e.g. ⌘⇧O) to be
    /// accepted — the app's own *bare*-⌘ shortcuts all live here, so an extra modifier escapes them.
    ///
    /// Adding a key here disarms it in *existing* configs too: a stored `cmd+1` stops parsing, so its
    /// command silently loses its shortcut (the button is skipped) until the user opens the command in
    /// settings, where the reserved-key hint explains it. That's the intended trade — a shortcut that
    /// fires unpredictably against an app binding is worse than one that plainly doesn't fire.
    private static let bareCommandReservedKeys: Set<Character> =
        ["a", "c", "f", "h", "k", "l", "m", "n", "o", "p", "q", "s", "t", "v", "w", "x", "z",
         ",", "1", "2", "3"]

    /// Whole combos reserved beyond bare ⌘, as `display` strings: the View menu's ⌃⌘[ / ⌃⌘] Previous
    /// and Next Workspace (f-160). A *menu* key equivalent is dispatched ahead of any window's, so a
    /// command bound to one of these would parse, register its hidden button, and then never fire —
    /// with no feedback at all. Reserving them turns that silence into the settings sheet's
    /// reserved-key hint.
    ///
    /// Derived from the menu's own table rather than spelled out again, so retuning those keys can't
    /// leave a stale reservation behind.
    private static let reservedCombos: Set<String> = Set(
        WorkspaceSidebarNavigation.Direction.allCases.map {
            CommandShortcut(character: $0.key, modifiers: $0.modifiers).display
        })

    /// Map a lowercased modifier token (name or mac symbol) to its `EventModifiers` flag, or nil if the
    /// token isn't a recognized modifier.
    private static func modifier(for token: String) -> EventModifiers? {
        switch token {
        case "cmd", "command", "⌘": return .command
        case "shift", "⇧": return .shift
        case "opt", "option", "alt", "⌥": return .option
        case "ctrl", "control", "⌃": return .control
        default: return nil
        }
    }
}

extension WorkspaceCommand {
    /// The command's `shortcut` string parsed into a `CommandShortcut` (#90), or nil when it has no
    /// shortcut or the stored string is invalid — the one place readers (registration, palette row,
    /// tooltip) resolve the raw token string.
    var parsedShortcut: CommandShortcut? {
        shortcut.flatMap(CommandShortcut.init(parsing:))
    }
}

extension Array where Element == WorkspaceCommand {
    /// The canonical display strings of the commands' keyboard shortcuts (#90), used by the command
    /// editor (f-105) to reject a shortcut that would render identically to another command's but only
    /// ever fire one of them. Keyed by `display`, so `cmd+b` and `CMD+B` collapse to one entry.
    ///
    /// `excluding` drops the command at that index — the one being edited — so its own unchanged
    /// shortcut isn't flagged as a duplicate against itself. A nil (or out-of-range) index excludes
    /// none, which is what the add case wants. Commands without a parseable shortcut contribute nothing.
    func shortcutDisplays(excluding index: Int? = nil) -> Set<String> {
        Set(enumerated().compactMap { offset, command in
            offset == index ? nil : command.parsedShortcut?.display
        })
    }
}
