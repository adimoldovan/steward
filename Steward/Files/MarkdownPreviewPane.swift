import SwiftUI
import CodeEditLanguages
import MarkdownUI
import NetworkImage

/// Markdown detection plus the rendered-preview half of the split markdown view (#42): a toggle in the
/// file-viewer tab bar splits a markdown file's editor in two, showing the live-rendered document beside
/// the editable source.
///
/// The pure decisions live here (not in the SwiftUI views) so they're unit-tested headlessly: what counts
/// as markdown, and whether the split should show. The rendering itself is MarkdownUI's `Markdown` view,
/// a third-party render surface that isn't unit-tested.
enum MarkdownPreview {
    /// Whether `language` is markdown — the *same* gate `MarkdownCompositeHighlightProvider` uses to
    /// decide whether to color markdown structure, so what highlights as markdown is exactly what
    /// previews (no separate extension list to drift).
    static func isMarkdown(_ language: CodeLanguage) -> Bool {
        language.id == .markdown
    }

    /// Whether the file at `url` is markdown, by the same detection the editor uses for its language.
    /// Routed through `CodeLanguage.detectLanguageFrom` (not `FileDocument.detectLanguage`) so it stays
    /// free of the main actor for the tab bar and tests; the two agree for markdown, since
    /// `FileDocument.detectLanguage` only overrides the result when detection returns *plain text*.
    static func isMarkdown(url: URL) -> Bool {
        isMarkdown(CodeLanguage.detectLanguageFrom(url: url))
    }

    /// Whether the viewer should split to show the rendered preview beside the source (#42): only for a
    /// markdown file, and only while the preview toggle is on. Pure so the gate is unit-tested without
    /// standing up the view.
    static func showsPreview(isMarkdown: Bool, previewEnabled: Bool) -> Bool {
        isMarkdown && previewEnabled
    }
}

/// The rendered-markdown half of the split preview (#42). Observes its `FileDocument` so typing in the
/// editor on the left updates the preview, and renders with MarkdownUI in GitHub styling forced to dark
/// so it sits as one surface beside the fixed-`darkPlus` editor (which stays dark in both OS
/// appearances). Read-only by nature — it mirrors the buffer; edits happen in the editor.
struct MarkdownPreviewPane: View {
    @ObservedObject var document: FileDocument

    /// The text currently rendered, updated from `document.text` on a debounce (see `.task` below) so a
    /// burst of keystrokes rebuilds the whole-document markdown tree once, when typing settles, rather
    /// than on every character. Seeded immediately whenever the shown *file* changes so opening the split
    /// — or switching to another markdown file — paints at once instead of flashing the old content.
    @State private var rendered = ""
    /// The URL `rendered` currently reflects, so a change of file takes the immediate (un-debounced) path
    /// while edits to the *same* file take the debounced one. Nil until the first paint.
    @State private var renderedURL: URL?

    var body: some View {
        ScrollView {
            // baseURL is the file's own URL, so relative references like `images/foo.png` in a repo
            // README resolve against the file's directory (RFC 3986 drops the last path segment).
            Markdown(rendered, baseURL: document.url)
                .markdownTheme(Self.theme)
                .padding(16)
                .frame(maxWidth: .infinity, alignment: .leading)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(Self.background)
        // Teach MarkdownUI to read the `file://` URLs the relative references above resolve to; without
        // these two, every local image renders invisible. Both are needed — MarkdownUI sends a paragraph
        // of only images down the `ImageProvider` path (which honours the loader) but an image mixed with
        // text down the `InlineImageProvider` path (which ignores it). See `LocalFileImageLoader`.
        //
        // Nothing in `StewardTests` pins these two modifiers being here: the loader's behaviour is unit
        // tested, but the environment keys are internal to their packages, so a deleted line here would
        // regress f-181 with every test still green. `Tools/markdown-preview-test` is the guard.
        .networkImageLoader(Self.imageLoader)
        .markdownInlineImageProvider(Self.inlineImageProvider)
        // Force dark so MarkdownUI's dynamic GitHub palette resolves to its dark variant, matching the
        // editor's fixed dark theme regardless of the OS appearance. `Self.background` is built with the
        // *same* `Color(light:dark:)` mechanism as those palette colors, so background and text always
        // resolve to the same appearance — there's no way to land dark text on a light panel (or vice
        // versa) even if the forced scheme didn't reach the dynamic colors.
        .environment(\.colorScheme, .dark)
        // Re-render from the live buffer, debounced. The editor on the left owns the authoritative
        // buffer, so a preview a beat behind is fine; this keeps large documents from re-parsing on
        // every keystroke. `id: document.text` restarts (and cancels) this on each edit, so a rapid
        // burst collapses to one render after it settles. A change of *file* (URL) takes the immediate
        // path so opening the split — or switching to another markdown file in the same mounted pane —
        // paints at once rather than showing the previous file for the debounce interval.
        .task(id: document.text) {
            if renderedURL != document.url {
                rendered = document.text
                renderedURL = document.url
                return
            }
            try? await Task.sleep(for: .milliseconds(200))
            guard !Task.isCancelled else { return }
            rendered = document.text
        }
    }

    /// Shared so the whole preview reuses one loader (and so remote images keep one underlying cache)
    /// rather than building a new one on every body evaluation. The inline provider wraps the *same*
    /// loader, so both image paths resolve files identically.
    private static let imageLoader = LocalFileImageLoader()
    private static let inlineImageProvider = LocalFileInlineImageProvider(loader: imageLoader)

    /// Editor-matching background: `darkPlus`'s `#1E1E1E` in dark, white in light. Dynamic (rather than a
    /// hardcoded dark color) so it tracks the same appearance MarkdownUI's text colors resolve against —
    /// see the note on `.environment` above. Uses MarkdownUI's public `Color(light:dark:)`/`Color(rgba:)`.
    private static let background = Color(light: .white, dark: Color(rgba: 0x1E1E_1EFF))

    /// The gitHub theme with its base-text background dropped, so the pane's own `background` (which
    /// matches the editor's `#1E1E1E`) shows through instead of the stock theme's near-black `#18191d`
    /// page color — otherwise the preview reads as a different shade beside the editor. Foreground and
    /// size mirror the stock gitHub `.text` (only the background is removed); headings, code blocks, and
    /// blockquotes keep their gitHub styling, so fenced code still gets its subtle contrasting box.
    private static let theme = Theme.gitHub.text {
        ForegroundColor(Color(light: Color(rgba: 0x0606_06FF), dark: Color(rgba: 0xFBFB_FCFF)))
        FontSize(16)
    }
}
