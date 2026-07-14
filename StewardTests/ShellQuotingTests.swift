import XCTest
@testable import Steward

/// `ShellQuoting.singleQuoted` — the shared POSIX single-quote idiom (f-187).
final class ShellQuotingTests: XCTestCase {
    /// A plain string is wrapped in single quotes, so the shell treats it as one literal word.
    func testWrapsPlainString() {
        XCTAssertEqual(ShellQuoting.singleQuoted("abc"), "'abc'")
    }

    /// An empty string still yields a well-formed empty quoted word.
    func testWrapsEmptyString() {
        XCTAssertEqual(ShellQuoting.singleQuoted(""), "''")
    }

    /// Each embedded single quote is closed, escaped (`'\''`), and reopened — the standard POSIX idiom.
    func testEscapesEmbeddedQuote() {
        XCTAssertEqual(ShellQuoting.singleQuoted("a'b"), "'a'\\''b'")
    }

    /// Shell metacharacters are neutralized: single quotes disable every expansion, so nothing can
    /// break out of the quoted word.
    func testNeutralizesShellMetacharacters() {
        XCTAssertEqual(
            ShellQuoting.singleQuoted("a'; rm -rf ~ #"),
            #"'a'\''; rm -rf ~ #'"#)
    }
}
