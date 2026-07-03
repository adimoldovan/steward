import Foundation

/// One Fizzy card as shown in the issues pane when a workspace's issue source is Fizzy (#95).
///
/// Decoded from an element of `fizzy card list --board <id>`'s `data` array — the field names match
/// `fizzy`'s JSON keys so a plain `JSONDecoder` maps them with no `CodingKeys`. The response carries
/// many more keys per card (board, creator, reactions, …); `Decodable` ignores the ones not declared
/// here. Kept a plain value (no view or process coupling) so `FizzyCardsParser` can build it from raw
/// JSON and the parser tests can assert on it directly — mirroring `GitHubIssue`.
struct FizzyCard: Identifiable, Equatable, Decodable {
    /// The card's number (the `#37` a person recognises, and what `fizzy card show <number>` takes).
    /// Unique within a board, so it doubles as the `Identifiable` id for the `List`.
    let number: Int
    let title: String
    /// Whether the card is closed. The default `card list` returns the board's open cards, but this is
    /// decoded (and closed cards filtered out in `FizzyCardsReader`) as a backstop so a closed card
    /// can't slip into the pane if the CLI default ever changes.
    let closed: Bool
    /// The `https://app.fizzy.do/…/cards/<number>` URL, opened in the browser on click.
    let url: URL

    var id: Int { number }

    /// Lift into the source-agnostic `Issue` (#96) so a card behaves like any other issue in the pane and
    /// the "open in a new worktree" action. The worktree name is `card-fz-<number>` — the parallel to
    /// GitHub's `issue-gh-N` and PRs' `pr-N`, with the `fz` token labelling the source (#f-70) so the
    /// branch reads as a Fizzy card at a glance in the sidebar and in git. Fizzy cards carry no labels, so
    /// `labels` is empty; `isOpen` is `!closed` (the reader already filters closed cards out).
    func toIssue() -> Issue {
        Issue(
            number: number,
            title: title,
            isOpen: !closed,
            url: url,
            labels: [],
            worktreeName: "card-fz-\(number)"
        )
    }
}
