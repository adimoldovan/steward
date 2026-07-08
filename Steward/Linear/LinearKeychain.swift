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

    /// The stored API key, or nil when none is saved (or the read fails). Trimmed and empty-collapsed so a
    /// blank item reads as "not configured".
    static func read() -> String? {
        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: account,
            kSecReturnData as String: true,
            kSecMatchLimit as String: kSecMatchLimitOne,
        ]
        var item: CFTypeRef?
        guard SecItemCopyMatching(query as CFDictionary, &item) == errSecSuccess,
              let data = item as? Data,
              let key = String(data: data, encoding: .utf8) else {
            return nil
        }
        let trimmed = key.trimmingCharacters(in: .whitespacesAndNewlines)
        return trimmed.isEmpty ? nil : trimmed
    }

    /// Whether a non-empty key is stored.
    static var isConfigured: Bool { read() != nil }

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
