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

    // MARK: - Unparseable address feedback (f-170)

    /// Submitting an address that can't be normalized shows the error overlay instead of silently
    /// doing nothing, quotes what was typed, and offers no "Try Again" (the same text can only fail
    /// again). The typed text is left in the field so it can be corrected.
    func testSubmittingUnparseableAddressShowsError() {
        let controller = BrowserController()
        controller.urlString = "http://"
        controller.submitAddress()
        XCTAssertEqual(controller.loadError?.isRetryable, false)
        XCTAssertEqual(controller.loadError?.message.contains("http://"), true)
        XCTAssertEqual(controller.urlString, "http://")
    }

    /// A pasted blob is capped at 80 characters rather than filling the overlay with the whole thing.
    func testUnparseableAddressMessageIsTruncated() {
        let controller = BrowserController()
        controller.load(String(repeating: "x", count: 500) + " y")
        let message = controller.loadError?.message ?? ""
        XCTAssertTrue(message.contains(String(repeating: "x", count: 80) + "…"))
        XCTAssertFalse(message.contains(String(repeating: "x", count: 81)))
    }

    /// Interior whitespace is collapsed, so a multi-line paste stays one line in the overlay.
    func testUnparseableAddressMessageIsOneLine() {
        let controller = BrowserController()
        controller.load(" foo bar\n\tbaz ")
        XCTAssertEqual(controller.loadError?.message, "Steward can’t open “foo bar baz”.")
    }

    /// A blank address has nothing to complain about — submitting it shows no error, and clears one
    /// already standing (emptying the field is the natural way to back out of a rejected address).
    func testSubmittingBlankAddressClearsError() {
        let controller = BrowserController()
        controller.load("http://")
        XCTAssertNotNil(controller.loadError)
        controller.urlString = "   "
        controller.submitAddress()
        XCTAssertNil(controller.loadError)
    }

    /// A later valid load clears the address error, so the overlay doesn't linger over the new page.
    func testValidLoadClearsAddressError() {
        let controller = BrowserController()
        controller.load("http://")
        XCTAssertNotNil(controller.loadError)
        controller.load("about:blank")
        XCTAssertNil(controller.loadError)
    }

    /// Editing the address dismisses a rejected-address error (the pane calls this as the user types),
    /// so a typo doesn't leave a working page buried under the overlay.
    func testClearAddressErrorDismissesParseFailure() {
        let controller = BrowserController()
        controller.load("http://")
        controller.clearAddressError()
        XCTAssertNil(controller.loadError)
    }

    /// A navigation failure is retryable (a down dev server can come back), and — unlike a rejected
    /// address — survives editing the address bar, since nothing about it was the address's fault.
    func testNavigationFailureIsRetryableAndSurvivesAddressEdits() {
        let controller = BrowserController()
        controller.webView(
            controller.webView,
            didFail: nil,
            withError: NSError(domain: NSURLErrorDomain, code: NSURLErrorCannotConnectToHost)
        )
        XCTAssertEqual(controller.loadError?.isRetryable, true)
        controller.clearAddressError()
        XCTAssertNotNil(controller.loadError)
    }

    /// The toolbar's navigations move on from whatever address was rejected, so they take its error with
    /// them rather than leaving the overlay over a page the user just navigated to.
    func testToolbarNavigationsClearAddressError() {
        for navigate in [BrowserController.goBack, BrowserController.goForward, BrowserController.reloadOrStop] {
            let controller = BrowserController()
            controller.load("http://")
            XCTAssertNotNil(controller.loadError)
            navigate(controller)()
            XCTAssertNil(controller.loadError)
        }
    }

    /// The two failures are worded apart: nothing failed to *load* when the address never parsed.
    func testFailureTitlesDistinguishTheTwoKinds() {
        XCTAssertNotEqual(
            BrowserController.LoadFailure.navigation("boom").title,
            BrowserController.LoadFailure.address("boom").title
        )
    }

    /// Dismissing a rejected address puts the loaded page's own URL back in the field, so the bar stops
    /// advertising text that was never loaded.
    func testDismissingAddressErrorRestoresTheLoadedAddress() {
        let controller = BrowserController()
        controller.load("about:blank")
        let deadline = Date().addingTimeInterval(5)
        while controller.webView.url == nil && Date() < deadline {
            RunLoop.current.run(until: Date().addingTimeInterval(0.01))
        }
        XCTAssertNotNil(controller.webView.url, "the restore below is only meaningful once a page loaded")
        controller.urlString = "http://"
        controller.submitAddress()
        controller.dismissAddressError()
        XCTAssertEqual(controller.urlString, "about:blank")
    }

    /// A load that failed leaves the web view with no URL, so Dismiss falls back to the address that was
    /// requested — the one the uncovered "Try Again" needs — rather than wiping the field.
    func testDismissingAddressErrorRestoresTheRequestedAddressAfterAFailedLoad() throws {
        let controller = BrowserController()
        // A reserved-TLD host that can't resolve, so the load really fails and WebKit is left with no
        // committed URL — the state where the fallback, not `webView.url`, is what answers. (A blocked
        // port like 127.0.0.1:1 won't do: WebKit commits about:blank and reports the load cancelled.)
        controller.load("http://steward.invalid")
        let deadline = Date().addingTimeInterval(10)
        while controller.navigationError == nil && Date() < deadline {
            RunLoop.current.run(until: Date().addingTimeInterval(0.01))
        }
        // Skipped rather than failed if the machine's resolver never reports back — the fallback below is
        // only meaningful once the load has actually failed.
        try XCTSkipIf(controller.navigationError == nil, "the load never resolved either way")
        controller.urlString = "http://"
        controller.submitAddress()
        XCTAssertNil(controller.webView.url, "the fallback below is only meaningful while nothing loaded")
        controller.dismissAddressError()
        XCTAssertEqual(controller.urlString, "http://steward.invalid")
    }

    /// A rejected address shows over a standing navigation failure, but dismissing it uncovers that
    /// failure again rather than swallowing it — otherwise a typo would leave a blank page unexplained.
    func testDismissingAddressErrorUncoversNavigationFailure() {
        let controller = BrowserController()
        controller.webView(
            controller.webView,
            didFail: nil,
            withError: NSError(domain: NSURLErrorDomain, code: NSURLErrorCannotConnectToHost)
        )
        controller.load("http://")
        XCTAssertEqual(controller.loadError?.isRetryable, false)
        controller.dismissAddressError()
        XCTAssertEqual(controller.loadError?.isRetryable, true)
    }

    /// The `cancelled` error WebKit reports when a new load supersedes an in-flight one isn't a failure
    /// the user needs to see.
    func testSupersededNavigationIsNotReported() {
        let controller = BrowserController()
        controller.webView(
            controller.webView,
            didFail: nil,
            withError: NSError(domain: NSURLErrorDomain, code: NSURLErrorCancelled)
        )
        XCTAssertNil(controller.loadError)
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
