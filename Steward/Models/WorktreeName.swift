import Foundation

/// Validation and derivation for user-supplied worktree names (f-104). A worktree's name is used
/// verbatim as *both* a git branch (`git worktree add -b <name>`) and a leaf folder
/// (`<repo>-worktrees/<name>`), so it must be legal as each. `WorktreeNameGenerator` and the issue/PR
/// naming (`issue-gh-N`, `card-fz-N`, `pr-N`) already guarantee that shape; this validates the *editable*
/// names the New Worktree sheet introduces (the blank tab and the prompt tab's derived default)
/// against the same rules, and derives a safe default name from a prompt's text (f-120).
///
/// Kept a pure namespace so the rules are unit-testable without a view or a git process.
enum WorktreeName {
    /// The prefix marking a prompt-sourced worktree, mirroring `issue-gh-`/`card-fz-`/`pr-` so its
    /// origin reads off the name.
    static let promptPrefix = "prompt-"

    /// Whether `name` is a legal worktree name: a non-empty, single path component that git will accept
    /// as a branch ref and the filesystem as a folder. Enforces the subset of `git check-ref-format`
    /// that matters for a single-component branch, plus folder-safety (no `/`, no `.`-leading):
    /// no spaces or control characters; none of `~ ^ : ? * [ \`; no `..`, `@{`, or `//`; not `@`; not
    /// leading `-`, `.`, or `/`; not trailing `.`, `/`, or `.lock`. Deliberately stricter than git in a
    /// couple of harmless ways (no interior `/` so the folder stays a single component) to keep the
    /// branch and the folder in lock-step.
    static func isValid(_ name: String) -> Bool {
        guard !name.isEmpty, name.count <= 200 else { return false }
        if name.hasPrefix("-") || name.hasPrefix(".") || name.hasPrefix("/") { return false }
        if name.hasSuffix(".") || name.hasSuffix("/") || name.hasSuffix(".lock") { return false }
        if name == "@" { return false }
        if name.contains("..") || name.contains("//") || name.contains("@{") { return false }
        let forbidden: Set<Character> = [" ", "~", "^", ":", "?", "*", "[", "\\", "/", "\u{7f}"]
        for scalar in name.unicodeScalars {
            if scalar.value < 0x20 { return false }
            if forbidden.contains(Character(scalar)) { return false }
        }
        return true
    }

    /// The longest slug (excluding the `prompt-` prefix) the derived name keeps, so a long first line
    /// yields a tidy branch/folder rather than a 200-character one. Any trailing `-` left by the cut is
    /// trimmed off, so the name never ends on a dash.
    private static let maxSlugLength = 40

    /// A default worktree name derived from a prompt's `text` (f-120): take the first non-blank line,
    /// lower-case it, replace any run of non-`[a-z0-9]` with a single `-`, trim leading/trailing `-`,
    /// cap it to `maxSlugLength`, and prefix `prompt-`. Wholly blank text yields `""` (no suggestion, so
    /// the name field simply asks for one); a non-blank line that slugs to nothing collapses to just
    /// `prompt`. The non-empty result always satisfies `isValid`. Pure so it's unit-testable.
    static func suggestedName(forPromptText text: String) -> String {
        guard let firstLine = text
            .split(whereSeparator: \.isNewline)
            .first(where: { !$0.trimmingCharacters(in: .whitespaces).isEmpty })
        else { return "" }
        let slug = slug(from: String(firstLine))
        return slug.isEmpty ? "prompt" : promptPrefix + slug
    }

    /// Lower-case `string`, collapse each run of non-`[a-z0-9]` to a single `-`, cap at `maxSlugLength`,
    /// and trim leading/trailing `-`. May return `""` (all-punctuation input). Pure.
    private static func slug(from string: String) -> String {
        var slug = ""
        var lastWasDash = false
        for scalar in string.lowercased().unicodeScalars {
            let isAllowed = (scalar.value >= 0x61 && scalar.value <= 0x7a) // a-z
                || (scalar.value >= 0x30 && scalar.value <= 0x39)         // 0-9
            if isAllowed {
                slug.unicodeScalars.append(scalar)
                lastWasDash = false
            } else if !lastWasDash {
                slug.append("-")
                lastWasDash = true
            }
            if slug.count >= maxSlugLength { break }
        }
        while slug.hasPrefix("-") { slug.removeFirst() }
        while slug.hasSuffix("-") { slug.removeLast() }
        return slug
    }
}
