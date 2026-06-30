/// Global, opt-in policy for reclaiming idle background sessions, stored as an optional
/// `idleEviction` block in `~/.config/steward/workspaces.json` (issue #17). The block is
/// hand-editable, so a partial object fills the missing fields from `disabled`'s defaults
/// rather than failing to decode.
///
/// A session is reclaimed only when it has been out of the foreground for
/// `foregroundIdleMinutes` *and* produced no pty output for `outputQuietMinutes` — the AND
/// guards against stopping a quiet-but-mid-task `claude`.
struct IdleEvictionConfig: Codable, Equatable {
    /// Master switch. Default (and absent-block) value is `false`: pure opt-in.
    var enabled: Bool
    /// Minutes a workspace must be out of the foreground before it can be reclaimed.
    var foregroundIdleMinutes: Int
    /// Minutes without any pty output (either pane) before it can be reclaimed.
    var outputQuietMinutes: Int

    init(enabled: Bool, foregroundIdleMinutes: Int, outputQuietMinutes: Int) {
        self.enabled = enabled
        self.foregroundIdleMinutes = foregroundIdleMinutes
        self.outputQuietMinutes = outputQuietMinutes
    }

    init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        enabled = try container.decodeIfPresent(Bool.self, forKey: .enabled)
            ?? Self.disabled.enabled
        // A hand-edited file can carry a nonsensical negative threshold. A negative makes
        // `isSessionIdle`'s `elapsed >= threshold` always true, silently turning a typo
        // (`-5` for `5`) into immediate eviction of every backgrounded session. Fold the
        // missing-key and invalid-negative cases together: both fall back to the safe
        // default for that field. Zero is a valid (if aggressive) "evict as soon as quiet"
        // choice and is kept.
        foregroundIdleMinutes = Self.nonNegativeOrDefault(
            try container.decodeIfPresent(Int.self, forKey: .foregroundIdleMinutes),
            default: Self.disabled.foregroundIdleMinutes)
        outputQuietMinutes = Self.nonNegativeOrDefault(
            try container.decodeIfPresent(Int.self, forKey: .outputQuietMinutes),
            default: Self.disabled.outputQuietMinutes)
    }

    /// A decoded threshold that is present and non-negative, else `fallback`.
    private static func nonNegativeOrDefault(_ value: Int?, default fallback: Int) -> Int {
        guard let value, value >= 0 else { return fallback }
        return value
    }

    /// The policy when no block is present: off, with conservative thresholds ready for the
    /// user to flip `enabled: true`.
    static let disabled = IdleEvictionConfig(
        enabled: false, foregroundIdleMinutes: 30, outputQuietMinutes: 2)
}
