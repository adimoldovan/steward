import Foundation
import os

// Per-element-lenient JSON array decoding, shared by the sidebar-pane parsers (#f-90).
//
// `gh` (issues/PRs) and `fizzy` (cards) all feed a JSON *array* of records into a pane. A plain
// `decode([T].self)` is all-or-nothing: one element that fails to decode throws for the whole array,
// collapsing the pane to an error and dropping every record. Wrapping each element in `Lenient` makes
// a single bad element decode to `nil` instead — `decodedValues(of:)` then drops it and keeps the rest.
//
// A non-array top level still fails at the *outer* `decode`, so callers keep their "malformed output"
// contract (they return `nil` and show a parse-error state); the leniency is strictly per element.

extension Logger {
    /// Diagnostics for the pure JSON parsers behind the sidebar panes. Debug level: silent in normal
    /// runs, but makes a dropped (silently-skipped) element greppable in the log stream when needed.
    static let parsing = Logger(subsystem: "com.adimoldovan.Steward", category: "parsing")
}

/// A `Decodable` element that yields `nil` instead of throwing when it's malformed (a missing required
/// key, a bad `url`), so decoding `[Lenient<T>]` skips the bad element rather than failing the whole list.
struct Lenient<T: Decodable>: Decodable {
    let value: T?

    init(from decoder: Decoder) throws {
        value = try? T(from: decoder)
    }
}

extension Array {
    /// The successfully-decoded values, with malformed elements dropped. Logs the dropped count at debug
    /// level — `kind` names the element (e.g. `"issue"`) so a silently-vanished record leaves a trail.
    func decodedValues<T>(of kind: String) -> [T] where Element == Lenient<T> {
        let values = compactMap(\.value)
        let dropped = count - values.count
        if dropped > 0 {
            Logger.parsing.debug(
                "Dropped \(dropped, privacy: .public) malformed \(kind, privacy: .public) element(s) while decoding")
        }
        return values
    }
}
