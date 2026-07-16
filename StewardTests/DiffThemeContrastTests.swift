import AppKit
import CodeEditSourceEditor
import XCTest
@testable import Steward

/// Contrast tests for `EditorTheme.darkPlusDiff` (#194).
///
/// Word-level highlighting works by *dimming* the text a removed line shares with its added
/// counterpart, which only reads if the dimmed text is still legible — and a color can only be
/// dimmed if it starts with the headroom to be. That makes the palette's contrast a real constraint
/// rather than a matter of taste: the deletion red had to be lightened away from VS Code's
/// `gitDecoration` hue to earn that headroom, and it would be easy to undo by "restoring" it.
final class DiffThemeContrastTests: XCTestCase {
    private let theme = EditorTheme.darkPlusDiff

    /// WCAG 2.1 relative luminance.
    private func luminance(_ color: NSColor) -> Double {
        guard let srgb = color.usingColorSpace(.sRGB) else {
            XCTFail("the diff theme's colors are built as concrete sRGB")
            return 0
        }
        let channels = [srgb.redComponent, srgb.greenComponent, srgb.blueComponent].map { channel -> Double in
            channel <= 0.03928 ? channel / 12.92 : pow((channel + 0.055) / 1.055, 2.4)
        }
        return 0.2126 * channels[0] + 0.7152 * channels[1] + 0.0722 * channels[2]
    }

    /// The WCAG contrast ratio of `color` against the editor background.
    private func contrast(_ color: NSColor) -> Double {
        let (foreground, background) = (luminance(color), luminance(theme.background))
        return (max(foreground, background) + 0.05) / (min(foreground, background) + 0.05)
    }

    func testMutedTextStaysLegible() {
        // The muted colors carry the bulk of a changed line's text, so they have to clear WCAG's 3:1
        // floor. This is what the pre-#194 deletion red (#C74E39, 3.63:1) could not do: dimming it
        // landed at 2.09:1.
        XCTAssertGreaterThan(contrast(theme.numbers.color), 3.0, "muted addition")
        XCTAssertGreaterThan(contrast(theme.attributes.color), 3.0, "muted deletion")
    }

    func testMutedTextIsClearlyDimmerThanTheFullColorItPairsWith() {
        // The whole mechanism is this gap: if a muted color drifts up toward its full color, the edit
        // stops standing out from the text around it.
        for (full, muted, name) in [
            (theme.comments.color, theme.numbers.color, "addition"),
            (theme.strings.color, theme.attributes.color, "deletion"),
        ] {
            XCTAssertGreaterThan(
                contrast(full) / contrast(muted), 1.7,
                "\(name): the full color must be markedly brighter than its muted pair"
            )
        }
    }

    func testAdditionsAndDeletionsDimByComparableAmounts() {
        // Green and red are read side by side, so a shared blend has to land on both. An unbalanced
        // pair is how #C74E39 went unnoticed: its muted form was darker than the *addition* side's,
        // while its full form was barely brighter than the addition's muted form.
        let additionDrop = contrast(theme.comments.color) / contrast(theme.numbers.color)
        let deletionDrop = contrast(theme.strings.color) / contrast(theme.attributes.color)
        XCTAssertEqual(additionDrop, deletionDrop, accuracy: 0.3, "both sides must dim alike")

        XCTAssertGreaterThan(
            contrast(theme.strings.color), contrast(theme.numbers.color),
            "a full-color deletion must outrank a muted addition"
        )
        XCTAssertGreaterThan(
            contrast(theme.comments.color), contrast(theme.attributes.color),
            "a full-color addition must outrank a muted deletion"
        )
    }
}
