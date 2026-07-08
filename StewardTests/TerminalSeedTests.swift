import XCTest
@testable import Steward

/// Unit tests for the prompt-seed byte framing on `TerminalController` (f-104): a prompt is placed in
/// the agent's input *without submitting*, so trailing newlines are stripped and multi-line content is
/// wrapped as a bracketed paste (interior newlines then insert instead of running the prompt).
/// `@MainActor` to match `TerminalController`'s isolation.
@MainActor
final class TerminalSeedTests: XCTestCase {
    /// DEC 2004 bracketed-paste markers: `ESC [ 2 0 0 ~` and `ESC [ 2 0 1 ~`.
    private let pasteStart: [UInt8] = [0x1b, 0x5b, 0x32, 0x30, 0x30, 0x7e]
    private let pasteEnd: [UInt8] = [0x1b, 0x5b, 0x32, 0x30, 0x31, 0x7e]

    func testStripsTrailingNewlines() {
        XCTAssertEqual(TerminalController.strippingTrailingNewlines("hello\n"), "hello")
        XCTAssertEqual(TerminalController.strippingTrailingNewlines("hello\r\n"), "hello")
        XCTAssertEqual(TerminalController.strippingTrailingNewlines("hello\n\n\n"), "hello")
        XCTAssertEqual(TerminalController.strippingTrailingNewlines("a\nb\n"), "a\nb")
    }

    func testSeedBytesWrapsInBracketedPasteWhenEnabled() {
        let bytes = TerminalController.seedBytes(for: "hello", bracketedPaste: true)
        XCTAssertEqual(bytes, pasteStart + Array("hello".utf8) + pasteEnd)
    }

    func testSeedBytesPreservesInteriorNewlinesInsideWrap() {
        let bytes = TerminalController.seedBytes(for: "line1\nline2", bracketedPaste: true)
        XCTAssertEqual(bytes, pasteStart + Array("line1\nline2".utf8) + pasteEnd)
        // The interior newline survives — it inserts a line, it does not submit.
        XCTAssertTrue(bytes.contains(0x0a))
    }

    func testSeedBytesFallbackCollapsesNewlinesWhenNoBracketedPaste() {
        let bytes = TerminalController.seedBytes(for: "line1\nline2\r\nline3", bracketedPaste: false)
        XCTAssertEqual(bytes, Array("line1 line2 line3".utf8))
        // No submit byte can slip through the fallback.
        XCTAssertFalse(bytes.contains(0x0a))
        XCTAssertFalse(bytes.contains(0x0d))
    }
}
