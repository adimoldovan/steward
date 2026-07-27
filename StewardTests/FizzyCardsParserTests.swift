import XCTest
@testable import Steward

/// Unit tests for the pure Fizzy-cards logic behind the issues pane when the source is Fizzy (#95):
/// `FizzyCardsParser`'s envelope decode, `LoginShellCLI.jsonObjectSlice`, and `FizzyCardsReader`'s
/// board-id shell escaping. The process runner and the SwiftUI view aren't exercised here — like the
/// GitHub readers, only the pure parsing/command-building is unit-tested.
final class FizzyCardsParserTests: XCTestCase {
    /// A typical `fizzy card list` success envelope decodes into ordered cards with their fields.
    func testParsesCardList() {
        let json = """
        {
          "success": true,
          "data": [
            { "number": 37, "title": "Search across entries", "closed": false,
              "url": "https://app.fizzy.do/6186238/cards/37" },
            { "number": 36, "title": "Import pipeline", "closed": false,
              "url": "https://app.fizzy.do/6186238/cards/36" }
          ],
          "summary": "2 cards"
        }
        """

        guard case .cards(let cards) = FizzyCardsParser.parse(json) else {
            return XCTFail("expected .cards")
        }
        XCTAssertEqual(cards.map(\.number), [37, 36])
        XCTAssertEqual(cards.first?.title, "Search across entries")
        XCTAssertEqual(cards.first?.url, URL(string: "https://app.fizzy.do/6186238/cards/37"))
        XCTAssertFalse(cards.first?.closed ?? true)
    }

    /// A success envelope with an empty `data` array is `.cards([])` — a genuine "no cards" board,
    /// distinct from an error (so the pane shows its "no open cards" state, not a failure).
    func testParsesEmptyBoardAsEmptyCards() {
        let json = #"{ "success": true, "data": [] }"#
        XCTAssertEqual(FizzyCardsParser.parse(json), .cards([]))
    }

    /// A `success:false` envelope surfaces `fizzy`'s own error message verbatim for the empty state.
    func testParsesErrorEnvelope() {
        let json = #"{ "success": false, "error": { "code": "ERROR", "message": "board not found" } }"#
        XCTAssertEqual(FizzyCardsParser.parse(json), .apiError("board not found"))
    }

    /// A `success:false` envelope with no message falls back to a generic error rather than an empty
    /// string, so the empty state still reads as a failure.
    func testErrorEnvelopeWithoutMessageFallsBack() {
        let json = #"{ "success": false }"#
        XCTAssertEqual(FizzyCardsParser.parse(json), .apiError("Fizzy returned an error."))
    }

    /// An `error` that isn't the expected object still reads as a reported failure (with the generic
    /// message) rather than as malformed output — `success:false` is `fizzy` telling us it failed.
    func testErrorEnvelopeWithUnexpectedErrorShapeFallsBack() {
        XCTAssertEqual(FizzyCardsParser.parse(#"{ "success": false, "error": "boom" }"#),
                       .apiError("Fizzy returned an error."))
    }

    /// Non-envelope bytes (malformed / non-JSON noise) parse to nil so the reader can tell that apart
    /// from a genuine empty board or a reported error and show a generic parse-error state.
    func testMalformedOutputReturnsNil() {
        XCTAssertNil(FizzyCardsParser.parse("not json at all"))
    }

    /// A JSON object lacking the required `success` key is treated as malformed (nil), not as an error
    /// envelope — so genuinely unexpected output still routes to the reader's stderr/parse-error path.
    func testObjectWithoutSuccessKeyReturnsNil() {
        XCTAssertNil(FizzyCardsParser.parse(#"{ "foo": 1 }"#))
    }

    /// One malformed card (here, a missing `url`) is dropped rather than sinking the whole list — the
    /// pane still shows the good cards. `fizzy card list` has no field selection, so the parser can't
    /// assume every card carries every key it reads.
    func testMalformedCardIsSkippedNotFatal() {
        let json = """
        {
          "success": true,
          "data": [
            { "number": 1, "title": "good", "closed": false, "url": "https://app.fizzy.do/c/1" },
            { "number": 2, "title": "no url", "closed": false }
          ]
        }
        """

        XCTAssertEqual(FizzyCardsParser.parse(json), .cards([
            FizzyCard(number: 1, title: "good", closed: false,
                      url: URL(string: "https://app.fizzy.do/c/1")!)
        ]))
    }

    /// Leniency is strictly per *element*: a `data` that isn't an array at all still fails the outer
    /// decode to nil (the parse-error state), rather than being smoothed into an empty card list.
    func testNonArrayDataReturnsNil() {
        XCTAssertNil(FizzyCardsParser.parse(#"{ "success": true, "data": { "url": "https://x/1" } }"#))
    }

    // MARK: - LoginShellCLI.jsonObjectSlice

    /// `jsonObjectSlice` trims leading shell-rc noise a login-interactive shell can prepend, keeping the
    /// braced object so the parser still decodes it.
    func testJSONObjectSliceStripsLeadingNoise() {
        let noisy = Data("some rc chatter\n{\"success\":true,\"data\":[]}".utf8)
        let sliced = LoginShellCLI.jsonObjectSlice(of: noisy)
        XCTAssertEqual(String(decoding: sliced, as: UTF8.self), "{\"success\":true,\"data\":[]}")
    }

    /// With no brace pair, `jsonObjectSlice` returns the input untouched so the parser fails and the
    /// caller surfaces the error rather than this silently masking it.
    func testJSONObjectSliceWithoutBracesReturnsInput() {
        let data = Data("no braces here".utf8)
        XCTAssertEqual(LoginShellCLI.jsonObjectSlice(of: data), data)
    }

    // MARK: - FizzyCardsReader command building

    /// A plain board id is passed to `fizzy` single-quoted, so the shell treats it as one literal
    /// argument.
    func testCommandSingleQuotesBoardID() {
        XCTAssertEqual(
            FizzyCardsReader.command(boardID: "03g8w4j236qfpaqrgv1esriwt"),
            "fizzy card list --board '03g8w4j236qfpaqrgv1esriwt'")
    }

    /// A board id containing shell metacharacters is neutralized by the single-quoting — the id is
    /// user-entered and this string runs through a shell, so an embedded `;`/`$()` must not break out.
    /// An embedded single quote is closed, escaped (`'\''`), and reopened.
    func testCommandEscapesShellMetacharacters() {
        XCTAssertEqual(
            FizzyCardsReader.command(boardID: "a'; rm -rf ~ #"),
            #"fizzy card list --board 'a'\''; rm -rf ~ #'"#)
    }

    /// The parser is faithful (it returns closed cards too, proving `closed` is decoded), and the
    /// reader's `openCards` backstop drops the closed ones — the pane mirrors GitHub's "open issues".
    func testOpenCardsBackstopDropsClosedCards() {
        let json = """
        {
          "success": true,
          "data": [
            { "number": 1, "title": "open", "closed": false, "url": "https://app.fizzy.do/c/1" },
            { "number": 2, "title": "done", "closed": true, "url": "https://app.fizzy.do/c/2" }
          ]
        }
        """

        guard case .cards(let all) = FizzyCardsParser.parse(json) else {
            return XCTFail("expected .cards")
        }
        // Parser keeps both (faithful decode, documents that `closed` is read)…
        XCTAssertEqual(all.map(\.number), [1, 2])
        // …the reader's backstop keeps only the open one.
        XCTAssertEqual(FizzyCardsReader.openCards(all).map(\.number), [1])
    }
}
