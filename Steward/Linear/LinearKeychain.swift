import Foundation
import Security

/// Stores the user's Linear personal API key in the macOS login keychain (f-117).
///
/// The Linear worktree source needs a personal API key to call Linear's API, and — unlike `gh`/`fizzy`,
/// whose CLIs carry their own auth — there's no CLI to defer to, so the app holds the secret itself. It
/// lives in the Keychain rather than the hand-editable `workspaces.json` so a token never sits in a
/// config file.
///
/// A generic-password item on the *legacy* file-based keychain (no `kSecUseDataProtectionKeychain`),
/// keyed by a fixed service string rather than a bundle-id-derived one, so the same key is reachable from
/// both the Debug (`…Steward.debug`) and Release (`…Steward`) builds instead of being siloed per bundle
/// id. macOS may prompt once when the *other* build first reads an item the first one created; that's the
/// accepted cost of one shared key over two per-build keys.
enum LinearKeychain {
    /// The generic-password service string. Fixed (not bundle-id-derived) so both builds share one item.
    private static let service = "com.adimoldovan.Steward.linear"
    /// A single fixed account — there's one Linear key for the app, not one per user.
    private static let account = "api-key"

    /// The outcome of reading the stored key. Distinguishes "no key" from "a key is there but macOS won't
    /// hand it over" (f-193) — the two used to both surface as `nil`, so a denied read masqueraded as a
    /// fresh install and the sheet showed its first-run setup prompt for a key that was actually stored.
    enum ReadResult: Equatable {
        /// A non-empty key was read successfully.
        case key(String)
        /// No item is stored (`errSecItemNotFound`), or the stored item is blank.
        case notConfigured
        /// An item exists but macOS refused to return its data — e.g. `errSecUserCanceled` /
        /// `errSecAuthFailed` / `errSecInteractionNotAllowed` when the ACL-trusted bundle was rebuilt.
        case denied(OSStatus)
    }

    /// The stored API key, or why there's none. Trimmed and empty-collapsed so a blank item reads as
    /// `.notConfigured`. Any read failure other than "not found" is surfaced as `.denied` rather than
    /// swallowed, so callers can tell a Keychain denial apart from an unconfigured key.
    static func read() -> ReadResult {
        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: account,
            kSecReturnData as String: true,
            kSecMatchLimit as String: kSecMatchLimitOne,
        ]
        var item: CFTypeRef?
        let status = SecItemCopyMatching(query as CFDictionary, &item)
        return classify(status: status, data: item as? Data)
    }

    /// Pure classification of a `SecItemCopyMatching` outcome — split out so the
    /// denial-vs-not-configured decision (the heart of f-193) is unit-testable without the Keychain.
    /// `errSecItemNotFound` and an empty/blank/undecodable payload are `.notConfigured`; any other failure
    /// status is `.denied`; a non-empty decodable payload is `.key` (trimmed).
    static func classify(status: OSStatus, data: Data?) -> ReadResult {
        guard status == errSecSuccess else {
            return status == errSecItemNotFound ? .notConfigured : .denied(status)
        }
        guard let data, let key = String(data: data, encoding: .utf8) else {
            return .notConfigured
        }
        let trimmed = key.trimmingCharacters(in: .whitespacesAndNewlines)
        return trimmed.isEmpty ? .notConfigured : .key(trimmed)
    }

    /// The stored key's readability, for UI that must tell "not set up yet" apart from "set up but macOS
    /// won't hand the key over". Carries no secret, unlike `ReadResult`.
    enum Status: Equatable {
        case configured
        case notConfigured
        case denied
    }

    /// Classify the current read for the UI (drops the key payload and the specific `OSStatus`).
    static var status: Status {
        switch read() {
        case .key: return .configured
        case .notConfigured: return .notConfigured
        case .denied: return .denied
        }
    }

    /// Save `key` (trimmed), replacing any existing item. A blank key deletes the item instead, so
    /// "clear the field and save" reverts to unconfigured. Returns whether the store now holds `key`.
    @discardableResult
    static func save(_ key: String) -> Bool {
        let trimmed = key.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return delete() }
        let data = Data(trimmed.utf8)
        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: account,
        ]
        let status = SecItemUpdate(query as CFDictionary,
                                   [kSecValueData as String: data] as CFDictionary)
        if status == errSecSuccess { return true }
        if status == errSecItemNotFound {
            var add = query
            add[kSecValueData as String] = data
            return SecItemAdd(add as CFDictionary, nil) == errSecSuccess
        }
        return false
    }

    /// Remove the stored key. Returns whether it's gone afterward (a successful delete or already absent).
    @discardableResult
    static func delete() -> Bool {
        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: account,
        ]
        let status = SecItemDelete(query as CFDictionary)
        return status == errSecSuccess || status == errSecItemNotFound
    }
}
