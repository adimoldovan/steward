import Foundation
import cmark_gfm
import cmark_gfm_extensions

/// Renders markdown to the HTML the preview's `WKWebView` displays (f-206).
///
/// Pure and headless — a string in, a string out — which is the point: the old MarkdownUI preview was a
/// third-party SwiftUI render surface that no unit test could reach, so its behaviour was pinned only by
/// the manual harness in `Tools/markdown-preview-test`. Rendering *through HTML* moves nearly all of it
/// (GFM syntax coverage, the dangerous-tag filter, the security policy, image base resolution) into
/// `MarkdownHTMLTests`.
///
/// Parsing is cmark-gfm, the reference implementation GitHub itself renders with, so what the preview
/// shows for tables, task lists, strikethrough, autolinks, and footnotes matches what the same file will
/// look like on GitHub.
enum MarkdownHTML {
    /// The id of the element the rendered markdown lives in. The pane replaces *this element's* contents
    /// on each re-render instead of reloading the page, which is what preserves the scroll position (and
    /// avoids a white flash) while the file is being edited beside it.
    static let contentElementID = "steward-markdown-content"

    /// A complete HTML page rendering `markdown`, with local-image references resolved against `baseURL`.
    /// A convenience for rendering a whole page in one call, which is what the tests want; the pane takes
    /// the two steps separately (see `document(body:baseURL:)`).
    ///
    /// - Parameters:
    ///   - markdown: The document source.
    ///   - baseURL: The *directory* relative references resolve against, in whatever scheme the web view
    ///     will serve them under (`MarkdownPreviewResources.scheme`). Nil renders without a `<base>`, so
    ///     relative images simply don't resolve — the right outcome for a document with no location.
    static func document(markdown: String, baseURL: URL?) -> String {
        document(body: body(markdown: markdown), baseURL: baseURL)
    }

    /// The page around an already-rendered `body`.
    ///
    /// The pane passes an *empty* body and installs the real one through the content element, the same
    /// way it installs every later edit. One insertion path, because the two don't parse alike: markup
    /// here is parsed as part of the document, so a stray `</article>` in a README would close the
    /// content element early and strand the rest of the file outside it, frozen against every subsequent
    /// re-render — whereas the same end tag inside `innerHTML` is simply dropped. A non-empty `body` is
    /// still useful to render a whole page in one call, which is what the tests do.
    static func document(body: String, baseURL: URL?) -> String {
        """
        <!DOCTYPE html>
        <html>
        <head>
        <meta charset="utf-8">
        \(baseURL.map { "<base href=\"\(attribute($0.absoluteString))\">\n" } ?? "")\
        <meta http-equiv="Content-Security-Policy" content="\(contentSecurityPolicy)">
        <style>
        \(stylesheet)
        </style>
        </head>
        <body>
        <article id="\(contentElementID)">
        \(body)
        </article>
        </body>
        </html>
        """
    }

    /// The rendered markdown alone, without the page around it — what the pane swaps into
    /// `contentElementID` when the document is edited.
    static func body(markdown: String) -> String {
        _ = extensionsRegistered
        guard let parser = cmark_parser_new(options) else { return "" }
        defer { cmark_parser_free(parser) }

        for name in extensionNames {
            if let syntaxExtension = cmark_find_syntax_extension(name) {
                cmark_parser_attach_syntax_extension(parser, syntaxExtension)
            }
        }

        // Fed as raw UTF-8 bytes with an explicit length rather than via `withCString`, so a stray NUL
        // byte in the buffer truncates nothing — cmark takes a length precisely because it doesn't
        // require NUL-terminated input.
        var utf8 = Array(markdown.utf8)
        utf8.withUnsafeMutableBufferPointer { buffer in
            guard let base = buffer.baseAddress else { return }
            base.withMemoryRebound(to: CChar.self, capacity: buffer.count) { chars in
                cmark_parser_feed(parser, chars, buffer.count)
            }
        }

        guard let root = cmark_parser_finish(parser) else { return "" }
        defer { cmark_node_free(root) }
        guard let html = cmark_render_html(root, options, cmark_parser_get_syntax_extensions(parser)) else {
            return ""
        }
        defer { free(html) }
        return String(cString: html)
    }

    /// The page's security policy, and the reason raw HTML can be allowed through the parser at all.
    ///
    /// A README that uses `<details>`/`<summary>` or a raw `<img>` should render like it does on GitHub,
    /// which means passing raw HTML through (`CMARK_OPT_UNSAFE`) rather than having cmark blank it out.
    /// Safety then comes from two independent layers, the same pair GitHub uses: the `tagfilter`
    /// extension escapes the dangerous tags (`script`, `iframe`, `style`, `textarea`, …), and this policy
    /// makes script a dead letter even if a tag ever slipped past it — `script-src 'none'` kills inline
    /// handlers and `javascript:` URLs too.
    ///
    /// `default-src 'none'` also means the page can't *talk*: no `connect-src`, no frames, no fonts. So
    /// even a document that could somehow read a local file through an `<img>` has nowhere to send it.
    ///
    /// The one deliberate hole is `img-src … https:`, which does let a remote `<img>` reveal that the
    /// file was previewed (GitHub proxies images through camo for exactly that reason). It stays because
    /// a README's build badges are remote images and a preview that renders them as broken boxes isn't
    /// the preview anyone wants. A URL is all it can leak — there's no script to attach anything to it.
    ///
    /// Navigation is *not* covered by any of this: `default-src` governs neither where a page may go nor
    /// `form-action`, and `tagfilter` doesn't strip `<meta http-equiv="refresh">`. That's the navigation
    /// delegate's job — see `MarkdownPreviewLink.route`, which denies by default.
    ///
    /// The pane's own scripting is unaffected: it runs in `WKContentWorld.defaultClient`, a client world
    /// exempt from the page's policy.
    /// `base-uri` and `form-action` are named explicitly because neither falls back to `default-src`:
    /// without them a document could retarget every relative image by writing its own `<base>`, or post
    /// a form off-machine. `base-uri` is the app's own scheme rather than `'none'`, since the page's
    /// `<base href>` — the thing that makes local images resolve at all — is itself governed by it.
    static let contentSecurityPolicy = [
        "default-src 'none'",
        "img-src \(MarkdownPreviewResources.scheme): data: https:",
        "style-src 'unsafe-inline'",
        "script-src 'none'",
        "base-uri \(MarkdownPreviewResources.scheme):",
        "form-action 'none'"
    ].joined(separator: "; ")

    /// `CMARK_OPT_UNSAFE` — raw HTML passes through; see `contentSecurityPolicy` for why that's safe.
    /// `CMARK_OPT_FOOTNOTES` — GitHub's `[^1]` footnotes.
    /// `CMARK_OPT_GITHUB_PRE_LANG` — fenced blocks carry their language as `<pre lang="swift">`, which
    /// the stylesheet doesn't need but a future syntax-highlighting pass would.
    private static let options = CMARK_OPT_UNSAFE | CMARK_OPT_FOOTNOTES | CMARK_OPT_GITHUB_PRE_LANG

    /// The GFM extensions, by cmark's own registry names. `tagfilter` is load-bearing security (see
    /// `contentSecurityPolicy`), not a formatting nicety.
    private static let extensionNames = ["table", "strikethrough", "autolink", "tagfilter", "tasklist"]

    /// cmark's extension registry is process-global and must be populated before any extension can be
    /// looked up by name. A `static let` gives that exactly-once semantics without a lock.
    private static let extensionsRegistered: Void = cmark_gfm_core_extensions_ensure_registered()

    /// Escapes `value` for use inside a double-quoted HTML attribute. Only reached for URLs the app
    /// builds itself, but a path containing a quote would otherwise break out of the `<base href>`.
    static func attribute(_ value: String) -> String {
        value
            .replacingOccurrences(of: "&", with: "&amp;")
            .replacingOccurrences(of: "\"", with: "&quot;")
            .replacingOccurrences(of: "<", with: "&lt;")
            .replacingOccurrences(of: ">", with: "&gt;")
    }

    /// The page's background, as 8-bit components. The web view is given the *same* colour for the strip
    /// it paints outside the document (the bounce area, and the moment before first paint), so the two
    /// are stated once here rather than as a hex literal in the stylesheet and a matching `NSColor` in
    /// the pane, which could drift.
    static let pageBackground = (red: 0x1E, green: 0x1E, blue: 0x1E)

    /// GitHub-flavored dark styling on the editor's `#1E1E1E`, so the preview reads as one surface with
    /// the editor beside it rather than a separate page. Fixed dark in both OS appearances, matching the
    /// editor's fixed `darkPlus` theme — the same choice the MarkdownUI preview made by forcing
    /// `colorScheme` to `.dark`.
    ///
    /// `-webkit-user-select: text` everywhere is the whole point of f-206: one document, so a drag
    /// selects across paragraphs, headings, list items, table cells, and code blocks, ⌘A takes the lot,
    /// and the copy lands on the pasteboard as `public.html` — which is what makes a paste into another
    /// editor keep its formatting.
    static let stylesheet = """
    :root { color-scheme: dark; }
    html { -webkit-text-size-adjust: 100%; }
    body {
      margin: 0;
      padding: 16px;
      background: rgb(\(pageBackground.red), \(pageBackground.green), \(pageBackground.blue));
      color: #fbfbfc;
      font: 16px/1.55 -apple-system, BlinkMacSystemFont, "SF Pro Text", "Helvetica Neue", sans-serif;
      -webkit-user-select: text;
      overflow-wrap: break-word;
    }
    a { color: #4493f8; text-decoration: none; }
    a:hover { text-decoration: underline; }
    h1, h2, h3, h4, h5, h6 { margin: 24px 0 16px; font-weight: 600; line-height: 1.25; }
    h1 { font-size: 2em; padding-bottom: .3em; border-bottom: 1px solid #3d444d; }
    h2 { font-size: 1.5em; padding-bottom: .3em; border-bottom: 1px solid #3d444d; }
    h3 { font-size: 1.25em; }
    h4 { font-size: 1em; }
    h5 { font-size: .875em; }
    h6 { font-size: .85em; color: #9198a1; }
    :is(h1, h2, h3, h4, h5, h6):first-child { margin-top: 0; }
    p, blockquote, ul, ol, dl, table, pre, details { margin: 0 0 16px; }
    ul, ol { padding-left: 2em; }
    li + li { margin-top: .25em; }
    li > ul, li > ol { margin: .25em 0 0; }
    /* Task-list items, matched structurally: cmark emits a bare `<li><input type="checkbox">` with no
       class — the `task-list-item` class GitHub's pages carry is added by GitHub's own pipeline, not by
       the renderer. Pinned by `testRendersTaskLists`. */
    li:has(> input[type="checkbox"]) { list-style: none; }
    li > input[type="checkbox"] { margin: 0 .4em .25em -1.4em; }
    blockquote {
      padding: 0 1em;
      color: #9198a1;
      border-left: .25em solid #3d444d;
    }
    hr { height: .25em; margin: 24px 0; background: #3d444d; border: 0; }
    code, tt {
      padding: .2em .4em;
      margin: 0;
      font-size: 85%;
      background: #656c7633;
      border-radius: 6px;
      font-family: ui-monospace, SFMono-Regular, "SF Mono", Menlo, monospace;
    }
    pre {
      padding: 16px;
      overflow: auto;
      font-size: 85%;
      line-height: 1.45;
      background: #151b23;
      border: 1px solid #3d444d;
      border-radius: 6px;
    }
    pre > code { padding: 0; margin: 0; font-size: 100%; background: transparent; border-radius: 0; }
    table { border-spacing: 0; border-collapse: collapse; display: block; width: max-content;
            max-width: 100%; overflow: auto; }
    th, td { padding: 6px 13px; border: 1px solid #3d444d; }
    th { font-weight: 600; }
    tr:nth-child(2n) { background: #151b23; }
    img { max-width: 100%; box-sizing: border-box; background: transparent; }
    summary { cursor: default; font-weight: 600; }
    kbd {
      display: inline-block; padding: 3px 5px; font-size: 11px; line-height: 10px;
      color: #f0f6fc; background: #212830; border: 1px solid #3d444d; border-radius: 6px;
    }
    .footnotes { font-size: .85em; color: #9198a1; border-top: 1px solid #3d444d; padding-top: 16px; }
    """
}
