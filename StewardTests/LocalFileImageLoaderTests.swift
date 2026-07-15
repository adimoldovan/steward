import XCTest
import CoreGraphics
import ImageIO
import NetworkImage
@testable import Steward

/// Unit tests for `LocalFileImageLoader` (f-181): the markdown preview's image loader, which exists
/// because NetworkImage's stock loader rejects any response that isn't a 2xx `HTTPURLResponse` — so
/// `file://` images (what a README's relative `![](images/foo.png)` resolves to) silently rendered blank.
///
/// These cover the loader's decision — read local files itself, hand everything else to the remote
/// loader — headlessly. The MarkdownUI render surface that installs it stays out of scope, as in
/// `MarkdownPreviewTests`.
final class LocalFileImageLoaderTests: XCTestCase {
    private var scratch = URL(fileURLWithPath: "/dev/null")

    override func setUpWithError() throws {
        try super.setUpWithError()
        scratch = URL(fileURLWithPath: NSTemporaryDirectory())
            .appendingPathComponent("LocalFileImageLoaderTests-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: scratch, withIntermediateDirectories: true)
    }

    override func tearDownWithError() throws {
        try? FileManager.default.removeItem(at: scratch)
        try super.tearDownWithError()
    }

    // MARK: - Local files

    /// The regression this fixes: a `file://` URL must decode to an image. Before the fix this path
    /// threw `URLError(.badServerResponse)` — a file load yields a plain `URLResponse`, which the stock
    /// loader's `as? HTTPURLResponse` cast rejects.
    func testLoadsImageFromFileURL() async throws {
        let url = try writePNG(width: 7, height: 3, named: "icon.png")

        let image = try await LocalFileImageLoader(remote: UnusedRemoteLoader()).image(from: url)

        XCTAssertEqual(image.width, 7)
        XCTAssertEqual(image.height, 3)
    }

    /// A local image must not touch the remote loader — that round trip is exactly what used to fail.
    func testFileURLNeverReachesRemoteLoader() async throws {
        let url = try writePNG(width: 2, height: 2, named: "icon.png")
        let remote = RecordingRemoteLoader()

        _ = try await LocalFileImageLoader(remote: remote).image(from: url)

        let requested = await remote.requestedURLs
        XCTAssertTrue(requested.isEmpty)
    }

    /// A path resolved from a relative reference that points nowhere must surface as a thrown error
    /// (which the provider renders as nothing), not a hang or a crash.
    func testMissingFileThrows() async throws {
        let missing = scratch.appendingPathComponent("does-not-exist.png")

        do {
            _ = try await LocalFileImageLoader(remote: UnusedRemoteLoader()).image(from: missing)
            XCTFail("Expected a throw for a missing file")
        } catch {}
    }

    /// A file that exists but isn't decodable image data must throw rather than return a bogus image.
    func testUndecodableFileThrows() async throws {
        let url = scratch.appendingPathComponent("not-an-image.png")
        try Data("this is not a png".utf8).write(to: url)

        do {
            _ = try await LocalFileImageLoader(remote: UnusedRemoteLoader()).image(from: url)
            XCTFail("Expected a throw for undecodable data")
        } catch {
            XCTAssertEqual((error as? URLError)?.code, .cannotDecodeContentData)
        }
    }

    // MARK: - Remote delegation

    /// Remote images are the case that already worked; they must keep going through the stock loader
    /// (which brings its caching) rather than being handled here.
    func testRemoteURLIsDelegated() async throws {
        let remote = RecordingRemoteLoader(stub: try makeCGImage(width: 5, height: 5))
        let url = try XCTUnwrap(URL(string: "https://example.com/image.png"))

        let image = try await LocalFileImageLoader(remote: remote).image(from: url)

        let requested = await remote.requestedURLs
        XCTAssertEqual(requested, [url])
        XCTAssertEqual(image.width, 5)
    }

    /// An error from the remote loader must propagate, not be swallowed into a placeholder.
    func testRemoteFailurePropagates() async throws {
        let url = try XCTUnwrap(URL(string: "https://example.com/missing.png"))

        do {
            _ = try await LocalFileImageLoader(remote: RecordingRemoteLoader()).image(from: url)
            XCTFail("Expected the remote loader's error to propagate")
        } catch {
            XCTAssertEqual((error as? URLError)?.code, .badServerResponse)
        }
    }

    // MARK: - Cancellation

    /// A load cancelled before it starts must throw rather than read and decode anyway. Deterministic:
    /// the task waits for its own cancellation before calling in, so the loader's first check always
    /// sees it — no sleeps, no races.
    func testCancelledLoadThrowsBeforeReading() async throws {
        let url = try writePNG(width: 2, height: 2, named: "cancelled.png")
        let loader = LocalFileImageLoader(remote: UnusedRemoteLoader())

        let task = Task<CGImage, Error> {
            while !Task.isCancelled {
                await Task.yield()
            }
            return try await loader.image(from: url)
        }
        task.cancel()

        do {
            _ = try await task.value
            XCTFail("Expected a cancelled load to throw")
        } catch {
            XCTAssertTrue(error is CancellationError)
        }
    }

    // MARK: - Inline images

    /// The inline path (an image mixed with text in one paragraph, or a one-line badge row) goes through
    /// `InlineImageProvider`, which ignores the network loader — so it needs its own seam. Covers the gap
    /// the block-level loader alone left open.
    func testInlineProviderLoadsFileURL() async throws {
        let url = try writePNG(width: 4, height: 4, named: "inline.png")
        let provider = LocalFileInlineImageProvider(loader: LocalFileImageLoader(remote: UnusedRemoteLoader()))

        _ = try await provider.image(with: url, label: "alt text")
    }

    /// A failed inline load must throw. `InlineText` swallows the error into a blank, so this assertion
    /// is the only place the failure is observable.
    func testInlineProviderThrowsForMissingFile() async throws {
        let provider = LocalFileInlineImageProvider(loader: LocalFileImageLoader(remote: UnusedRemoteLoader()))

        do {
            _ = try await provider.image(with: scratch.appendingPathComponent("nope.png"), label: "x")
            XCTFail("Expected a throw for a missing inline image")
        } catch {}
    }

    /// The inline provider must route remote URLs through the same loader, and so to the remote loader.
    func testInlineProviderDelegatesRemoteURL() async throws {
        let remote = RecordingRemoteLoader(stub: try makeCGImage(width: 3, height: 3))
        let provider = LocalFileInlineImageProvider(loader: LocalFileImageLoader(remote: remote))
        let url = try XCTUnwrap(URL(string: "https://example.com/badge.svg"))

        _ = try await provider.image(with: url, label: "badge")

        let requested = await remote.requestedURLs
        XCTAssertEqual(requested, [url])
    }

    // MARK: - Helpers

    private func writePNG(width: Int, height: Int, named name: String) throws -> URL {
        let url = scratch.appendingPathComponent(name)
        let image = try makeCGImage(width: width, height: height)
        let destination = try XCTUnwrap(
            CGImageDestinationCreateWithURL(url as CFURL, "public.png" as CFString, 1, nil)
        )
        CGImageDestinationAddImage(destination, image, nil)
        XCTAssertTrue(CGImageDestinationFinalize(destination))
        return url
    }

    private func makeCGImage(width: Int, height: Int) throws -> CGImage {
        let context = try XCTUnwrap(
            CGContext(
                data: nil,
                width: width,
                height: height,
                bitsPerComponent: 8,
                bytesPerRow: 0,
                space: CGColorSpaceCreateDeviceRGB(),
                bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
            )
        )
        context.setFillColor(CGColor(red: 0.2, green: 0.4, blue: 0.8, alpha: 1))
        context.fill(CGRect(x: 0, y: 0, width: width, height: height))
        return try XCTUnwrap(context.makeImage())
    }
}

/// Records what it was asked for, and fails like the stock loader does on a bad response unless stubbed.
private actor RecordingRemoteLoader: NetworkImageLoader {
    private(set) var requestedURLs: [URL] = []
    private let stub: CGImage?

    init(stub: CGImage? = nil) {
        self.stub = stub
    }

    func image(from url: URL) async throws -> CGImage {
        requestedURLs.append(url)
        guard let stub else { throw URLError(.badServerResponse) }
        return stub
    }
}

/// Asserts it is never consulted — used where reaching the network would itself be the bug.
private actor UnusedRemoteLoader: NetworkImageLoader {
    func image(from url: URL) async throws -> CGImage {
        XCTFail("Remote loader must not be consulted for \(url)")
        throw URLError(.unsupportedURL)
    }
}
