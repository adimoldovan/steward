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

    // MARK: - Split geometry (f-195)

    /// Width of the rule between the editor and the preview. The `Divider()` is framed to exactly this,
    /// rather than left at its intrinsic hairline, so the width arithmetic below is exact — the editor's
    /// share is taken from `total - dividerWidth`, and a divider that measured anything else would leave
    /// the two halves over- or under-filling the row.
    static let dividerWidth: CGFloat = 1

    /// Width of the invisible strip that catches the divider's drag. Wider than the rule it sits on — a 1pt
    /// line is far too thin to grab — so it overhangs each pane by roughly half the difference, buying a
    /// comfortable target without thickening the line itself.
    static let grabWidth: CGFloat = 10

    /// Smallest width, in points, either half of the split can be dragged to. Both halves are real work
    /// surfaces — a sliver of editor or preview is never a useful place to land — so the drag stops here
    /// rather than letting a pane be squeezed away.
    static let minPaneWidth: CGFloat = 200

    /// An even split: the editor's default share, and the fallback wherever a requested share can't be
    /// honoured. `EditorPreferences.markdownPreviewSplitDefault` derives from this rather than restating
    /// it, so the stored default and the fallbacks below can't drift apart.
    static let evenSplit: CGFloat = 0.5

    /// The width the two halves actually divide: the row minus the rule between them. Floored at zero, so
    /// a first layout pass proposing less than the divider's own width can't hand a *negative* width to
    /// the frame the call site computes from it.
    static func availableWidth(rowWidth: CGFloat) -> CGFloat {
        max(0, rowWidth - dividerWidth)
    }

    /// Whether `available` points leave a split to *choose* — room for both halves at `minPaneWidth` and
    /// then some. Below this the geometry has only one answer, so the divider drops its drag and its
    /// resize cursor (`MarkdownSplitDivider`) rather than advertising a resize it can't perform *and*
    /// overwriting the stored share with the fallback on the first nudge.
    ///
    /// Strictly greater, not `>=`: at exactly `2 × minPaneWidth` the two floors meet at the centre, so the
    /// clamp resolves every input to the same even split. A gesture there would have zero points of travel
    /// — visibly dead, yet still writing the fallback over the user's stored share on the first nudge.
    /// "Both floors fit" and "there's a choice to make" differ by exactly that one width.
    ///
    /// Also the single place a non-positive width is caught (a first layout pass, or a row narrower than
    /// the divider): every fraction below divides by `available`, and this is what keeps that safe.
    static func isResizable(available: CGFloat, minPaneWidth: CGFloat = minPaneWidth) -> Bool {
        available > 0 && available > minPaneWidth * 2
    }

    /// The editor's share of the split, clamped to what `available` points can actually honour (f-195).
    /// `available` is the row minus the divider, so `fraction * available` is the editor's width and the
    /// rest is the preview's.
    ///
    /// Two inputs can't be honoured as asked and fall back to an even split rather than a bad one: a
    /// container too narrow for both floors (splitting the shortfall evenly beats pinning one half to its
    /// floor and starving the other), and a non-finite stored fraction — `@AppStorage` reads a
    /// hand-editable defaults value, and `min`/`max` pass NaN straight through into a frame width.
    static func clampedFraction(
        _ fraction: CGFloat,
        available: CGFloat,
        minPaneWidth: CGFloat = minPaneWidth
    ) -> CGFloat {
        guard isResizable(available: available, minPaneWidth: minPaneWidth) else { return evenSplit }
        guard fraction.isFinite else { return evenSplit }
        let floor = minPaneWidth / available
        return min(max(fraction, floor), 1 - floor)
    }

    /// The editor's share after dragging the divider `translation` points from the share it held when the
    /// drag began (f-195).
    ///
    /// Anchored to where the drag *started*, because `DragGesture` reports translation cumulatively from
    /// that point: folding each step into the running share instead would compound it and send the pane
    /// racing away from the pointer. Pure, so that no-compounding property is pinned by a test rather than
    /// by inspection of a gesture closure.
    static func draggedFraction(
        anchor: CGFloat,
        translation: CGFloat,
        available: CGFloat,
        minPaneWidth: CGFloat = minPaneWidth
    ) -> CGFloat {
        guard isResizable(available: available, minPaneWidth: minPaneWidth) else { return evenSplit }
        return clampedFraction(anchor + translation / available, available: available, minPaneWidth: minPaneWidth)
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
                // Let the rendered text be selected and copied (f-200). MarkdownUI renders text into
                // per-block `Text` views (per *cell* in tables), and SwiftUI selection never spans two
                // of them, so this buys select-and-copy *within* one paragraph, heading, list item,
                // table cell, or code block — not a drag across the whole document. Selecting the
                // whole document would mean rendering into a single NSTextView instead of MarkdownUI's
                // per-block views.
                .textSelection(.enabled)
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
