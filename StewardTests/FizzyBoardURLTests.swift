import XCTest
@testable import Steward

/// Unit tests for `FizzyBoardURL.parse` (#63) — pulling the board web URL out of `fizzy board show`'s
/// envelope for the issues pane's "open board in Fizzy" link. Pure, so it runs without spawning `fizzy`.
final class FizzyBoardURLTests: XCTestCase {
    /// A success envelope yields the board's account-scoped web URL from `data.url`.
    func testParsesBoardURLFromSuccessEnvelope() {
        let json = """
        {"success":true,"data":{"id":"03gfd3a10csuvxz4sqd04o46i","name":"Steward",\
        "url":"https://app.fizzy.do/6186238/boards/03gfd3a10csuvxz4sqd04o46i"}}
        """
        XCTAssertEqual(
            FizzyBoardURL.parse(json),
            URL(string: "https://app.fizzy.do/6186238/boards/03gfd3a10csuvxz4sqd04o46i")
        )
    }

    /// An error envelope (`success:false`, unknown board) carries no board, so it resolves to nil and
    /// the header hides the link.
    func testReturnsNilForErrorEnvelope() {
        let json = #"{"success":false,"error":{"code":"not_found","message":"Not Found"}}"#
        XCTAssertNil(FizzyBoardURL.parse(json))
    }

    /// Output that isn't the expected envelope (non-JSON noise) resolves to nil rather than crashing.
    func testReturnsNilForMalformedOutput() {
        XCTAssertNil(FizzyBoardURL.parse("not json at all"))
        XCTAssertNil(FizzyBoardURL.parse(""))
    }

    /// A success envelope whose board carries no `url` resolves to nil rather than a bogus URL.
    func testReturnsNilWhenURLMissing() {
        let json = #"{"success":true,"data":{"id":"abc","name":"Steward"}}"#
        XCTAssertNil(FizzyBoardURL.parse(json))
    }

    /// A success envelope carrying an unexpected `error` shape (a bare string rather than the usual
    /// object) still yields the board URL — the shared `FizzyEnvelope` decodes `error` leniently, so the
    /// key the board path doesn't even read can't make the link disappear.
    func testUnexpectedErrorShapeDoesNotSinkSuccessEnvelope() {
        let json = #"{"success":true,"data":{"url":"https://app.fizzy.do/1/boards/x"},"error":"heads up"}"#
        XCTAssertEqual(FizzyBoardURL.parse(json), URL(string: "https://app.fizzy.do/1/boards/x"))
    }

    /// The command single-quote-escapes the board id (it's user-entered and run through a shell), so a
    /// quote in the id can't break out of the quoting.
    func testCommandEscapesBoardID() {
        XCTAssertEqual(
            FizzyBoardURL.command(boardID: "a'b"),
            "fizzy board show 'a'\\''b'"
        )
    }
}
