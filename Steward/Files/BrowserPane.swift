import SwiftUI
import WebKit

/// Drives the in-column web browser (card-#131): a single retained `WKWebView` plus the navigation
/// state the nav bar binds to. Owned by the workspace's `WorkspaceFilesSession` (not a `FileViewerView`
/// `@StateObject`), so the web view — and the page it has loaded, plus the User Agent and viewport
/// chosen on it — survives both a switch between the Browser tab and a file tab (the representable below
/// vends this same instance rather than rebuilding one) *and* a workspace switch (f-155). One controller
/// per workspace, created the first time that workspace's files session is: it opens at the workspace's
/// configured default URL (f-138, `about:blank` when unset), then keeps whatever the user navigates to.
///
/// `canGoBack`/`canGoForward`/`isLoading` are mirrored from the web view via KVO so the toolbar
/// buttons enable/disable live, and `urlString` is kept in step with the web view's real URL as
/// navigation happens — while still being editable so the user can type a new address. `loadError`
/// captures a failed navigation so the pane can show why a page didn't load (a down dev server is the
/// common case) instead of a silent blank. WebKit delivers KVO and delegate callbacks on the main
/// thread, matching this `@MainActor` type.
@MainActor
final class BrowserController: NSObject, ObservableObject {
    /// The address bar's text. Two-way bound to the `TextField`: the user edits it and submits to
    /// navigate, and each committed navigation overwrites it with the web view's resolved URL — but
    /// only while the field isn't being edited (see `isAddressBarFocused`).
    @Published var urlString: String

    /// Mirrors of the web view's navigation state, published so the nav bar reflects them live.
    @Published private(set) var canGoBack = false
    @Published private(set) var canGoForward = false
    @Published private(set) var isLoading = false

    /// The last navigation failure's message, or `nil` when the current page loaded (or is loading).
    /// Drives the pane's error overlay so a down `localhost` server or a bad address shows a reason
    /// rather than a blank web view.
    @Published private(set) var loadError: String?

    /// The name of the currently applied User Agent preset (card-#131), for the nav bar's checkmark.
    /// `"Default"` uses WebKit's own UA (`customUserAgent == nil`).
    @Published private(set) var userAgentName = UserAgentPreset.default.name

    /// The device viewport (card-#131 responsive mode), or `nil` to fill the pane. When set, the web
    /// view is framed to this size so the page lays out as it would on that device; the device menu and
    /// the drag handle both write it. Held here (not as view `@State`) so the choice survives switching
    /// away from and back to the Browser tab.
    @Published var viewport: CGSize?

    /// Whether the address `TextField` currently holds keyboard focus. Set by `BrowserPane`. While
    /// true, live navigation (redirects, a live-reload dev server, in-page links) does **not** rewrite
    /// `urlString` — otherwise it would clobber the text the user is typing and move the caret.
    var isAddressBarFocused = false

    /// The retained web view, created lazily on first access — the first `BrowserWebView` appearance or
    /// `load`. Because the controller is now retained per workspace for the app's lifetime (f-155, held by
    /// `WorkspaceFilesSession`), an eager `WKWebView()` would spin up WebKit's helper processes for *every*
    /// workspace the user so much as displays, even one whose Browser tab is never opened. Deferring
    /// creation keeps those idle workspaces from paying that cost. Once made, it's retained so hiding and
    /// re-showing the Browser tab never reloads the page.
    lazy var webView: WKWebView = makeWebView()

    /// The fallback address the browser opens at when a workspace configures none (f-138). A blank page,
    /// so a workspace whose browser is never pointed at anything doesn't hit an absent dev server. In
    /// practice the workspace's `WorkspaceFilesSession` builds each controller with the workspace's
    /// `resolvedBrowserURL`, which collapses to this same `about:blank`; this parameter default only backs
    /// a bare `BrowserController()`.
    static let defaultURL = "about:blank"

    /// KVO tokens for the mirrored web-view properties, held for the controller's lifetime.
    private var observations: [NSKeyValueObservation] = []

    /// Whether `loadInitialIfNeeded` has already fired, so returning to the Browser tab doesn't reload
    /// over the user's current page. Internal for the idempotency test.
    private(set) var hasLoadedInitial = false

    init(defaultURL: String = BrowserController.defaultURL) {
        self.urlString = defaultURL
        super.init()
    }

    /// Build the retained web view and wire its delegates and KVO mirrors. Runs once, on the lazy
    /// `webView`'s first access (post-`init`, so referencing `self` is safe).
    private func makeWebView() -> WKWebView {
        let webView = WKWebView()
        webView.navigationDelegate = self
        webView.uiDelegate = self
        // Make the web view inspectable via Safari's Develop menu (public API, no in-app UI). An
        // *embedded* docked DevTools pane was attempted but deferred — see the card-#131 follow-up — so
        // this is the meantime path to inspect a page.
        webView.isInspectable = true
        observations = [
            webView.observe(\.canGoBack, options: [.initial, .new]) { [weak self] view, _ in
                MainActor.assumeIsolated { self?.canGoBack = view.canGoBack }
            },
            webView.observe(\.canGoForward, options: [.initial, .new]) { [weak self] view, _ in
                MainActor.assumeIsolated { self?.canGoForward = view.canGoForward }
            },
            webView.observe(\.isLoading, options: [.initial, .new]) { [weak self] view, _ in
                MainActor.assumeIsolated { self?.isLoading = view.isLoading }
            },
            // Keep the address bar in step with the page the web view actually navigated to (redirects,
            // in-page links, back/forward) — but not while the user is editing it, and not for a nil
            // in-progress URL.
            webView.observe(\.url, options: [.new]) { [weak self] view, _ in
                MainActor.assumeIsolated {
                    guard let self, !self.isAddressBarFocused, let url = view.url else { return }
                    self.urlString = url.absoluteString
                }
            },
        ]
        return webView
    }

    /// Load the current `defaultURL` once, the first time the browser is shown. A no-op afterwards so
    /// re-selecting the Browser tab keeps whatever the user navigated to.
    func loadInitialIfNeeded() {
        guard !hasLoadedInitial else { return }
        hasLoadedInitial = true
        load(urlString)
    }

    /// Point the browser at a new default address (f-138) — but only while the initial load hasn't fired
    /// yet, so a per-workspace URL configured *before* the Browser tab is first opened takes effect on that
    /// first open. `FileViewerView` calls this both on appear and on a live setting edit, so an
    /// unloaded browser always opens at the workspace's current default. Once the browser has loaded (the
    /// user may have navigated elsewhere), a later settings change is deliberately ignored here — the
    /// controller is retained for the app's lifetime (f-155), so it takes effect only on the next app
    /// launch, when a fresh session seeds a new controller. A no-op when the address is unchanged.
    func updateDefaultURLIfUnloaded(_ url: String) {
        guard !hasLoadedInitial, url != urlString else { return }
        urlString = url
    }

    /// Navigate to whatever is currently in the address bar (the `TextField`'s `onSubmit`). Reflects
    /// the canonical URL back into the field immediately (`localhost:3000` → `http://localhost:3000/`),
    /// since the focus gate otherwise leaves the raw typed text showing until the next navigation.
    func submitAddress() {
        if let url = Self.normalizedURL(from: urlString) {
            urlString = url.absoluteString
        }
        load(urlString)
    }

    /// Load `string` if it forms a usable URL, normalizing a missing scheme (`localhost:3000` →
    /// `http://localhost:3000`) and accepting host-less `about:` URLs verbatim (`about:blank`, f-138). An
    /// empty string, or a schemeless-hostless one, is ignored rather than loaded.
    func load(_ string: String) {
        guard let url = Self.normalizedURL(from: string) else { return }
        loadError = nil
        webView.load(URLRequest(url: url))
    }

    /// Apply a User Agent preset (card-#131) — Steward's counterpart to Safari's Develop → User Agent —
    /// via WKWebView's public `customUserAgent`, then reload so the site re-evaluates it. `Default`
    /// clears the override.
    func setUserAgent(_ preset: UserAgentPreset) {
        webView.customUserAgent = preset.userAgent
        userAgentName = preset.name
        webView.reload()
    }

    func goBack() { webView.goBack() }
    func goForward() { webView.goForward() }

    /// Reload the current page, or stop an in-progress load (the toolbar button flips between the two).
    func reloadOrStop() {
        if isLoading {
            webView.stopLoading()
        } else {
            webView.reload()
        }
    }

    /// Turn raw address-bar text into a loadable URL. Prepends `http://` when no scheme is present so a
    /// bare `localhost:3000` or `example.com` works, and returns `nil` for empty input or a string that
    /// still has no host (nothing to load). Pure, so it's unit-tested directly.
    static func normalizedURL(from raw: String) -> URL? {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return nil }
        // `about:` URLs (notably the default `about:blank`, f-138) are schemed but host-less — WebKit
        // renders them natively — so accept them as-is rather than prefixing `http://` and then rejecting
        // them for having no host.
        if trimmed.range(of: "^about:", options: [.regularExpression, .caseInsensitive]) != nil {
            return URL(string: trimmed)
        }
        // Treat the string as already-schemed only when it *starts* with `scheme://` — so `localhost:3000`
        // (a host:port, not a scheme) and `example.com/r?u=http://x` (a `://` buried in the query) both
        // still get an `http://` prefix, while `http://…`/`https://…` are left as typed.
        let hasScheme = trimmed.range(of: "^[a-zA-Z][a-zA-Z0-9+.-]*://", options: .regularExpression) != nil
        let withScheme = hasScheme ? trimmed : "http://\(trimmed)"
        guard let url = URL(string: withScheme), url.host?.isEmpty == false else { return nil }
        return url
    }

    /// Whether `raw` is usable as the workspace's browser Default URL setting (f-141). Blank is fine — it
    /// falls back to `about:blank` (f-138) — but any non-blank value must `normalizedURL` to something
    /// loadable, since a value it rejects would otherwise be stored verbatim and then silently swallowed
    /// (`load` no-ops on a nil), opening the Browser tab blank with no feedback. Backs the settings
    /// sheet's inline validation so a malformed address is caught there instead.
    static func isValidDefaultURLSetting(_ raw: String) -> Bool {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        return trimmed.isEmpty || normalizedURL(from: trimmed) != nil
    }
}

/// A User Agent option for the browser's nav-bar menu (card-#131), mirroring Safari's Develop → User
/// Agent list. `userAgent == nil` is the "Default" entry that clears WKWebView's override.
struct UserAgentPreset: Identifiable, Hashable {
    let name: String
    let userAgent: String?

    var id: String { name }

    static let `default` = UserAgentPreset(name: "Default", userAgent: nil)

    /// The presets offered in the menu. Strings mirror the ones Safari sends for each device/browser;
    /// versions are illustrative — sites key on the product tokens (iPhone, Chrome, Firefox, Edg), not
    /// the exact number.
    static let all: [UserAgentPreset] = [
        .default,
        UserAgentPreset(
            name: "Safari — iPhone",
            userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 "
                + "(KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1"
        ),
        UserAgentPreset(
            name: "Safari — iPad",
            userAgent: "Mozilla/5.0 (iPad; CPU OS 17_5 like Mac OS X) AppleWebKit/605.1.15 "
                + "(KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1"
        ),
        UserAgentPreset(
            name: "Chrome — macOS",
            userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 "
                + "(KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36"
        ),
        UserAgentPreset(
            name: "Firefox — macOS",
            userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10.15; rv:127.0) Gecko/20100101 Firefox/127.0"
        ),
        UserAgentPreset(
            name: "Edge — macOS",
            userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 "
                + "(KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36 Edg/126.0.0.0"
        ),
    ]
}

/// A device-viewport option for the browser's responsive menu (card-#131). `size == nil` is the "Full
/// Width" entry that clears the constraint so the page fills the pane; the others pin the web view to a
/// device's point dimensions so the page renders that layout. Sizes are logical points (CSS px), the
/// portrait dimensions of common devices.
struct DeviceViewport: Identifiable, Hashable {
    let name: String
    let size: CGSize?

    var id: String { name }

    static let full = DeviceViewport(name: "Full Width", size: nil)

    static let all: [DeviceViewport] = [
        .full,
        DeviceViewport(name: "iPhone SE", size: CGSize(width: 375, height: 667)),
        DeviceViewport(name: "iPhone 15", size: CGSize(width: 393, height: 852)),
        DeviceViewport(name: "iPhone 15 Pro Max", size: CGSize(width: 430, height: 932)),
        DeviceViewport(name: "iPad mini", size: CGSize(width: 744, height: 1133)),
        DeviceViewport(name: "iPad Pro 11\"", size: CGSize(width: 834, height: 1194)),
    ]

    /// The preset matching `size`, or `nil` if the size came from a free drag-resize (so the menu shows
    /// no checkmark and the label reads "W × H").
    static func preset(for size: CGSize?) -> DeviceViewport? {
        all.first { $0.size == size }
    }
}

extension BrowserController: WKNavigationDelegate {
    // A new load started — clear any prior error so the overlay doesn't linger over a fresh page.
    func webView(_ webView: WKWebView, didStartProvisionalNavigation navigation: WKNavigation!) {
        loadError = nil
    }

    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        recordLoadFailure(error)
    }

    func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
        recordLoadFailure(error)
    }

    /// Store a navigation failure for the overlay, ignoring the `cancelled` error WebKit reports when a
    /// new load supersedes an in-flight one (e.g. the user navigates again before the first finishes).
    private func recordLoadFailure(_ error: Error) {
        let nsError = error as NSError
        guard !(nsError.domain == NSURLErrorDomain && nsError.code == NSURLErrorCancelled) else { return }
        loadError = nsError.localizedDescription
    }
}

extension BrowserController: WKUIDelegate {
    /// A `target="_blank"` / `window.open` link has no frame to open into, so WebKit would drop it and
    /// return nil. Load it into this same web view instead — this pane is a single-view browser.
    func webView(
        _ webView: WKWebView,
        createWebViewWith configuration: WKWebViewConfiguration,
        for navigationAction: WKNavigationAction,
        windowFeatures: WKWindowFeatures
    ) -> WKWebView? {
        if navigationAction.targetFrame == nil {
            webView.load(navigationAction.request)
        }
        return nil
    }
}

/// Hosts the controller's retained `WKWebView` inside a plain container `NSView`, and vends the
/// *container* to SwiftUI rather than the web view itself. Handing SwiftUI an opaque container it
/// doesn't look inside lets WebKit reparent/re-lay-out the web view freely — the same way a plain
/// AppKit `contentView` host does — which will matter when the docked Web Inspector returns (the
/// card-#131 follow-up).
///
/// The web view is the controller's single retained instance, so the page persists across SwiftUI
/// rebuilds and Browser↔file switches. `updateNSView` re-adopts it only if it has no superview at all.
private struct BrowserWebView: NSViewRepresentable {
    let webView: WKWebView

    func makeNSView(context: Context) -> NSView {
        let container = NSView()
        webView.frame = container.bounds
        webView.autoresizingMask = [.width, .height]
        container.addSubview(webView)
        return container
    }

    func updateNSView(_ nsView: NSView, context: Context) {
        guard webView.superview == nil else { return }
        webView.frame = nsView.bounds
        webView.autoresizingMask = [.width, .height]
        nsView.addSubview(webView)
    }
}

/// The web browser shown in the file-viewer column when the Browser tab is active (card-#131): a
/// navigation bar (back, forward, reload/stop, address bar, User Agent, responsive viewport) above the
/// web view — inspection is via Safari's Develop menu, not a nav-bar button — an error overlay when a
/// page fails to load, and — in device mode — a letterbox,
/// size badge, and drag-to-resize grip. State lives on the shared `BrowserController` so it outlives
/// this view.
struct BrowserPane: View {
    @ObservedObject var controller: BrowserController
    @FocusState private var addressFocused: Bool

    /// The viewport size at the start of a resize drag, so the drag is relative to where it began. `nil`
    /// between drags.
    @State private var dragBaseSize: CGSize?

    var body: some View {
        VStack(spacing: 0) {
            navigationBar
            Divider()
            ZStack {
                // A neutral letterbox behind a device viewport. Always present (toggled by opacity) so it
                // never shifts `BrowserWebView`'s identity — a rebuild there would recreate the container
                // and drop the web view.
                Color(nsColor: .underPageBackgroundColor)
                    .opacity(controller.viewport == nil ? 0 : 1)
                BrowserWebView(webView: controller.webView)
                    .frame(width: controller.viewport?.width, height: controller.viewport?.height)
                    .overlay(alignment: .top) {
                        if let size = controller.viewport { sizeBadge(size) }
                    }
                    .overlay(alignment: .bottomTrailing) {
                        if controller.viewport != nil { resizeHandle }
                    }
                if let error = controller.loadError {
                    loadErrorOverlay(error)
                }
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
        }
        // Kick off the initial load the first time the browser is shown, not when its controller is
        // created — so a workspace whose browser tab is never opened doesn't hit a (possibly absent)
        // dev server.
        .onAppear { controller.loadInitialIfNeeded() }
        // Mirror the field's focus onto the controller so live navigation won't rewrite the address
        // while the user is typing in it.
        .onChange(of: addressFocused) { _, focused in controller.isAddressBarFocused = focused }
    }

    private var navigationBar: some View {
        HStack(spacing: 8) {
            Button(action: controller.goBack) {
                Image(systemName: "chevron.backward")
            }
            .disabled(!controller.canGoBack)
            .help("Back")
            .accessibilityLabel("Back")

            Button(action: controller.goForward) {
                Image(systemName: "chevron.forward")
            }
            .disabled(!controller.canGoForward)
            .help("Forward")
            .accessibilityLabel("Forward")

            Button(action: controller.reloadOrStop) {
                Image(systemName: controller.isLoading ? "xmark" : "arrow.clockwise")
            }
            .help(controller.isLoading ? "Stop" : "Reload")
            .accessibilityLabel(controller.isLoading ? "Stop" : "Reload")

            TextField("URL", text: $controller.urlString)
                .textFieldStyle(.roundedBorder)
                .font(.callout)
                .autocorrectionDisabled()
                .focused($addressFocused)
                .onSubmit { controller.submitAddress() }
                .accessibilityIdentifier("browser-address-bar")

            Menu {
                ForEach(UserAgentPreset.all) { preset in
                    Button {
                        controller.setUserAgent(preset)
                    } label: {
                        // A leading checkmark marks the active preset; SwiftUI's menu aligns the rest.
                        if controller.userAgentName == preset.name {
                            Label(preset.name, systemImage: "checkmark")
                        } else {
                            Text(preset.name)
                        }
                    }
                }
            } label: {
                // Icon alone when Default; icon + name once an override is active, so the current choice
                // is visible without opening the menu.
                menuLabel("iphone.gen3", value: controller.userAgentName == UserAgentPreset.default.name
                          ? nil : controller.userAgentName)
            }
            .menuIndicator(.hidden)
            .fixedSize()
            .help("User Agent — \(controller.userAgentName)")
            .accessibilityLabel("User Agent")
            .accessibilityIdentifier("browser-user-agent-menu")

            Menu {
                ForEach(DeviceViewport.all) { device in
                    Button {
                        controller.viewport = device.size
                    } label: {
                        if controller.viewport == device.size {
                            Label(device.name, systemImage: "checkmark")
                        } else {
                            Text(device.name)
                        }
                    }
                }
            } label: {
                menuLabel("aspectratio", value: controller.viewport == nil ? nil : viewportLabel)
            }
            .menuIndicator(.hidden)
            .fixedSize()
            .help("Responsive viewport — \(viewportLabel)")
            .accessibilityLabel("Responsive viewport")
            .accessibilityIdentifier("browser-viewport-menu")
        }
        .buttonStyle(.borderless)
        .padding(.horizontal, 10)
        .frame(height: 34)
        .background(.bar)
    }

    /// A nav-bar menu label: just the icon when `value` is nil (the default state), or the icon plus the
    /// active value so the current choice reads at a glance without opening the menu.
    @ViewBuilder
    private func menuLabel(_ systemImage: String, value: String?) -> some View {
        HStack(spacing: 4) {
            Image(systemName: systemImage)
            if let value {
                Text(value)
                    .lineLimit(1)
                    .font(.callout)
            }
        }
    }

    private func sizeBadge(_ size: CGSize) -> some View {
        Text("\(Int(size.width)) × \(Int(size.height))")
            .font(.caption2.monospacedDigit())
            .padding(.horizontal, 6)
            .padding(.vertical, 2)
            .background(.regularMaterial, in: Capsule())
            .padding(.top, 4)
    }

    /// A corner grip that free-resizes the viewport (Responsive Design Mode's defining gesture). The drag
    /// is relative to the size when it began (`dragBaseSize`), clamped to a sane minimum.
    private var resizeHandle: some View {
        Image(systemName: "arrow.down.right")
            .font(.system(size: 9, weight: .bold))
            .foregroundStyle(.secondary)
            .frame(width: 18, height: 18)
            .background(.regularMaterial, in: RoundedRectangle(cornerRadius: 4))
            .overlay(RoundedRectangle(cornerRadius: 4).stroke(.separator))
            .offset(x: 9, y: 9)
            .help("Drag to resize the viewport")
            .gesture(
                DragGesture()
                    .onChanged { value in
                        let base = dragBaseSize ?? controller.viewport ?? CGSize(width: 400, height: 700)
                        if dragBaseSize == nil { dragBaseSize = base }
                        controller.viewport = CGSize(
                            width: max(240, (base.width + value.translation.width).rounded()),
                            height: max(240, (base.height + value.translation.height).rounded())
                        )
                    }
                    .onEnded { _ in dragBaseSize = nil }
            )
    }

    /// The current viewport's menu/tooltip label: a device name, a "W × H" for a free-resized size, or
    /// "Full Width".
    private var viewportLabel: String {
        guard let size = controller.viewport else { return DeviceViewport.full.name }
        return DeviceViewport.preset(for: size)?.name ?? "\(Int(size.width)) × \(Int(size.height))"
    }

    private func loadErrorOverlay(_ message: String) -> some View {
        ContentUnavailableView {
            Label("Can’t Load Page", systemImage: "exclamationmark.triangle")
        } description: {
            Text(message)
        } actions: {
            Button("Try Again") { controller.load(controller.urlString) }
        }
        .background(.background)
    }
}
