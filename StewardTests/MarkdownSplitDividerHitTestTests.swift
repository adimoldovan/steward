import XCTest
import SwiftUI
import WebKit
@testable import Steward

/// The fact `FileViewerView`'s `.zIndex(1)` on the markdown split divider rests on (f-202): a SwiftUI
/// `zIndex` outranks a *later sibling* in hit-testing even when that sibling is an `NSViewRepresentable`'s
/// platform view — here the preview's `WKWebView`, hit-tested by AppKit rather than by SwiftUI.
///
/// That matters because the divider's grab strip is wider than the 1pt rule it sits on and so overhangs
/// the preview; the preview is declared after the divider, so without the `zIndex` that overhang is
/// swallowed and the resize only starts once the pointer is on the rule itself. The fix predates the
/// preview being a web view (it was a SwiftUI `ScrollView` until f-206), which is why the fact is worth
/// checking against a real one rather than reasoned about from either framework's contract.
///
/// **Scope:** the row below is this test's own, so what's pinned is the framework behaviour, not the
/// presence of the `zIndex` at the call site — deleting that line leaves these tests green. The call site
/// carries a comment saying why it's load-bearing; this says why the comment is still true.
///
/// Hit-testing, not dragging: what the `zIndex` changes is which view a mouse-down at a given point is
/// delivered to. `MarkdownPreviewTests` covers what the drag then does with it.
@MainActor
final class MarkdownSplitDividerHitTestTests: XCTestCase {
    private static let rowWidth: CGFloat = 600
    private static let rowHeight: CGFloat = 400
    /// The editor's width in the mounted row, fixed rather than derived from a fraction so the rule's
    /// position is known exactly.
    private static let editorWidth: CGFloat = 300
    /// The rule's left edge; it occupies `dividerWidth` from here.
    private static var ruleX: CGFloat { editorWidth }
    /// The width the two halves divide, which is what a fraction is measured against.
    private static var available: CGFloat { rowWidth - MarkdownPreview.dividerWidth }
    /// How far the strip reaches past the rule on each side: it's centred on the rule, so half the excess.
    private static var overhang: CGFloat { (MarkdownPreview.grabWidth - MarkdownPreview.dividerWidth) / 2 }
    /// Probe points in the middle of each overhang, so they track the constants instead of sitting at a
    /// hand-picked offset that a narrower strip would silently leave outside.
    private static var previewSideProbe: CGFloat { ruleX + MarkdownPreview.dividerWidth + overhang / 2 }
    private static var editorSideProbe: CGFloat { ruleX - overhang / 2 }

    private var tempDir: URL!
    private var window: NSWindow?

    override func setUp() async throws {
        tempDir = FileManager.default.temporaryDirectory
            .appendingPathComponent("steward-split-divider-tests-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: tempDir, withIntermediateDirectories: true)
        // The probes below sit inside the overhang and on opposite sides of the rule, which holds only
        // while the strip is the wider of the two. Asserted rather than assumed: were the constants ever
        // to cross, both the primary test and its control would still pass, for the wrong reason.
        XCTAssertGreaterThan(Self.overhang, 0, "the grab strip must be wider than the rule it sits on")
        // Deliberately image-free: an image would send the page through `MarkdownResourceSchemeHandler`,
        // and tearing `tempDir` down under an in-flight request is the shape WebKit asserts on.
        try "# Title\n\nBody.\n".write(to: markdownURL, atomically: true, encoding: .utf8)
    }

    override func tearDown() async throws {
        // Detached before closing so the web view is torn down here rather than whenever the last
        // reference from the test body happens to drop.
        window?.contentView = nil
        window?.close()
        window = nil
        try? FileManager.default.removeItem(at: tempDir)
    }

    private var markdownURL: URL { tempDir.appendingPathComponent("notes.md") }

    /// The fix: a point a few points *into the preview* — past the rule, inside the strip's overhang —
    /// belongs to the divider rather than to the web view.
    func testPreviewSideOverhangReachesTheGrabStrip() {
        let host = mountRow(dividerOnTop: true)

        XCTAssertEqual(owner(at: Self.previewSideProbe, in: host), .divider,
                       "the grab strip's preview-side overhang must not be swallowed by the preview")
    }

    /// The control: the same point with the `zIndex` dropped lands on the web view. Without this the test
    /// above would keep passing if the strip's overhang, the web view, or the mounting stopped being real.
    func testWithoutTheZIndexTheOverhangIsSwallowed() {
        let host = mountRow(dividerOnTop: false)

        XCTAssertEqual(owner(at: Self.previewSideProbe, in: host), .preview,
                       "the preview is the later sibling, so without the zIndex it should take the overhang")
    }

    /// The editor-side overhang, which works by sibling order alone (the divider is the later sibling
    /// there) and must survive the `zIndex` too — it reorders hit-testing, it doesn't hand the row to one
    /// child.
    func testEditorSideOverhangReachesTheGrabStrip() {
        let host = mountRow(dividerOnTop: true)

        XCTAssertEqual(owner(at: Self.editorSideProbe, in: host), .divider,
                       "the editor-side overhang must stay grabbable")
    }

    /// Well past the strip each pane takes its own clicks — selecting text in the rendered document, and
    /// typing in the editor, is the point of them. A strip that swallowed the row would satisfy every
    /// assertion above.
    func testEachPaneTakesItsOwnClicksAwayFromTheStrip() {
        let host = mountRow(dividerOnTop: true)

        XCTAssertEqual(owner(at: Self.ruleX - MarkdownPreview.grabWidth - 20, in: host), .editor)
        XCTAssertEqual(owner(at: Self.ruleX + MarkdownPreview.grabWidth + 20, in: host), .preview)
    }

    // MARK: - Harness

    /// Who a hit belongs to. The two panes are platform views, so anything SwiftUI draws between them is
    /// the divider or its strip — there is nothing else in the row, and there mustn't be: a SwiftUI
    /// sibling added to `SplitRow` (an overlay, a background) would answer to `.divider` as well and
    /// quietly weaken every assertion here.
    private enum HitOwner {
        case editor
        case preview
        case divider
        case nothing
    }

    /// `FileViewerView`'s split row: the preview and the divider are the real views, while the editor
    /// stands in as a marker — it plays no part in this ordering beyond being a platform view that takes
    /// its own hits, which is what makes the editor-side assertions mean something.
    private struct SplitRow: View {
        let document: Steward.FileDocument
        let root: URL
        /// Whether the divider gets the `zIndex` that `FileViewerView` gives it.
        let dividerOnTop: Bool

        var body: some View {
            HStack(spacing: 0) {
                EditorMarker()
                    .frame(maxHeight: .infinity)
                    .frame(width: MarkdownSplitDividerHitTestTests.editorWidth)
                MarkdownSplitDivider(
                    fraction: MarkdownSplitDividerHitTestTests.editorWidth
                        / MarkdownSplitDividerHitTestTests.available,
                    available: MarkdownSplitDividerHitTestTests.available,
                    onFractionChanged: { _ in },
                    onReset: {}
                )
                .zIndex(dividerOnTop ? 1 : 0)
                MarkdownPreviewPane(document: document, root: root, onOpenFile: { _ in })
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
            }
        }
    }

    /// A platform view standing in for the editor, identifiable in a hit-test result by its class.
    private struct EditorMarker: NSViewRepresentable {
        final class MarkerView: NSView {}

        func makeNSView(context: Context) -> MarkerView { MarkerView() }
        func updateNSView(_ nsView: MarkerView, context: Context) {}
    }

    private func mountRow(dividerOnTop: Bool) -> NSHostingView<SplitRow> {
        let host = NSHostingView(
            rootView: SplitRow(
                document: Steward.FileDocument(url: markdownURL),
                root: tempDir,
                dividerOnTop: dividerOnTop
            )
        )
        let frame = NSRect(x: 0, y: 0, width: Self.rowWidth, height: Self.rowHeight)
        host.frame = frame
        // A window, because a representable's platform view joins a real view hierarchy only once the
        // hosting view is in one — and it's that platform view these tests are asking about.
        let window = NSWindow(contentRect: frame, styleMask: [.titled], backing: .buffered, defer: false)
        // Programmatically created windows are `isReleasedWhenClosed` by default, which under ARC
        // over-releases the reference held here.
        window.isReleasedWhenClosed = false
        window.contentView = host
        self.window = window
        host.layoutSubtreeIfNeeded()
        // No wait for the preview to render: `MarkdownWebView` makes its web view in `makeNSView`, so the
        // pane is hit-testable from the first layout. If the pane ever grows a placeholder to show until
        // the first paint, these tests would start measuring the placeholder — the control above is what
        // would catch it.
        return host
    }

    /// Hit-tests the row at `x`, mid-height. Goes through the hosting view's superview because
    /// `NSView.hitTest` takes a point in the receiver's *superview* space, and the window's frame view is
    /// unflipped where `NSHostingView` is flipped — `convert` settles both differences rather than the
    /// probe relying on the content view sitting at the origin.
    private func owner(at x: CGFloat, in host: NSHostingView<SplitRow>) -> HitOwner {
        let point = host.convert(NSPoint(x: x, y: Self.rowHeight / 2), to: host.superview)
        var current = host.superview?.hitTest(point)
        while let candidate = current {
            if candidate is WKWebView { return .preview }
            if candidate is EditorMarker.MarkerView { return .editor }
            if candidate === host { return .divider }
            current = candidate.superview
        }
        return .nothing
    }
}
