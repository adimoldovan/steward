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

    /// `updateDefaultURLIfUnloaded` repoints the address before the first load (a per-workspace URL
    /// configured before the Browser tab is opened, f-138), so the pending initial load uses it.
    func testUpdateDefaultURLBeforeInitialLoadTakesEffect() {
        let controller = BrowserController(defaultURL: "about:blank")
        controller.updateDefaultURLIfUnloaded("http://localhost:3000")
        XCTAssertEqual(controller.urlString, "http://localhost:3000")
    }

    /// Once the browser has loaded, `updateDefaultURLIfUnloaded` is a no-op — a later settings change
    /// must not yank the user off whatever page they navigated to (the retained-web-view model).
    func testUpdateDefaultURLAfterInitialLoadIsIgnored() {
        let controller = BrowserController(defaultURL: "about:blank")
        controller.loadInitialIfNeeded()
        controller.updateDefaultURLIfUnloaded("http://localhost:3000")
        XCTAssertEqual(controller.urlString, "about:blank", "an already-loaded browser keeps its address")
    }

    /// The default URL normalizes to itself — the browser's opening page is loadable.
    func testDefaultURLIsLoadable() {
        XCTAssertNotNil(BrowserController.normalizedURL(from: BrowserController.defaultURL))
    }

    /// `about:blank` (the default, f-138) is a schemed but host-less URL — it must be accepted as-is,
    /// not prefixed with `http://` and then rejected for having no host.
    func testAboutBlankIsAcceptedVerbatim() {
        let url = BrowserController.normalizedURL(from: "about:blank")
        XCTAssertEqual(url?.absoluteString, "about:blank")
        XCTAssertEqual(url?.scheme, "about")
    }

    /// The `about:` handling ignores surrounding whitespace and scheme case, like the other paths.
    func testAboutSchemeTrimmedAndCaseInsensitive() {
        XCTAssertEqual(BrowserController.normalizedURL(from: "  about:blank ")?.absoluteString, "about:blank")
        XCTAssertEqual(BrowserController.normalizedURL(from: "ABOUT:blank")?.scheme?.lowercased(), "about")
    }

    // MARK: - Default URL setting validation (f-141)

    /// A blank (or whitespace-only) setting is valid — it falls back to about:blank, so the settings
    /// sheet mustn't flag an emptied field.
    func testBlankDefaultURLSettingIsValid() {
        XCTAssertTrue(BrowserController.isValidDefaultURLSetting(""))
        XCTAssertTrue(BrowserController.isValidDefaultURLSetting("   "))
    }

    /// A normalizable address (bare host, host:port, or about:blank) is a valid setting.
    func testLoadableDefaultURLSettingsAreValid() {
        XCTAssertTrue(BrowserController.isValidDefaultURLSetting("http://localhost:3000"))
        XCTAssertTrue(BrowserController.isValidDefaultURLSetting("localhost:3000"))
        XCTAssertTrue(BrowserController.isValidDefaultURLSetting("example.com"))
        XCTAssertTrue(BrowserController.isValidDefaultURLSetting("about:blank"))
    }

    /// A non-blank value that `normalizedURL` rejects — the silent-blank case the validation guards
    /// against (f-141) — is flagged as invalid.
    func testUnloadableDefaultURLSettingIsInvalid() {
        XCTAssertFalse(BrowserController.isValidDefaultURLSetting("foo bar"))
        XCTAssertFalse(BrowserController.isValidDefaultURLSetting("http://"))
    }

    /// A whitespace-surrounded valid value is accepted — locking the trim invariant the settings sheet
    /// relies on, since validation (`isValidDefaultURLSetting`) and persistence (`trimmedBrowserURL`)
    /// must agree on trimming for the validate-vs-save contract to hold.
    func testSurroundingWhitespaceDefaultURLSettingIsValid() {
        XCTAssertTrue(BrowserController.isValidDefaultURLSetting("  example.com  "))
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
