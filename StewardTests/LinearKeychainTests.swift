import XCTest
import Security
@testable import Steward

/// Unit tests for `LinearKeychain.classify` (f-193): the pure mapping of a `SecItemCopyMatching` outcome
/// to a `ReadResult`. The Keychain I/O itself isn't exercised (it needs the real login keychain), but the
/// classification is the heart of the bug — a denied read (`errSecUserCanceled` after the ACL-trusted
/// bundle was rebuilt) used to be indistinguishable from an unconfigured key, so the sheet showed its
/// first-run setup prompt for a key that was actually stored.
final class LinearKeychainTests: XCTestCase {
    func testReadableKeyIsTrimmed() {
        let data = Data("  lin_api_abc  \n".utf8)
        XCTAssertEqual(LinearKeychain.classify(status: errSecSuccess, data: data), .key("lin_api_abc"))
    }

    func testMissingItemIsNotConfigured() {
        XCTAssertEqual(LinearKeychain.classify(status: errSecItemNotFound, data: nil), .notConfigured)
    }

    func testBlankStoredItemIsNotConfigured() {
        let data = Data("   \n".utf8)
        XCTAssertEqual(LinearKeychain.classify(status: errSecSuccess, data: data), .notConfigured)
    }

    func testSuccessWithNoDataIsNotConfigured() {
        XCTAssertEqual(LinearKeychain.classify(status: errSecSuccess, data: nil), .notConfigured)
    }

    /// A stored payload that isn't valid UTF-8 can't become a key, so it reads as unconfigured rather than
    /// crashing or surfacing garbage.
    func testUndecodableDataIsNotConfigured() {
        let data = Data([0xFF, 0xFE, 0xFD])
        XCTAssertEqual(LinearKeychain.classify(status: errSecSuccess, data: data), .notConfigured)
    }

    /// Any non-success status other than "not found" — not just the enumerated denial codes — is `.denied`,
    /// so an unexpected failure never masquerades as an unconfigured key.
    func testUnknownFailureIsDenied() {
        XCTAssertEqual(LinearKeychain.classify(status: errSecDecode, data: nil), .denied(errSecDecode))
    }

    /// The regression: a user-cancelled/denied read is `.denied`, NOT `.notConfigured`, so the caller can
    /// say "macOS denied access" rather than "no key set".
    func testUserCanceledIsDenied() {
        XCTAssertEqual(LinearKeychain.classify(status: errSecUserCanceled, data: nil), .denied(errSecUserCanceled))
    }

    func testAuthFailureIsDenied() {
        XCTAssertEqual(LinearKeychain.classify(status: errSecAuthFailed, data: nil), .denied(errSecAuthFailed))
        XCTAssertEqual(LinearKeychain.classify(status: errSecInteractionNotAllowed, data: nil),
                       .denied(errSecInteractionNotAllowed))
    }
}
