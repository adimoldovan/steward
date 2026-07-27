import Foundation

/// The envelope every `fizzy` command wraps its payload in: `{"success":true,"data":…}` on success,
/// `{"success":false,"error":{"message":"…"}}` on a handled failure (bad id, auth, etc.). The rich
/// `breadcrumbs`/`meta`/`summary` keys `fizzy` also emits are ignored by `Decodable`.
///
/// `Payload` is whatever that command's `data` holds — a board object for `board show`, a card array for
/// `card list`. A parser that needs per-element leniency parameterizes it as `[Lenient<Element>]`.
///
/// `success` stays *required*, so genuinely non-envelope output (a JSON object without it) still fails to
/// decode — the "malformed output → nil" contract the parsers rely on for their parse-error state.
struct FizzyEnvelope<Payload: Decodable>: Decodable {
    let success: Bool
    let data: Payload?
    /// Decoded through `Lenient` so an `error` that isn't the expected object can't sink an
    /// otherwise-good envelope — the board path doesn't even read it.
    private let error: Lenient<APIError>?

    /// `fizzy`'s own `error.message` on a handled failure (`success:false`); nil otherwise.
    var errorMessage: String? { error?.value?.message }

    private struct APIError: Decodable {
        let message: String
    }
}
