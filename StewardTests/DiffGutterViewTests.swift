import AppKit
import CodeEditSourceEditor
import CodeEditTextView
import XCTest
@testable import Steward

/// Renders the diff gutter (f-241) against a real `TextViewController`, headlessly, and probes the
/// resulting bitmap.
///
/// The numbers themselves are `DiffLineNumbers`' job and tested there. What only a render can check is
/// that each line's numbers land in the right *columns* on the right *line band* — an inverted y axis,
/// or a row read off the wrong line, still produces numbers, just the wrong ones. (The rig isn't
/// scrolled, so what's pinned is the banding and the two-column split rather than the scroll-offset
/// half of the origin conversion in `draw`.)
@MainActor
final class DiffGutterViewTests: XCTestCase {
    /// Every line role in one hunk: context (both columns), deletion (old only), addition (new only),
    /// and the headers above it (neither).
    private let diff = """
        diff --git a/Cart.swift b/Cart.swift
        @@ -12,3 +12,3 @@
         let items: [Item]
        -    var total = 0
        +    var total = 1

        """

    private let font = NSFont.monospacedSystemFont(ofSize: 12, weight: .regular)

    /// A laid-out editor with the gutter installed, matching how `DiffPane` builds one.
    private func makeGutter() throws -> (DiffGutterView, TextViewController) {
        let controller = TextViewController(
            string: diff,
            language: .default,
            configuration: .init(
                appearance: .init(theme: .darkPlusDiff, font: font, wrapLines: false),
                behavior: .init(isEditable: false),
                layout: .init(additionalTextInsets: NSEdgeInsets(top: 8, left: 0, bottom: 8, right: 0)),
                peripherals: .init(showGutter: false, showFoldingRibbon: false)
            ),
            cursorPositions: [],
            highlightProviders: [DiffHighlightProvider()],
            foldProvider: NoLineFoldProvider()
        )
        controller.loadViewIfNeeded()

        let gutter = DiffGutterView(
            scrollView: controller.scrollView,
            textView: controller.textView,
            theme: .darkPlusDiff,
            font: font
        )
        gutter.rows = DiffLineNumbers.rows(in: diff)
        controller.scrollView.addFloatingSubview(gutter, for: .horizontal)

        // Off-screen but real: the layout manager only assigns line heights and fragments once the
        // text view has laid out, and those feed the y positions this view draws by.
        let window = NSWindow(
            contentRect: NSRect(x: 0, y: 0, width: 600, height: 400),
            styleMask: [.titled], backing: .buffered, defer: false
        )
        window.contentViewController = controller
        window.layoutIfNeeded()
        controller.view.display()

        return (gutter, controller)
    }

    /// Which columns have ink on the line at `index`, read off the rendered strip.
    private func inkedColumns(
        _ gutter: DiffGutterView,
        _ controller: TextViewController,
        line index: Int
    ) throws -> (old: Bool, new: Bool) {
        let bitmap = try XCTUnwrap(gutter.bitmapImageRepForCachingDisplay(in: gutter.bounds))
        gutter.cacheDisplay(in: gutter.bounds, to: bitmap)

        let position = try XCTUnwrap(controller.textView.layoutManager.textLineForIndex(index))
        let top = gutter.convert(NSPoint(x: 0, y: position.yPos), from: controller.textView).y
        // The cached bitmap is at backing scale, and `colorAt` indexes it in pixels.
        let scale = CGFloat(bitmap.pixelsWide) / gutter.bounds.width

        // The view is flipped, so the bitmap's rows run the same way as its y coordinates. Ink is any
        // pixel lighter than the theme background (0x1E) — the numbers composite to roughly 0x5E.
        func hasInk(from minX: CGFloat, to maxX: CGFloat) -> Bool {
            for x in stride(from: minX * scale, to: maxX * scale, by: 1.0) {
                for y in stride(from: top * scale, to: (top + position.height) * scale, by: 1.0) {
                    guard let pixel = bitmap.colorAt(x: Int(x), y: Int(y))?.usingColorSpace(.deviceRGB)
                    else { continue }
                    if pixel.redComponent > 0.2 { return true }
                }
            }
            return false
        }

        return (
            old: hasInk(from: 0, to: gutter.oldColumnRightEdge),
            new: hasInk(from: gutter.oldColumnRightEdge, to: gutter.newColumnRightEdge)
        )
    }

    func testEachLineNumbersOnlyTheSidesItExistsOn() throws {
        let (gutter, controller) = try makeGutter()

        // Line 0 is `diff --git`, line 1 the hunk header: neither belongs to a file.
        for header in 0...1 {
            let ink = try inkedColumns(gutter, controller, line: header)
            XCTAssertFalse(ink.old, "header line \(header) numbered the old file")
            XCTAssertFalse(ink.new, "header line \(header) numbered the new file")
        }

        let context = try inkedColumns(gutter, controller, line: 2)
        XCTAssertTrue(context.old)
        XCTAssertTrue(context.new)

        let deletion = try inkedColumns(gutter, controller, line: 3)
        XCTAssertTrue(deletion.old)
        XCTAssertFalse(deletion.new, "a removed line has no place in the new file")

        let addition = try inkedColumns(gutter, controller, line: 4)
        XCTAssertFalse(addition.old, "an added line has no place in the old file")
        XCTAssertTrue(addition.new)
    }

    /// The strip widens with the widest number it has to fit, so a four-digit diff doesn't clip.
    func testWidthGrowsWithTheWidestNumber() throws {
        let (gutter, _) = try makeGutter()
        let narrow = gutter.frame.width

        gutter.rows = DiffLineNumbers.rows(in: "@@ -1000,1 +1000,1 @@\n kept\n")
        gutter.layoutSubtreeIfNeeded()
        XCTAssertGreaterThan(gutter.frame.width, narrow)
    }

    /// `DiffPane` has to keep hold of the gutter to hand it new rows when the watcher re-reads the
    /// diff — it can't find it again, because `addFloatingSubview` reparents it out of `subviews` into
    /// a private container. Losing that reference silently freezes the numbers at the first read.
    func testTheGutterCannotBeFoundInTheScrollViewsSubviews() throws {
        let (_, controller) = try makeGutter()
        XCTAssertNil(controller.scrollView.subviews.first { $0 is DiffGutterView })
    }

    /// The strip must clip to its bounds. It fills with the *editor's own background*, so unclipped
    /// it paints that background across the whole exposed pane and the diff disappears behind it
    /// while the numbers keep drawing — the f-241 regression. macOS 14 made `false` the default, so
    /// this is an opt-in that a future edit could silently drop. (`DiffPaneUITests` catches the
    /// rendering end to end; this fails in milliseconds and names the reason.)
    func testTheStripClipsToItsBounds() throws {
        let (gutter, _) = try makeGutter()
        XCTAssertTrue(gutter.clipsToBounds, "an unclipped gutter paints over the diff")
    }

    /// The text is inset by the gutter's width, so it sits beside the numbers rather than under them.
    /// The claim goes into `edgeInsets` rather than `textInsets` precisely because the controller
    /// overwrites the latter from the gutter it thinks is off — on `viewWillAppear`, on every resize,
    /// and on a find-panel toggle, which posts no notification the gutter could recover from. A
    /// regression hides the first characters of every line.
    func testTheGuttersWidthSurvivesTheControllersOwnInsetReset() throws {
        let (gutter, controller) = try makeGutter()
        XCTAssertEqual(controller.textView.edgeInsets.left, gutter.frame.width, accuracy: 0.5)

        controller.viewWillAppear()
        XCTAssertEqual(controller.textView.edgeInsets.left, gutter.frame.width, accuracy: 0.5)

        // The word-wrap toggle (#68) reassigns the whole configuration, which runs the controller's
        // inset recalculation again. The claim is made once, at `rows`, so nothing would re-apply it.
        controller.configuration.appearance.wrapLines.toggle()
        XCTAssertEqual(controller.textView.edgeInsets.left, gutter.frame.width, accuracy: 0.5)
    }
}
