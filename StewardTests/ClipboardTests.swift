import AppKit
import XCTest
@testable import Steward

/// Unit tests for `Clipboard.write(_:to:)` (f-180) — the app's single copy path, behind the "Copy URL"
/// / "Copy ID" context-menu actions on issue and PR rows and every other copy action.
final class ClipboardTests: XCTestCase {
    func testWriteCopiesTheText() {
        withScratchPasteboard { pasteboard in
            Clipboard.write("https://github.com/adimoldovan/steward/issues/34", to: pasteboard)

            XCTAssertEqual(
                pasteboard.string(forType: .string),
                "https://github.com/adimoldovan/steward/issues/34"
            )
        }
    }

    /// Clear-then-set: an earlier clipboard value is replaced, not appended to.
    func testWriteReplacesExistingClipboardContents() {
        withScratchPasteboard { pasteboard in
            pasteboard.clearContents()
            pasteboard.setString("previously copied", forType: .string)

            Clipboard.write("#34", to: pasteboard)

            XCTAssertEqual(pasteboard.string(forType: .string), "#34")
        }
    }
}
