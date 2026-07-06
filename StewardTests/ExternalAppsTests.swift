import XCTest
@testable import Steward

/// Unit tests for `ExternalApps` — the pure command builders behind the external-app toolbar bridges
/// (#12). Only the argument-building logic is exercised here; actually launching VS Code / iTerm2 is a
/// side effect covered by the manual acceptance check, not the unit suite.
final class ExternalAppsTests: XCTestCase {
    /// The VS Code command runs `code <dir>` through a login+interactive shell so the CLI resolves on
    /// the user's PATH (a GUI app's minimal PATH wouldn't find it).
    func testVSCodeCommandRunsCodeThroughLoginShell() {
        let command = ExternalApps.vscodeCommand(forDirectory: "/Users/x/proj", shell: "/bin/zsh")

        XCTAssertEqual(command.executableURL, URL(fileURLWithPath: "/bin/zsh"))
        XCTAssertEqual(command.arguments, ["-l", "-i", "-c", "code '/Users/x/proj'"])
    }

    /// The command honors the passed-in shell rather than hardcoding one.
    func testVSCodeCommandUsesGivenShell() {
        let command = ExternalApps.vscodeCommand(forDirectory: "/Users/x/proj", shell: "/opt/homebrew/bin/fish")

        XCTAssertEqual(command.executableURL, URL(fileURLWithPath: "/opt/homebrew/bin/fish"))
    }

    /// A path with spaces is single-quoted so the shell treats it as one argument.
    func testVSCodeCommandQuotesPathWithSpaces() {
        let command = ExternalApps.vscodeCommand(forDirectory: "/Users/x/My Project", shell: "/bin/zsh")

        XCTAssertEqual(command.arguments.last, "code '/Users/x/My Project'")
    }

    /// A path containing a single quote is escaped as `'\''`, so it can't break out of the quoting.
    func testVSCodeCommandEscapesSingleQuoteInPath() {
        let command = ExternalApps.vscodeCommand(forDirectory: "/Users/x/it's mine", shell: "/bin/zsh")

        XCTAssertEqual(command.arguments.last, "code '/Users/x/it'\\''s mine'")
    }

    /// The iTerm2 command launches via `/usr/bin/open -a iTerm <dir>`, passing the directory as a
    /// distinct argument (no shell quoting needed — `open` gets it verbatim).
    func testITermCommandOpensDirectory() {
        let command = ExternalApps.itermCommand(forDirectory: "/Users/x/My Project")

        XCTAssertEqual(command.executableURL, URL(fileURLWithPath: "/usr/bin/open"))
        XCTAssertEqual(command.arguments, ["-a", "iTerm", "/Users/x/My Project"])
    }

    /// `singleQuoted` wraps a plain string in single quotes.
    func testSingleQuotedWrapsPlainString() {
        XCTAssertEqual(ExternalApps.singleQuoted("abc"), "'abc'")
    }

    /// `singleQuoted` escapes each embedded single quote as `'\''` (close, escaped quote, reopen).
    func testSingleQuotedEscapesEmbeddedQuote() {
        XCTAssertEqual(ExternalApps.singleQuoted("a'b"), "'a'\\''b'")
    }

    /// A failure with stderr uses the (trimmed) stderr as the detail — it names the real reason.
    func testFailureMessagePrefersStderr() {
        let message = ExternalApps.failureMessage(
            action: "open VS Code", stderr: "zsh: command not found: code\n", exitCode: 127)

        XCTAssertEqual(message, "Couldn't open VS Code: zsh: command not found: code")
    }

    /// A failure with no stderr falls back to naming the exit code, so the message is never empty.
    func testFailureMessageFallsBackToExitCode() {
        let message = ExternalApps.failureMessage(action: "open iTerm2", stderr: "", exitCode: 1)

        XCTAssertEqual(message, "Couldn't open iTerm2: exit code 1")
    }

    /// Whitespace-only stderr is treated as empty and falls back to the exit code (no blank detail).
    func testFailureMessageTreatsWhitespaceStderrAsEmpty() {
        let message = ExternalApps.failureMessage(action: "open iTerm2", stderr: "   \n", exitCode: 2)

        XCTAssertEqual(message, "Couldn't open iTerm2: exit code 2")
    }

    // MARK: - openWebURL allow-list (f-89)

    /// An `https` URL — every real GitHub PR/issue and Fizzy link — is openable.
    func testIsOpenableWebURLAllowsHTTPS() {
        XCTAssertTrue(ExternalApps.isOpenableWebURL(URL(string: "https://github.com/a/b/pull/1")!))
    }

    /// `http` is allowed too, per the card — still a browser link, just not TLS.
    func testIsOpenableWebURLAllowsHTTP() {
        XCTAssertTrue(ExternalApps.isOpenableWebURL(URL(string: "http://example.com")!))
    }

    /// The scheme match is case-insensitive (`HTTPS` is the same scheme as `https`).
    func testIsOpenableWebURLAllowsUppercaseScheme() {
        XCTAssertTrue(ExternalApps.isOpenableWebURL(URL(string: "HTTPS://github.com")!))
    }

    /// A `file://` URL is rejected — this is the case the guard exists for (opening a local file).
    func testIsOpenableWebURLRejectsFileScheme() {
        XCTAssertFalse(ExternalApps.isOpenableWebURL(URL(string: "file:///etc/passwd")!))
    }

    /// A custom app scheme is rejected — it would hand off to a scheme handler instead of a browser.
    func testIsOpenableWebURLRejectsCustomScheme() {
        XCTAssertFalse(ExternalApps.isOpenableWebURL(URL(string: "steward://do-something")!))
        XCTAssertFalse(ExternalApps.isOpenableWebURL(URL(string: "mailto:x@example.com")!))
    }

    /// A scheme-less (relative) URL has no scheme to trust, so it's rejected.
    func testIsOpenableWebURLRejectsSchemelessURL() {
        XCTAssertFalse(ExternalApps.isOpenableWebURL(URL(string: "github.com/a/b")!))
    }
}
