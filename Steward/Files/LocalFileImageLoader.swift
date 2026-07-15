import CoreGraphics
import Foundation
import ImageIO
import MarkdownUI
import NetworkImage
import SwiftUI

/// Loads `file://` images for the markdown preview, delegating every other scheme to the stock network
/// loader.
///
/// Needed because MarkdownUI's `DefaultImageProvider` fetches through `NetworkImage`, whose
/// `DefaultNetworkImageLoader` ends every load with an HTTP-only check:
///
/// ```swift
/// guard let statusCode = (response as? HTTPURLResponse)?.statusCode, 200..<300 ~= statusCode
/// else { throw URLError(.badServerResponse) }
/// ```
///
/// A `file://` load through `URLSession` *succeeds* and hands back a plain `URLResponse`, so that cast
/// yields nil and the guard throws. `DefaultImageProvider` renders a failure as a zero-size
/// `Color.clear`, so every local image came out invisible — no broken-image glyph, no gap, nothing to
/// suggest it had tried and failed. Local READMEs reference images relatively (`![](images/foo.png)`),
/// which resolve to `file://` URLs, so in practice *every* image in a repo README was silently blank
/// (f-181).
///
/// Installed via `.networkImageLoader(_:)` — NetworkImage's public seam — rather than by patching the
/// dependency, so MarkdownUI's stock provider keeps its sizing (`ResizeToFit`), decoding, and caching
/// and only the byte-fetch changes.
///
/// Deliberately does no caching of its own. `NetworkImageModel` skips a reload while its source URL is
/// unchanged, which covers the common case, though not unconditionally — `BlockSequence` identifies
/// blocks by index and content, so inserting or deleting a block above an image gives it a fresh model
/// that re-reads from disk. That's an acceptable cost for a local read that stays off the main actor,
/// and staying uncached means an image edited on disk shows its new content rather than a stale copy.
final class LocalFileImageLoader: NetworkImageLoader {
    private let remote: any NetworkImageLoader

    /// - Parameter remote: Loader for non-`file://` URLs. Defaults to NetworkImage's shared loader, so
    ///   remote images keep their stock caching; injectable for tests.
    init(remote: any NetworkImageLoader = .default) {
        self.remote = remote
    }

    func image(from url: URL) async throws -> CGImage {
        guard url.isFileURL else {
            return try await self.remote.image(from: url)
        }
        // The blocking read and decode run here rather than in a detached task: this method is
        // `nonisolated async`, so it already runs on the generic executor (SE-0338) even though
        // `NetworkImageModel` calls it from the main actor. Detaching would move the work nowhere new
        // and would only cost cancellation. (That rests on the target not enabling SE-0461's
        // `NonisolatedNonsendingByDefault`, which would instead run this on the caller's actor and put
        // the read on the main thread.)
        //
        // The checks don't interrupt a read in flight — there's no suspension point inside
        // `Data(contentsOf:)`. They skip a read that hasn't started yet (cancelled while queued) and,
        // after one that has, skip the decode. `NetworkImage` drives this from `.task(id: source)`, so
        // cancellation does arrive when the pane or the source URL goes away.
        try Task.checkCancellation()
        let data = try Data(contentsOf: url)
        try Task.checkCancellation()
        guard
            let source = CGImageSourceCreateWithData(data as CFData, nil),
            let image = CGImageSourceCreateImageAtIndex(
                source, 0, [kCGImageSourceShouldCache: true] as CFDictionary
            )
        else {
            throw URLError(.cannotDecodeContentData)
        }
        return image
    }
}

/// Loads `file://` images that sit *within a line of text*, via the same `LocalFileImageLoader`.
///
/// A second seam is needed because MarkdownUI routes images down two different paths. A paragraph
/// holding nothing but images renders through `ImageProvider` (which honours the `.networkImageLoader`
/// above), but as soon as a paragraph mixes an image with any non-empty text, `ImageFlow.init?` bails
/// and it renders through `InlineText` → `InlineImageProvider` instead. `DefaultInlineImageProvider`
/// hardcodes `DefaultNetworkImageLoader.shared` and ignores the environment loader, so those images
/// would keep hitting the HTTP-only guard and failing — and `InlineText` swallows the error
/// (`(try? await loadInlineImages()) ?? [:]`), so they'd vanish just as silently.
///
/// This is not a corner case — `See the ![icon](icon.png) here.` takes the inline path, and a plain
/// inline image like that does render once the loader reaches it.
///
/// A *linked* inline image (`[![CI](ci.svg)](…)` amid text) is a different story, and no provider can
/// help it: `TextInlineRenderer` only calls `renderImage` for a top-level `.image` node, so a `.link`
/// wrapping an image falls through to `AttributedStringInlineRenderer.renderImage`, which is an empty
/// function — "AttributedString does not support images". The image is fetched and then dropped on the
/// floor. That's an upstream limitation, left alone rather than forked; a one-line badge row
/// (`[![CI](ci.svg)](…) [![License](l.svg)](…)`) therefore stays blank, while the same badges on
/// separate lines render, since soft breaks let `ImageFlow` take the block path instead.
///
/// One more upstream sharp edge worth knowing: `InlineText.loadInlineImages` runs a
/// `withThrowingTaskGroup` and rethrows, so a *single* unloadable inline image blanks **every** inline
/// image in that paragraph, not just itself.
struct LocalFileInlineImageProvider: InlineImageProvider {
    let loader: any NetworkImageLoader

    func image(with url: URL, label: String) async throws -> Image {
        try await Image(self.loader.image(from: url), scale: 1, label: Text(label))
    }
}
