import SwiftUI

/// Decides whether a keystroke arriving at the workspace sidebar `List` should be swallowed
/// (card-#100).
///
/// A SwiftUI `List(selection:)` on macOS is backed by an `NSTableView`, which has built-in
/// *type-select*: typing a printable character jumps the selection to the row whose text starts with
/// it. On the sidebar that meant pressing a bare key — with no terminal or editor focused — silently
/// switched to a workspace whose name started with that character. This app is driven by
/// ⌘-shortcuts, not type-ahead, so that behavior is pure surprise; we disable it by swallowing the
/// keys that feed it.
///
/// We swallow *any bare printable key*, not just letters/numbers: NSTableView type-select matches on
/// the whole leading character, so a workspace named `.dotfiles` or `_scratch` would still be jumped
/// to by `.` or `_` if we allowlisted only alphanumerics. Only navigation/editing keys pass through —
/// arrows, return, tab, escape, delete, and space — since those carry no printable character (they
/// arrive as control or function-key scalars, or whitespace) and drive real list behavior.
///
/// ⌘/⌃ shortcuts fall through untouched (they may be real commands and never drive type-select). ⌥ is
/// deliberately *not* exempted: `⌥a` produces a printable "å", which type-select would match too, so
/// it's swallowed like any other printable key. Every real shortcut in the app carries ⌘, so nothing
/// is lost.
enum SidebarTypeSelect {
    /// True when this keystroke should be consumed (returned as `.handled` from `onKeyPress`) to keep
    /// the list from type-selecting a workspace. `characters` and `modifiers` come straight off a
    /// SwiftUI `KeyPress`; taking primitives keeps the rule unit-testable without fabricating one.
    static func shouldSwallow(characters: String, modifiers: EventModifiers) -> Bool {
        // Let ⌘/⌃ shortcuts through — they never drive type-select and may be real commands.
        guard modifiers.isDisjoint(with: [.command, .control]) else { return false }
        // Swallow only when every scalar is a printable type-select character; a keystroke with no
        // characters (some function keys) or any control/navigation scalar is left to the list.
        return !characters.isEmpty && characters.unicodeScalars.allSatisfy(isTypeSelectScalar)
    }

    /// Whether `scalar` is a printable character that feeds NSTableView type-select. Navigation and
    /// editing keys are excluded so they keep working: control scalars (return, tab, escape, delete),
    /// whitespace (space, newlines), and the private-use function-key range arrows live in
    /// (`0xF700`–`0xF8FF`, e.g. `NSUpArrowFunctionKey`).
    private static func isTypeSelectScalar(_ scalar: Unicode.Scalar) -> Bool {
        if scalar.properties.generalCategory == .control { return false }
        if CharacterSet.whitespacesAndNewlines.contains(scalar) { return false }
        if (0xF700...0xF8FF).contains(scalar.value) { return false }
        return true
    }
}
