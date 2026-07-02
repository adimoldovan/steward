import SwiftUI

/// A parsed keyboard shortcut for a workspace command (#90): a single key plus its modifiers, ready
/// to hand to SwiftUI's `.keyboardShortcut(_:modifiers:)`.
///
/// The stored form in `workspaces.json` is a hand-editable token string joined by `+`, e.g.
/// `"cmd+shift+b"`. `init(parsing:)` is the sole entry point and is deliberately total: any string it
/// can't turn into a *valid* shortcut yields `nil` (the command simply has no shortcut) rather than
/// throwing — a stray or half-typed value in a hand-edited config must never crash the app.
///
/// ### What counts as valid
/// - `+`-separated tokens, whitespace around each ignored, case-insensitive.
/// - Modifier tokens (names or the mac symbol): `cmd`/`command`/`⌘`, `shift`/`⇧`,
///   `opt`/`option`/`alt`/`⌥`, `ctrl`/`control`/`⌃`.
/// - Exactly one *key* token: a single character (a letter, digit, or punctuation like `/`).
/// - The modifiers **must include ⌘ (Command)**. A cmd-based combo is dispatched as an app key
///   equivalent, so it fires reliably even while a terminal pane holds focus, and it can't clobber
///   plain typing or a terminal's own ⌃-sequences the way a bare or ctrl-only key would.
/// - **⌘K is reserved** for the command palette and is rejected.
///
/// Anything else — no key, two keys, an unknown token, a missing ⌘, or the reserved ⌘K — is invalid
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

    /// Parse a hand-written shortcut string (e.g. `"cmd+shift+b"`) per the rules above. Returns nil for
    /// any string that isn't a valid shortcut, so an unparseable config value is silently ignored.
    init?(parsing raw: String) {
        let tokens = raw
            .split(separator: "+", omittingEmptySubsequences: false)
            .map { $0.trimmingCharacters(in: .whitespaces) }

        // A trailing/leading `+` or a doubled `++` leaves an empty token — reject rather than guess.
        guard !tokens.isEmpty, !tokens.contains(where: \.isEmpty) else { return nil }

        var modifiers: EventModifiers = []
        var key: Character?

        for token in tokens {
            if let modifier = Self.modifier(for: token.lowercased()) {
                // A repeated modifier (`cmd+cmd+b`) is a malformed shortcut, not a no-op.
                guard !modifiers.contains(modifier) else { return nil }
                modifiers.insert(modifier)
            } else if token.count == 1, let char = token.lowercased().first {
                // More than one key token (`cmd+a+b`) is ambiguous — reject. `token.count == 1`
                // guarantees a single grapheme; taking `.first` of its lowercased form (rather than
                // `Character(_: String)`, which traps on a non-single-grapheme string) keeps the
                // parser total per its "never crash" contract.
                guard key == nil else { return nil }
                key = char
            } else {
                // Unknown multi-character token (a misspelled modifier, a special key name we don't
                // support): invalid.
                return nil
            }
        }

        guard let key else { return nil }
        // A cmd-based combo is required (see the type doc).
        guard modifiers.contains(.command) else { return nil }
        // Reject the bare-⌘ shortcuts macOS and the app already own, so a command can't silently
        // shadow copy/paste, save, close/quit, or the ⌘K palette. Only the *exact* ⌘+key is reserved:
        // adding any other modifier (⌘⇧K, ⌥⌘C, …) escapes the reservation, matching how the app's own
        // ⌘K and ⌘S live at bare ⌘. See `bareCommandReservedKeys`.
        guard !(modifiers == .command && Self.bareCommandReservedKeys.contains(key)) else { return nil }

        self.character = key
        self.modifiers = modifiers
    }

    /// Keys reserved at bare ⌘ (no other modifier) because macOS or the app already binds them, and
    /// shadowing them would break core interaction: `k` (this app's command palette,
    /// `CommandPaletteView`) and `s` (the editor's Save, `FileViewerView`); the rest are the standard
    /// system/menu commands — cut/copy/paste/select-all/undo, new/open/print, find, quit, close,
    /// minimize, hide, new-tab, and Preferences (`,`). A shortcut wanting one of these letters must add
    /// a modifier (e.g. ⌘⇧O) to be accepted.
    private static let bareCommandReservedKeys: Set<Character> =
        ["a", "c", "f", "h", "k", "m", "n", "o", "p", "q", "s", "t", "v", "w", "x", "z", ","]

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
