import Foundation
import UniformTypeIdentifiers
import WebKit

/// How the markdown preview's web view reaches local files — the images a README references (f-206).
///
/// A custom URL scheme rather than plain `file://` URLs, because `WKWebView` refuses to load `file:`
/// subresources of a page loaded with `loadHTMLString`, and the usual escape hatch
/// (`loadFileURL(_:allowingReadAccessTo:)`) would mean writing the generated page to a temp file *and*
/// granting the web view read access to a directory containing both it and the repo — in practice, the
/// whole disk. Serving through a scheme handler instead keeps the grant at zero: the page can reach
/// exactly the files this handler chooses to hand it, and nothing else.
enum MarkdownPreviewResources {
    /// The scheme local resources are served under. Must not be one WebKit already handles (`file`,
    /// `http`, …) or `WKWebViewConfiguration.setURLSchemeHandler` raises.
    static let scheme = "steward-markdown"

    /// The URL the web view should request to get the file at `fileURL`: the file's path, under our
    /// scheme, with an empty host. Nil for anything that isn't a file URL.
    static func resourceURL(for fileURL: URL) -> URL? {
        guard fileURL.isFileURL else { return nil }
        var components = URLComponents()
        components.scheme = scheme
        components.host = ""
        components.path = fileURL.standardizedFileURL.path
        return components.url
    }

    /// The file a request under our scheme refers to — the inverse of `resourceURL(for:)`. Nil unless the
    /// scheme matches, the path is absolute, and the result lies inside `root`.
    ///
    /// The confinement is the point: without it `![](../../../../etc/passwd)` in any README would be read
    /// off disk and handed to the page. There's no way to *send* it anywhere today (`script-src 'none'`,
    /// no CORS), so this is the layer that keeps a regression in the policy or the tag filter from
    /// becoming a file-disclosure bug — and it costs one comparison.
    static func fileURL(for resourceURL: URL, confinedTo root: URL) -> URL? {
        guard resourceURL.scheme == scheme else { return nil }
        let path = resourceURL.path
        guard path.hasPrefix("/") else { return nil }
        let fileURL = URL(fileURLWithPath: path)
        guard isContained(fileURL, in: root) else { return nil }
        return fileURL
    }

    /// Whether `url` is `root` or something beneath it.
    ///
    /// Compares *path components* rather than string prefixes, so a sibling named like the root
    /// (`/repo-backup` against `/repo`) isn't mistaken for a descendant, and resolves symlinks on both
    /// sides first, so neither a symlinked root (macOS's `/tmp` → `/private/tmp`) reads as an escape nor a
    /// symlink inside the root reads as containment.
    static func isContained(_ url: URL, in root: URL) -> Bool {
        let rootComponents = root.resolvingSymlinksInPath().standardizedFileURL.pathComponents
        let urlComponents = url.resolvingSymlinksInPath().standardizedFileURL.pathComponents
        guard urlComponents.count >= rootComponents.count else { return false }
        return Array(urlComponents.prefix(rootComponents.count)) == rootComponents
    }

    /// The `<base href>` for a document at `documentURL`: its containing *directory*, under our scheme,
    /// with the trailing slash that makes relative references resolve as siblings of the document rather
    /// than of its parent (RFC 3986 drops the last path segment of a base that lacks one).
    static func baseURL(forDocumentAt documentURL: URL) -> URL? {
        resourceURL(for: documentURL.deletingLastPathComponent())
            .map { $0.appendingPathComponent("") }
    }
}

/// Serves the local files a rendered markdown document references (see `MarkdownPreviewResources`).
///
/// Reads synchronously on the main thread, which is the right trade here: these are local files fetched
/// from a local disk, and the alternative is hopping a non-`Sendable` `WKURLSchemeTask` across actors for
/// a read measured in milliseconds. What keeps that true is the pair of guards below — the request must
/// name a file inside the workspace, and one under `maximumResourceBytes`. Note the cap bounds a single
/// request; a document with many large images still pays for each in turn.
final class MarkdownResourceSchemeHandler: NSObject, WKURLSchemeHandler {
    /// The workspace root. Nothing outside it is served; see `MarkdownPreviewResources.fileURL(for:confinedTo:)`.
    private let root: URL
    /// The largest file this handler will serve. Injectable only so a test can set a cap it can write
    /// past without putting a huge file on disk.
    private let maximumBytes: Int

    /// The default cap. Images in a repo are kilobytes and this is generous for a screen recording, but
    /// it's what stops `<img src="build/artifacts.tar">` from stalling the main thread for the length of
    /// a multi-gigabyte read and materialising the whole thing in memory before a byte reaches WebKit.
    static let maximumResourceBytes = 16 * 1024 * 1024

    init(root: URL, maximumBytes: Int = MarkdownResourceSchemeHandler.maximumResourceBytes) {
        self.root = root
        self.maximumBytes = maximumBytes
    }

    func webView(_ webView: WKWebView, start task: WKURLSchemeTask) {
        guard let url = task.request.url,
              let fileURL = MarkdownPreviewResources.fileURL(for: url, confinedTo: root),
              let data = read(fileURL) else {
            task.didFailWithError(URLError(.fileDoesNotExist))
            return
        }
        let mimeType = UTType(filenameExtension: fileURL.pathExtension)?.preferredMIMEType
        let response = URLResponse(
            url: url,
            mimeType: mimeType ?? "application/octet-stream",
            expectedContentLength: data.count,
            textEncodingName: nil
        )
        task.didReceive(response)
        task.didReceive(data)
        task.didFinish()
    }

    /// Nothing to cancel: `start` completes the task before it returns.
    func webView(_ webView: WKWebView, stop task: WKURLSchemeTask) {}

    /// The file's bytes, or nil if there aren't more than `maximumBytes` of them to read.
    ///
    /// Reads one byte past the cap and rejects on that, rather than checking the size first and then
    /// reading: a stat'd size is a claim about the past, and the point of the cap is that no more than
    /// this ever lands in memory — or holds the main thread. A `FileHandle` also refuses a directory,
    /// which is the shape of every request for something that isn't a file (the page's own base URL is
    /// one).
    private func read(_ fileURL: URL) -> Data? {
        guard let handle = try? FileHandle(forReadingFrom: fileURL) else { return nil }
        defer { try? handle.close() }
        guard let data = try? handle.read(upToCount: maximumBytes + 1) else { return nil }
        return data.count > maximumBytes ? nil : data
    }
}

/// What clicking a link in the rendered preview should do (f-206).
///
/// Pure, and split out from the navigation delegate that acts on it, so the policy is unit-tested rather
/// than only reachable by clicking around in a running app.
enum MarkdownPreviewLink: Equatable {
    /// Let the web view proceed: an anchor within the document, or the pane's own page load.
    case allow
    /// A web (or `mailto:`, or other externally-handled) link: hand it to the system's default handler.
    case external(URL)
    /// A link to another file in the project: open it as a file tab, the way the browser would.
    case openFile(URL)
    /// Anything else — refuse the navigation rather than let the preview navigate away from the document
    /// it exists to render.
    case ignore

    /// Classifies a navigation `url` requested from a page whose base is `baseURL` (the document's
    /// directory, under `MarkdownPreviewResources.scheme`), for a workspace rooted at `root`.
    ///
    /// Relative links arrive already resolved against that base, so a link to a sibling file is
    /// indistinguishable from an absolute one by the time it gets here — which is what makes
    /// `../docs/other.md` and `#heading` both fall out of the same three checks.
    ///
    /// Who asked for a navigation, which is what decides whether it happens at all.
    enum Navigation: Equatable {
        /// The reader clicked a link.
        case click
        /// The page load the pane itself just issued.
        case paneLoad
        /// Anything else — which, in a page whose only other actor is the document, means the document.
        case document
    }

    /// **Default-deny.** Everything that isn't a click the reader made is refused unless it's the pane's
    /// own page load, because the ways a *document* can move a web view are not all script: `tagfilter`
    /// doesn't strip `<meta http-equiv="refresh">`, and CSP's `default-src` governs neither navigation
    /// nor `form-action`. Allowing those by default let a README replace the preview with a live remote
    /// page inside the app window — a phishing surface, and a pane that never renders again.
    ///
    /// `.paneLoad` is the caller's own bookkeeping rather than anything read off the URL, precisely
    /// because a document's `<meta http-equiv="refresh" content="0;url=./">` resolves to the very URL the
    /// pane loads itself: the two are indistinguishable by URL, and only the caller knows which it asked
    /// for. The URL is still checked against the base, so mistaken bookkeeping can't sanction a
    /// navigation somewhere else.
    static func route(
        _ url: URL,
        base baseURL: URL?,
        root: URL,
        navigation: Navigation
    ) -> MarkdownPreviewLink {
        guard navigation == .click else {
            guard navigation == .paneLoad else { return .ignore }
            // Unconditional: a nil base has nothing to match, so it refuses. Unreachable — the pane
            // previews files, and a file URL always has a base — and deliberately not special-cased,
            // since the caller classifies `.paneLoad` by this same comparison and two layers disagreeing
            // about a nil base is worse than either answer.
            return url.absoluteString == baseURL?.absoluteString ? .allow : .ignore
        }
        switch url.scheme?.lowercased() {
        case "http", "https", "mailto":
            return .external(url)
        case MarkdownPreviewResources.scheme:
            // A bare fragment resolves to the base itself plus a fragment; that's the in-page case, and
            // it must be checked before the file case — the base is a *directory*, so treating it as a
            // file to open would try to open the folder the document sits in.
            if url.fragment != nil, let base = baseURL?.absoluteString, strippingFragment(url) == base {
                return .allow
            }
            // A fragment on *another* file is dropped: the tab opens at the top of that file, since the
            // editor has no way to scroll to a heading anchor.
            let target = strippingFragment(url).flatMap(URL.init(string:)) ?? url
            guard let fileURL = MarkdownPreviewResources.fileURL(for: target, confinedTo: root) else {
                return .ignore
            }
            var isDirectory: ObjCBool = false
            guard FileManager.default.fileExists(atPath: fileURL.path, isDirectory: &isDirectory),
                  !isDirectory.boolValue else { return .ignore }
            return .openFile(fileURL)
        default:
            return .ignore
        }
    }

    private static func strippingFragment(_ url: URL) -> String? {
        var components = URLComponents(url: url, resolvingAgainstBaseURL: false)
        components?.fragment = nil
        return components?.url?.absoluteString
    }
}
