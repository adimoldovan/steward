import XCTest
@testable import Steward

/// Unit tests for `IdleEvictionConfig` decoding — the policy is hand-editable JSON, so a
/// partial block must fill defaults rather than fail to decode.
final class IdleEvictionConfigTests: XCTestCase {
    private func decode(_ json: String) throws -> IdleEvictionConfig {
        try JSONDecoder().decode(IdleEvictionConfig.self, from: Data(json.utf8))
    }

    /// A full block decodes every field verbatim.
    func testDecodesFullBlock() throws {
        let config = try decode("""
        { "enabled": true, "foregroundIdleMinutes": 45, "outputQuietMinutes": 5 }
        """)
        XCTAssertEqual(config, IdleEvictionConfig(
            enabled: true, foregroundIdleMinutes: 45, outputQuietMinutes: 5))
    }

    /// A partial block fills the missing fields from defaults instead of throwing.
    func testPartialBlockFillsDefaults() throws {
        let config = try decode(#"{ "enabled": true }"#)
        XCTAssertTrue(config.enabled)
        XCTAssertEqual(config.foregroundIdleMinutes, 30)
        XCTAssertEqual(config.outputQuietMinutes, 2)
    }

    /// An empty object decodes to the disabled defaults.
    func testEmptyObjectDecodesToDefaults() throws {
        XCTAssertEqual(try decode("{}"), .disabled)
    }

    /// A block that omits `enabled` decodes it to the default (false): "added a block but
    /// forgot the switch" stays disabled, never accidentally enabled.
    func testEnabledAbsentDefaultsToDisabled() throws {
        let config = try decode(#"{ "foregroundIdleMinutes": 10 }"#)
        XCTAssertFalse(config.enabled)
        XCTAssertEqual(config.foregroundIdleMinutes, 10)
    }

    /// A nonsensical negative threshold from a hand-edited file falls back to the default
    /// rather than being honored — a negative would make every backgrounded session evict
    /// on the first sweep.
    func testNegativeThresholdsFallBackToDefaults() throws {
        let config = try decode("""
        { "enabled": true, "foregroundIdleMinutes": -5, "outputQuietMinutes": -1 }
        """)
        XCTAssertTrue(config.enabled)
        XCTAssertEqual(config.foregroundIdleMinutes, 30)
        XCTAssertEqual(config.outputQuietMinutes, 2)
    }

    /// Zero is a valid (aggressive) threshold and is preserved, not treated as invalid.
    func testZeroThresholdsAreKept() throws {
        let config = try decode("""
        { "enabled": true, "foregroundIdleMinutes": 0, "outputQuietMinutes": 0 }
        """)
        XCTAssertEqual(config.foregroundIdleMinutes, 0)
        XCTAssertEqual(config.outputQuietMinutes, 0)
    }
}
