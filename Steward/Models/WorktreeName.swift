import Foundation

/// Validation and derivation for user-supplied worktree names (f-104). A worktree's name is used
/// verbatim as *both* a git branch (`git worktree add -b <name>`) and a leaf folder
/// (`<repo>-worktrees/<name>`), so it must be legal as each. `WorktreeNameGenerator` and the issue/PR
/// naming (`issue-gh-N`, `card-fz-N`, `pr-N`) already guarantee that shape; this validates the *editable*
/// names the New Worktree sheet introduces (the blank tab and the prompt tab's derived default)
/// against the same rules, and derives a safe default name from a prompt's text (f-120) or from the
/// name of the file it was loaded from (f-240).
///
/// Kept a pure namespace so the rules are unit-testable without a view or a git process.
enum WorktreeName {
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

    /// The longest slug the derived name keeps, so a long first line yields a tidy branch/folder rather
    /// than a 200-character one. Any trailing `-` left by the cut is trimmed off, so the name never ends
    /// on a dash.
    private static let maxSlugLength = 40

    /// A default worktree name derived from a prompt's `text` (f-128): take the first non-blank line
    /// that isn't a generic `prompt-N` marker (a leftover of prompt-file naming, e.g. "Prompt 1"),
    /// lower-case it, replace any run of non-`[a-z0-9]` with a single `-`, trim leading/trailing `-`,
    /// and cap it to `maxSlugLength`. The name reflects the change, not the prompt's origin — so no
    /// `prompt-` prefix (f-120 added one; f-128 dropped it). Blank text — or text whose only meaningful
    /// lines are markers or punctuation — yields `""` (no suggestion, so the name field simply asks for
    /// one). A non-empty result always satisfies `isValid`. Pure so it's unit-testable.
    static func suggestedName(forPromptText text: String) -> String {
        for line in text.split(whereSeparator: \.isNewline) {
            if line.trimmingCharacters(in: .whitespaces).isEmpty { continue }
            let slug = slug(from: String(line))
            if slug.isEmpty || isGenericPromptMarker(slug) { continue }
            return slug
        }
        return ""
    }

    /// A default worktree name derived from a prompt *file's* name (f-240): the basename with its last
    /// dot-suffix dropped, slugged like a prompt line. A file the user picked deliberately names the
    /// change better than its first line does. Yields `""` when the stem slugs to nothing or to a generic
    /// `prompt-N` marker — the boilerplate name a prompt file usually carries — so the caller falls
    /// back to `suggestedName(forPromptText:)`. A non-empty result always satisfies `isValid`.
    static func suggestedName(forFileName fileName: String) -> String {
        let stem = (fileName as NSString).deletingPathExtension
        let slug = slug(from: stem)
        return isGenericPromptMarker(slug) ? "" : slug
    }

    /// Whether `slug` (already lower-cased and slugged) is a generic prompt marker — the bare word
    /// `prompt` or `prompt-<digits>` (e.g. "Prompt 1", "prompt_2") — which names the prompt file, not
    /// the change, so `suggestedName` skips it. A line with real words after the marker (its slug isn't
    /// purely `prompt-<digits>`) isn't a marker and is used as-is.
    private static func isGenericPromptMarker(_ slug: String) -> Bool {
        if slug == "prompt" { return true }
        guard slug.hasPrefix("prompt-") else { return false }
        let rest = slug.dropFirst("prompt-".count)
        return !rest.isEmpty && rest.allSatisfy(\.isNumber)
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
