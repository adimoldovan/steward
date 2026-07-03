import XCTest
@testable import Steward

/// Unit tests for `GitHubRemoteURL.parse` (#63) — turning the git remote strings the header's browse
/// link is derived from into a repo web URL. Pure string logic, so it's exercised directly without
/// spawning git.
final class GitHubRemoteURLTests: XCTestCase {
    /// The SCP-like SSH form git prints for `git@github.com:owner/repo.git` — the common case for this
    /// repo's own origin. The `git@` user and `.git` suffix are stripped, host and path preserved.
    func testParsesScpSSHForm() {
        XCTAssertEqual(
            GitHubRemoteURL.parse(remote: "git@github.com:adimoldovan/steward.git"),
            URL(string: "https://github.com/adimoldovan/steward")
        )
    }

    /// The SCP form without a trailing `.git` still resolves.
    func testParsesScpSSHFormWithoutGitSuffix() {
        XCTAssertEqual(
            GitHubRemoteURL.parse(remote: "git@github.com:adimoldovan/steward"),
            URL(string: "https://github.com/adimoldovan/steward")
        )
    }

    /// The HTTPS remote form, with the `.git` suffix stripped.
    func testParsesHTTPSForm() {
        XCTAssertEqual(
            GitHubRemoteURL.parse(remote: "https://github.com/adimoldovan/steward.git"),
            URL(string: "https://github.com/adimoldovan/steward")
        )
    }

    /// HTTPS without the `.git` suffix and with a trailing slash — both trimmed to the same base.
    func testParsesHTTPSFormWithTrailingSlash() {
        XCTAssertEqual(
            GitHubRemoteURL.parse(remote: "https://github.com/adimoldovan/steward/"),
            URL(string: "https://github.com/adimoldovan/steward")
        )
    }

    /// The `ssh://` URL form, whose `git@` user is stripped like the SCP form's.
    func testParsesSSHURLForm() {
        XCTAssertEqual(
            GitHubRemoteURL.parse(remote: "ssh://git@github.com/adimoldovan/steward.git"),
            URL(string: "https://github.com/adimoldovan/steward")
        )
    }

    /// The `git://` scheme (documented in `parse`) resolves through the same URL branch as `ssh://`.
    func testParsesGitScheme() {
        XCTAssertEqual(
            GitHubRemoteURL.parse(remote: "git://github.com/adimoldovan/steward.git"),
            URL(string: "https://github.com/adimoldovan/steward")
        )
    }

    /// An explicit port on a URL-form remote is dropped — the output is always https, where an ssh port
    /// would be meaningless (and produce a bogus `https://host:22/…`).
    func testDropsExplicitPort() {
        XCTAssertEqual(
            GitHubRemoteURL.parse(remote: "ssh://git@github.com:22/adimoldovan/steward.git"),
            URL(string: "https://github.com/adimoldovan/steward")
        )
    }

    /// The output scheme is always https, even when the remote came in over plain http.
    func testUpgradesHTTPToHTTPS() {
        XCTAssertEqual(
            GitHubRemoteURL.parse(remote: "http://github.com/adimoldovan/steward.git"),
            URL(string: "https://github.com/adimoldovan/steward")
        )
    }

    /// A GitHub Enterprise host is preserved rather than pinned to github.com.
    func testKeepsEnterpriseHost() {
        XCTAssertEqual(
            GitHubRemoteURL.parse(remote: "git@github.example.com:team/project.git"),
            URL(string: "https://github.example.com/team/project")
        )
    }

    /// Surrounding whitespace/newlines (as `git remote get-url` prints them) are trimmed.
    func testTrimsWhitespace() {
        XCTAssertEqual(
            GitHubRemoteURL.parse(remote: "  git@github.com:adimoldovan/steward.git\n"),
            URL(string: "https://github.com/adimoldovan/steward")
        )
    }

    /// Strings that aren't a recognisable `owner/repo` remote yield nil, so the header hides the link.
    func testRejectsUnrecognisedRemotes() {
        XCTAssertNil(GitHubRemoteURL.parse(remote: ""))
        XCTAssertNil(GitHubRemoteURL.parse(remote: "   "))
        // Host but no owner/repo path.
        XCTAssertNil(GitHubRemoteURL.parse(remote: "git@github.com:steward.git"))
        XCTAssertNil(GitHubRemoteURL.parse(remote: "https://github.com/adimoldovan"))
    }
}
