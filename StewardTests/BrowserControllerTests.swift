import XCTest
@testable import Steward

/// Unit tests for `BrowserController.normalizedURL` (card-#131) — the pure address-bar-to-URL
/// normalization behind the in-column web browser. No web view involved.
///
/// `@MainActor` to match `BrowserController`'s main-actor isolation (its static members inherit it).
@MainActor
final class BrowserControllerTests: XCTestCase {
    /// A full http URL is loaded as-is.
    func testKeepsExplicitHTTPScheme() {
        XCTAssertEqual(BrowserController.normalizedURL(from: "http://localhost:3000")?.absoluteString,
                       "http://localhost:3000")
    }

    /// An https URL keeps its scheme.
    func testKeepsExplicitHTTPSScheme() {
        XCTAssertEqual(BrowserController.normalizedURL(from: "https://example.com")?.absoluteString,
                       "https://example.com")
    }

    /// A schemeless host:port — the common `localhost:3000` a user types — gets an http:// prefix
    /// rather than being misparsed as a `localhost:` scheme.
    func testPrependsSchemeForHostPort() {
        let url = BrowserController.normalizedURL(from: "localhost:3000")
        XCTAssertEqual(url?.scheme, "http")
        XCTAssertEqual(url?.host, "localhost")
        XCTAssertEqual(url?.port, 3000)
    }

    /// A bare hostname gets an http:// prefix.
    func testPrependsSchemeForBareHost() {
        XCTAssertEqual(BrowserController.normalizedURL(from: "example.com")?.absoluteString,
                       "http://example.com")
    }

    /// Surrounding whitespace is trimmed before normalizing.
    func testTrimsWhitespace() {
        XCTAssertEqual(BrowserController.normalizedURL(from: "  http://localhost:3000  ")?.absoluteString,
                       "http://localhost:3000")
    }

    /// Empty or whitespace-only input has nothing to load.
    func testEmptyInputReturnsNil() {
        XCTAssertNil(BrowserController.normalizedURL(from: ""))
        XCTAssertNil(BrowserController.normalizedURL(from: "   "))
    }

    /// A scheme with no host (nothing to actually load) is rejected.
    func testSchemeWithoutHostReturnsNil() {
        XCTAssertNil(BrowserController.normalizedURL(from: "http://"))
    }

    /// A schemeless URL whose query contains `://` is still prefixed — the `://` is in the query, not
    /// a leading scheme, so it mustn't be mistaken for an already-schemed address.
    func testPrependsSchemeWhenColonSlashSlashIsInQuery() {
        let url = BrowserController.normalizedURL(from: "example.com/r?u=http://x")
        XCTAssertEqual(url?.scheme, "http")
        XCTAssertEqual(url?.host, "example.com")
    }

    /// `loadInitialIfNeeded` loads only once — the invariant behind the retained web view that keeps
    /// re-selecting the Browser tab from reloading the page.
    func testLoadInitialIfNeededIsIdempotent() {
        let controller = BrowserController()
        XCTAssertFalse(controller.hasLoadedInitial)
        controller.loadInitialIfNeeded()
        XCTAssertTrue(controller.hasLoadedInitial)
        controller.loadInitialIfNeeded()
        XCTAssertTrue(controller.hasLoadedInitial, "the guard stays set, so no second load fires")
    }

    /// The default URL normalizes to itself — the browser's opening page is loadable.
    func testDefaultURLIsLoadable() {
        XCTAssertNotNil(BrowserController.normalizedURL(from: BrowserController.defaultURL))
    }

    // MARK: - User Agent presets (card-#131)

    /// "Default" is first (the reset entry) and clears the override.
    func testUserAgentDefaultIsFirstAndNil() {
        XCTAssertEqual(UserAgentPreset.all.first, .default)
        XCTAssertNil(UserAgentPreset.default.userAgent)
    }

    /// Every non-default preset carries a non-empty UA string, and names are unique (they're the menu's
    /// identity and checkmark key).
    func testUserAgentPresetsAreValid() {
        for preset in UserAgentPreset.all where preset != .default {
            XCTAssertFalse(preset.userAgent?.isEmpty ?? true, "\(preset.name) has an empty UA")
        }
        let names = UserAgentPreset.all.map(\.name)
        XCTAssertEqual(names.count, Set(names).count, "preset names must be unique")
    }

    // MARK: - Device viewports (card-#131)

    /// "Full Width" is first and clears the size constraint.
    func testViewportFullIsFirstAndNil() {
        XCTAssertEqual(DeviceViewport.all.first, .full)
        XCTAssertNil(DeviceViewport.full.size)
    }

    /// `preset(for:)` maps a device's exact size back to it, so the menu checkmarks the active device.
    func testViewportPresetMatchesKnownSize() {
        let iPhone15 = DeviceViewport.all.first { $0.name == "iPhone 15" }
        XCTAssertNotNil(iPhone15?.size)
        XCTAssertEqual(DeviceViewport.preset(for: iPhone15?.size), iPhone15)
    }

    /// A free-resized size that matches no device maps to nil, so the menu shows no device checkmark
    /// (the label falls back to "W × H").
    func testViewportPresetNilForCustomSize() {
        XCTAssertNil(DeviceViewport.preset(for: CGSize(width: 501, height: 733)))
    }

    /// `nil` (no constraint) resolves to the Full Width entry.
    func testViewportPresetNilSizeIsFull() {
        XCTAssertEqual(DeviceViewport.preset(for: nil), .full)
    }
}
