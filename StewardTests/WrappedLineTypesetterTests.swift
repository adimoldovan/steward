import XCTest
import AppKit
import CoreText
import CodeEditTextView

/// Regression coverage for f-132 ("line wrapping duplicates end of line words"), a one-line bug in
/// the word-wrap typesetter of upstream CodeEditTextView 0.12.1 that Steward carries a local patch
/// for in `Packages/CodeEditTextView`. When a logical line soft-wrapped into more than two visual
/// rows, every fragment after the first was typeset with a `CTLine` covering not just its own text
/// but the following rows' text too — the drawn line overshot its fragment and, clipped at the wrap
/// edge, showed the next row's leading word duplicated at the end of the current row.
///
/// The fix makes each fragment's drawn `CTLine` cover exactly its own range. These tests assert the
/// drawn range matches the logical fragment range, so a regression (e.g. dropping the vendored patch
/// on a dependency bump) fails here instead of silently corrupting the on-screen text.
final class WrappedLineTypesetterTests: XCTestCase {
    /// Typeset `text` at `maxWidth` with the `.word` strategy Steward's editor uses, and return each
    /// fragment's logical range paired with the range its drawn `CTLine` actually covers.
    private func fragments(
        for text: String,
        maxWidth: CGFloat
    ) -> [(logical: NSRange, drawn: NSRange)] {
        let font = NSFont.monospacedSystemFont(ofSize: 12, weight: .regular)
        let attr = NSAttributedString(string: text, attributes: [.font: font])
        let displayData = TextLine.DisplayData(
            maxWidth: maxWidth,
            lineHeightMultiplier: 1.0,
            estimatedLineHeight: 16,
            breakStrategy: .word
        )
        let typesetter = Typesetter()
        typesetter.typeset(
            attr,
            documentRange: NSRange(location: 0, length: (text as NSString).length),
            displayData: displayData,
            markedRanges: nil,
            attachments: []
        )

        return typesetter.lineFragments.map { position in
            var drawn = NSRange(location: position.range.location, length: 0)
            for content in position.data.contents {
                if case .text(let ctLine) = content.data {
                    let range = CTLineGetStringRange(ctLine)
                    drawn = NSRange(location: range.location, length: range.length)
                }
            }
            return (logical: position.range, drawn: drawn)
        }
    }

    /// A line that wraps into three-plus rows: the middle fragments must draw exactly their own
    /// text, not overshoot into later rows.
    func testWrappedFragmentsDrawExactlyTheirOwnRange() {
        let text = "Suzanne, care astepta un copil, ii vorbi tot timpul Theresei despre "
            + "durere si bucuriile ei. Therese parea ca o asculta cu mare atentie."

        let fragments = fragments(for: text, maxWidth: 300)

        XCTAssertGreaterThan(fragments.count, 2, "Expected the line to wrap into 3+ visual rows")
        for fragment in fragments {
            XCTAssertEqual(
                fragment.drawn, fragment.logical,
                "Fragment drew \(fragment.drawn) but its logical range is \(fragment.logical) — "
                + "an overshoot reintroduces the f-132 duplicated-word bug"
            )
        }
    }

    /// The drawn ranges must tile the whole line back-to-back with no gaps or overlaps; an overlap is
    /// exactly what surfaced as a duplicated word at the wrap boundary.
    func testDrawnFragmentsTileTheLineWithoutOverlap() {
        let text = "De aproape patru ani familia Michaud si Grivet isi petreceau serile de "
            + "joi la familia Raquin, si nu se simtisera niciodata obositi de aceste seri monotone."

        let fragments = fragments(for: text, maxWidth: 260)

        XCTAssertGreaterThan(fragments.count, 2, "Expected the line to wrap into 3+ visual rows")
        var expectedStart = 0
        for fragment in fragments {
            XCTAssertEqual(
                fragment.drawn.location, expectedStart,
                "Fragment starts at \(fragment.drawn.location), expected \(expectedStart) — a gap or overlap"
            )
            expectedStart = fragment.drawn.max
        }
        XCTAssertEqual(expectedStart, (text as NSString).length, "Fragments must cover the whole line")
    }
}
