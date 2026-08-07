import AppKit
import CodeEditSourceEditor
import CodeEditTextView

/// The diff viewer's line-number gutter (f-241): two right-aligned columns showing each line's
/// position in the *old* and *new* file, from `DiffLineNumbers`.
///
/// `CodeEditSourceEditor`'s own gutter numbers whatever document it's given, which for a unified diff
/// is the diff itself — 1…N of the diff text, which says nothing about the file. `GutterView`
/// hardcodes that (`linePosition.index + 1`) and the controller holds its instance
/// package-internally, so it can't be subclassed or swapped; `DiffPane` turns it off
/// (`showGutter: false`) and hangs this in its place. Keeping the numbers out of the *document* is
/// the point: the text stays exactly what git printed, so a selection copies as a diff.
///
/// Space comes from `TextView.edgeInsets`. It's the only horizontal seam that holds: an `NSRulerView`
/// is never tiled into place here and `contentInsets.left` is overridden, both because the
/// controller's constraints size the clip view to the full width — and `textInsets`, which is what the
/// built-in gutter claims, is recomputed from that gutter (to zero, since it's off) on every resize,
/// find-panel toggle and `viewWillAppear`. Nothing writes `edgeInsets`, and `textInsets` is stored
/// relative to it, so a claim made here survives all of that.
final class DiffGutterView: NSView {
    /// The diff's line numbers, keyed by the UTF-16 offset of the line they belong to (see
    /// `DiffLineNumbers.rows(in:)` for why offsets and not line ordinals).
    var rows: [Int: DiffLineNumbers.Row] = [:] {
        didSet {
            columnWidth = Self.columnWidth(for: rows, font: textFont)
            claimWidthFromText()
            needsLayout = true
            needsDisplay = true
        }
    }

    /// Inset the text by this strip's width, so it sits beside the numbers rather than under them.
    ///
    /// Driven by the rows rather than from `layout()`: the width only ever changes when the numbers
    /// do, and writing `edgeInsets` re-enters the editor's layout (it re-lays out every line and
    /// resizes the text view, which the controller answers by dirtying the scroll view again) — worth
    /// keeping out of the scroll view's own layout pass.
    private func claimWidthFromText() {
        guard let textView, textView.edgeInsets.left != thickness else { return }
        textView.edgeInsets.left = thickness
    }

    private let textFont: NSFont
    private let textColor: NSColor
    private let fillColor: NSColor

    private weak var textView: TextView?
    private weak var scrollView: NSScrollView?

    /// Padding around the two number columns: leading edge, between them, and before the text.
    private static let leadingInset: CGFloat = 10
    private static let columnGap: CGFloat = 8
    private static let trailingInset: CGFloat = 8

    /// The width one column needs, i.e. the widest line number in `rows`.
    private var columnWidth: CGFloat = 0

    /// The x each column's numbers are right-aligned to. Also what `DiffGutterViewTests` probes the
    /// rendered strip by, so a number can't be asserted into the wrong column.
    var oldColumnRightEdge: CGFloat { Self.leadingInset + columnWidth }
    var newColumnRightEdge: CGFloat { oldColumnRightEdge + Self.columnGap + columnWidth }

    private var thickness: CGFloat { newColumnRightEdge + Self.trailingInset }

    /// The font's own line height, used to nudge the numbers onto the text's baseline the same way
    /// `GutterView` does when the editor's line height multiplier stretches a line past it.
    private let fontLineHeight: CGFloat

    private var observers: [any NSObjectProtocol] = []

    init(scrollView: NSScrollView, textView: TextView, theme: EditorTheme, font: NSFont) {
        self.textFont = font
        // Matches the built-in gutter's treatment of the theme (`SourceEditorConfiguration+Appearance`):
        // numbers sit back from the code rather than competing with it.
        self.textColor = theme.text.color.withAlphaComponent(0.35)
        self.fillColor = theme.background
        self.fontLineHeight = Self.lineHeight(of: font)
        self.columnWidth = Self.columnWidth(for: [:], font: font)
        self.textView = textView
        self.scrollView = scrollView

        super.init(frame: .zero)
        wantsLayer = true
        layerContentsRedrawPolicy = .onSetNeedsDisplay
        // The whole of the f-241 regression. macOS 14 flipped `clipsToBounds` to default *false*, so
        // `draw(_:)` was handed a dirty rect covering the exposed scroll view and its background fill
        // ran across the entire pane — painting the editor's own background over the document, which
        // read as "the diff is missing" while the numbers on top kept rendering. `GutterView` sets
        // this too, and `DiffPane` already sets it on the scroll view for the same macOS-14 reason
        // (#88). Verified by `DiffPaneUITests`: removing this line alone reproduces the blank pane.
        clipsToBounds = true

        // Both flags are already set by the controller, but not by anything this view can see — so
        // they're set again here rather than left as a silent dependency on where upstream sets them.
        textView.postsFrameChangedNotifications = true
        scrollView.contentView.postsBoundsChangedNotifications = true
        observers = [
            // The document growing or relayouting moves what this has to line up with, and nothing
            // marks a floating subview for layout on its own.
            observe(NSView.frameDidChangeNotification, on: textView) { $0.needsLayout = true },
            // Scrolling shifts the floating container's bounds under this view, exposing strip it may
            // never have drawn — the same redraw the controller does for its own gutter. It relayouts
            // too because a find-panel toggle arrives this way: it moves `contentInsets.top`, which
            // this view's origin is measured from, without touching the text view's frame.
            observe(NSView.boundsDidChangeNotification, on: scrollView.contentView) {
                $0.needsDisplay = true
                $0.needsLayout = true
            },
        ]
        claimWidthFromText()
        needsLayout = true
    }

    private func observe(
        _ name: Notification.Name,
        on object: NSView,
        _ body: @escaping @MainActor (DiffGutterView) -> Void
    ) -> any NSObjectProtocol {
        NotificationCenter.default.addObserver(forName: name, object: object, queue: .main) { [weak self] _ in
            if let self { body(self) }
        }
    }

    required init?(coder: NSCoder) {
        fatalError("init(coder:) has not been implemented")
    }

    /// `isolated` so it can read `observers` — a nonisolated `deinit` can't touch a non-`Sendable`
    /// stored property of a `@MainActor` type, and AppKit views are all main-actor.
    isolated deinit {
        observers.forEach(NotificationCenter.default.removeObserver)
    }

    /// Y grows downward, matching the text view and the y positions its layout manager reports.
    override var isFlipped: Bool { true }

    /// Size the strip to the widest number it has to fit and align it with the document. The width
    /// claim on the text is made by `claimWidthFromText()`, not here.
    override func layout() {
        super.layout()
        guard let textView, let scrollView else { return }

        // The extra height is what `GutterView` uses, so the strip still covers the document's last
        // line once the text view has grown into a pending relayout.
        let target = NSRect(
            x: 0,
            y: textView.frame.origin.y - scrollView.contentInsets.top,
            width: thickness,
            height: textView.frame.height + 10
        )
        if frame != target {
            frame = target
            needsDisplay = true
        }
    }

    private static func columnWidth(for rows: [Int: DiffLineNumbers.Row], font: NSFont) -> CGFloat {
        let widest = rows.values.reduce(0) { max($0, $1.old ?? 0, $1.new ?? 0) }
        // Three digits minimum, as the built-in gutter reserves, so the strip doesn't visibly resize
        // between small diffs.
        return width(of: String(repeating: "0", count: max(3, String(widest).count)), font: font)
    }

    override func draw(_ dirtyRect: NSRect) {
        // Before the guard: the document scrolls under this view, so an unpainted strip shows the
        // text through the numbers. Safe to fill the whole dirty rect only because `clipsToBounds`
        // bounds it to this strip — see `init`.
        fillColor.setFill()
        dirtyRect.fill()

        guard let textView, let layoutManager = textView.layoutManager else { return }

        // This view doesn't scroll with the document, so the two share no origin.
        let originY = convert(NSPoint.zero, from: textView).y
        let attributes: [NSAttributedString.Key: Any] = [.font: textFont, .foregroundColor: textColor]

        let lines = layoutManager.linesStartingAt(
            max(dirtyRect.minY - originY, 0), until: dirtyRect.maxY - originY
        )
        for position in lines {
            guard let row = rows[position.range.location] else { continue }

            let fragment = position.data.lineFragments.first?.data
            // Center the number on the first fragment's baseline the way `GutterView` does, so a
            // wrapped line numbers at its top and a stretched line height doesn't drift.
            let fontHeightDifference = ((fragment?.height ?? 0) - fontLineHeight) / 4
            let top = originY + position.yPos + (fragment?.heightDifference ?? 0) / 2 + fontHeightDifference

            draw(row.old, rightEdgeAt: oldColumnRightEdge, top: top, attributes: attributes)
            draw(row.new, rightEdgeAt: newColumnRightEdge, top: top, attributes: attributes)
        }
    }

    /// Draw one number right-aligned to `rightEdgeAt`. A `nil` number — the line doesn't exist on that
    /// side of the diff — leaves the column blank.
    ///
    /// Drawn through `NSAttributedString` rather than `CTLineDraw`, which would mean setting the
    /// context's `textMatrix` to flip it for this view. `textMatrix` is *not* part of the state
    /// `saveGState`/`restoreGState` restores, so that write can only be undone by hand — a latent
    /// hazard worth not carrying. `draw(at:)` reads `isFlipped` and leaves the context alone.
    /// (It did not cause f-241; that was the strip stretching over the document. See `init`.)
    private func draw(
        _ number: Int?,
        rightEdgeAt: CGFloat,
        top: CGFloat,
        attributes: [NSAttributedString.Key: Any]
    ) {
        guard let number else { return }
        let text = NSAttributedString(string: String(number), attributes: attributes)
        text.draw(at: NSPoint(x: rightEdgeAt - text.size().width, y: top))
    }

    /// Measured the same way the numbers are actually placed (`NSAttributedString.size()`), so the
    /// reserved column and the drawn glyphs can't disagree about where the right edge is.
    private static func width(of string: String, font: NSFont) -> CGFloat {
        NSAttributedString(string: string, attributes: [.font: font]).size().width
    }

    private static func lineHeight(of font: NSFont) -> CGFloat {
        let line = CTLineCreateWithAttributedString(NSAttributedString(string: "0", attributes: [.font: font]))
        var ascent: CGFloat = 0
        var descent: CGFloat = 0
        var leading: CGFloat = 0
        CTLineGetTypographicBounds(line, &ascent, &descent, &leading)
        return ascent + descent + leading
    }
}
