import Foundation

/// The pure decisions behind "paste a URL over a selection to make a markdown link" (Fizzy f-123):
/// when a URL is on the pasteboard and text is selected in a **markdown** editor, ⌘V wraps the
/// selection into `[selected text](url)` instead of overwriting it — the convenience most editors
/// (VS Code, Slack, docs apps) offer.
///
/// The logic lives here — separate from the AppKit event interception in `EditorPane.Coordinator` —
/// so it's unit-tested headlessly, mirroring how `MarkdownPreview` splits its pure gate from the view.
/// The Coordinator supplies the pasteboard string, the selected text, and whether the file is markdown;
/// `linkReplacement` returns the string to substitute, or `nil` to let a normal paste proceed.
enum MarkdownLinkPaste {
    /// URI schemes we'll turn into a link. Deliberately a small allowlist of the schemes that make
    /// sense to paste as a document link, so a pasted `javascript://…` (or other exotic scheme) pastes
    /// verbatim rather than becoming a clickable link in the rendered preview.
    private static let allowedSchemes: Set<String> = ["http", "https", "ftp", "ftps", "file"]

    /// The markdown-link replacement for a paste, or `nil` when the paste should behave normally.
    ///
    /// Returns `nil` — meaning "don't intercept, let the plain paste happen" — unless *all* hold: the
    /// file is markdown, there's a non-empty single-line selection to wrap, and the pasteboard holds a
    /// URL. A multi-line selection is declined because a newline in a link label doesn't render as a
    /// link; any other paste (non-markdown file, empty selection, non-URL clipboard) also falls through
    /// to the editor's default insert.
    static func linkReplacement(pasteboard: String, selectedText: String, isMarkdown: Bool) -> String? {
        guard isMarkdown,
              !selectedText.isEmpty,
              !selectedText.contains(where: \.isNewline),
              let url = linkURL(fromPasteboard: pasteboard) else {
            return nil
        }
        return markdownLink(text: selectedText, url: url)
    }

    /// The absolute URL to link to, if the pasteboard content is a single URL; otherwise `nil`.
    ///
    /// Conservative on purpose, matching how other editors decide a clipboard is "a link": the trimmed
    /// content must be one whitespace-free token that either carries an allowed URI scheme
    /// (`scheme://…`) or begins with a `www.` host — which is normalized to `https://www.…` so the
    /// markdown destination is absolute rather than a broken relative link. Anything with internal
    /// spaces or newlines — prose that merely contains a URL, or a multi-line paste — isn't a bare link
    /// and is left to paste verbatim.
    static func linkURL(fromPasteboard raw: String) -> String? {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty, !trimmed.contains(where: \.isWhitespace) else { return nil }
        if let separator = trimmed.range(of: "://") {
            let scheme = trimmed[trimmed.startIndex..<separator.lowerBound].lowercased()
            return allowedSchemes.contains(scheme) ? trimmed : nil
        }
        if trimmed.lowercased().hasPrefix("www."), trimmed.dropFirst(4).contains(".") {
            return "https://\(trimmed)"
        }
        return nil
    }

    /// Build `[text](url)`, escaping so the pieces can't break out of the link syntax.
    ///
    /// In the label, backslashes are escaped first (so a trailing `\` can't then escape the `]` we add),
    /// then `[`/`]` (an unescaped `]` would end the label early). A URL containing parentheses is wrapped
    /// in the angle-bracket destination form `<url>`, since a bare `)` would otherwise close the
    /// destination prematurely; URLs without parens use the plain form.
    static func markdownLink(text: String, url: String) -> String {
        let label = text
            .replacingOccurrences(of: "\\", with: "\\\\")
            .replacingOccurrences(of: "[", with: "\\[")
            .replacingOccurrences(of: "]", with: "\\]")
        let destination = url.contains("(") || url.contains(")") ? "<\(url)>" : url
        return "[\(label)](\(destination))"
    }
}
