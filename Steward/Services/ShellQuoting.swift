import Foundation

/// Single-quote escaping for arbitrary strings interpolated into a shell command line. The one place
/// the POSIX idiom lives, shared by every helper that builds a shell string (f-187) — so any future fix
/// only has to be made once.
enum ShellQuoting {
    /// Wrap `value` in single quotes for safe use as one shell word, escaping any embedded single quote
    /// as `'\''` (close-quote, escaped quote, reopen-quote) — the standard POSIX idiom. Single quotes
    /// disable every shell expansion, so whatever the caller passes reaches the program verbatim as one
    /// argument and can't break out of the quoting.
    static func singleQuoted(_ value: String) -> String {
        "'" + value.replacingOccurrences(of: "'", with: "'\\''") + "'"
    }
}
