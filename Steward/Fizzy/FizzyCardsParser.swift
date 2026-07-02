import Foundation

/// Decodes `fizzy card list --board <id>` output into cards for the issues pane (#95).
///
/// Kept as plain, isolation-free static logic so it's unit-testable without spawning `fizzy` or a view
/// (mirrors `GitHubIssuesParser`). `FizzyCardsReader` runs `fizzy` and feeds the raw stdout here.
///
/// Unlike `gh` (which emits a bare JSON array), `fizzy` wraps its payload in an envelope:
/// `{"success":true,"data":[…cards…]}` on success, or `{"success":false,"error":{"message":"…"}}` on a
/// handled failure (bad board id, auth, etc.). So the parse distinguishes three outcomes: a decoded
/// card list, an API error carrying `fizzy`'s own message, or `nil` when the bytes weren't the expected
/// JSON at all (so the caller can show a generic parse-error state).
enum FizzyCardsParser {
    /// What a successful decode of the envelope resolved to — either the cards or the API's error text.
    enum Outcome: Equatable {
        /// `success:true`: the board's cards (empty for a board with none — distinct from an error).
        case cards([FizzyCard])
        /// `success:false`: `fizzy`'s own `error.message`, surfaced verbatim in the empty state.
        case apiError(String)
    }

    /// The `fizzy` response envelope. Only the fields the pane needs are declared; the rich
    /// `breadcrumbs`/`meta`/`summary` keys `fizzy` also emits are ignored by `Decodable`.
    ///
    /// A hand-written `init(from:)` (rather than the synthesized one) so `data` decodes *leniently* —
    /// a single card missing a required key is dropped instead of failing the whole array. Unlike the
    /// GitHub reader, which pins its field set with `gh --json number,title,…`, `fizzy card list` has no
    /// field selection, so the pane can't guarantee every card carries every key it reads; without this,
    /// one odd card would collapse the entire board to a parse-error state. `success` stays *required*
    /// so genuinely non-envelope output (a JSON object without it) still fails to `nil` — the "malformed
    /// output" contract `parse` relies on.
    private struct Envelope: Decodable {
        let success: Bool
        /// The successfully-decoded cards (malformed elements already dropped); empty on an error
        /// envelope or a board with no cards.
        let cards: [FizzyCard]
        /// `fizzy`'s error message on a handled failure (`success:false`); nil otherwise.
        let errorMessage: String?

        private enum CodingKeys: String, CodingKey {
            case success, data, error
        }

        init(from decoder: Decoder) throws {
            let container = try decoder.container(keyedBy: CodingKeys.self)
            success = try container.decode(Bool.self, forKey: .success)
            let lenient = try container.decodeIfPresent([LenientCard].self, forKey: .data) ?? []
            cards = lenient.compactMap(\.card)
            errorMessage = try container.decodeIfPresent(APIError.self, forKey: .error)?.message
        }

        struct APIError: Decodable {
            let message: String?
        }
    }

    /// A card that decodes to `nil` instead of throwing when it's malformed (a missing required key, a
    /// bad `url`), so decoding the `data` array skips the bad element rather than failing the whole list.
    private struct LenientCard: Decodable {
        let card: FizzyCard?

        init(from decoder: Decoder) throws {
            card = try? FizzyCard(from: decoder)
        }
    }

    /// Parse `fizzy`'s JSON envelope. Returns the outcome, or `nil` if the bytes weren't a decodable
    /// envelope (malformed output / non-JSON noise), so the caller can tell that apart from a genuine
    /// empty board (`success:true, data:[]` → `.cards([])`) or a reported error.
    static func parse(_ output: Data) -> Outcome? {
        guard let envelope = try? JSONDecoder().decode(Envelope.self, from: output) else { return nil }
        if envelope.success {
            return .cards(envelope.cards)
        }
        return .apiError(envelope.errorMessage ?? "Fizzy returned an error.")
    }

    /// Convenience for callers (and tests) holding the output as text.
    static func parse(_ output: String) -> Outcome? {
        parse(Data(output.utf8))
    }
}
