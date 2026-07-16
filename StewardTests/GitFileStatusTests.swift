import XCTest
@testable import Steward

/// Unit tests for `GitFileStatus`'s derived display/URL logic — the bits the changed-files row (#28)
/// relies on, kept on the model so they're testable without a view.
final class GitFileStatusTests: XCTestCase {
    private func status(_ kind: GitFileStatus.Kind, _ path: String, original: String? = nil) -> GitFileStatus {
        GitFileStatus(kind: kind, path: path, originalPath: original)
    }

    /// `url(under:)` joins the repo-relative path onto the repo root — the resolution that lets a
    /// row open the right file even when the workspace is a subdirectory of the repo.
    func testURLResolvesAgainstRepoRoot() {
        let repoRoot = URL(fileURLWithPath: "/repo", isDirectory: true)
        let url = status(.modified, "sub/file.swift").url(under: repoRoot)

        XCTAssertEqual(url.standardizedFileURL, URL(fileURLWithPath: "/repo/sub/file.swift").standardizedFileURL)
    }

    /// Most kinds point at a real file and are openable.
    func testModifiedIsOpenable() {
        XCTAssertTrue(status(.modified, "a.swift").isOpenable)
        XCTAssertTrue(status(.untracked, "a.swift").isOpenable)
        XCTAssertTrue(status(.renamed, "new.swift", original: "old.swift").isOpenable)
    }

    /// A deleted file is gone, so its *source* isn't openable — even though its diff still is (f-175).
    func testDeletedIsNotOpenable() {
        XCTAssertFalse(status(.deleted, "gone.swift").isOpenable)
    }

    /// An untracked directory (collapsed by git to a trailing-slash entry) isn't openable.
    func testUntrackedDirectoryIsNotOpenable() {
        XCTAssertFalse(status(.untracked, "newdir/").isOpenable)
    }

    /// A path that wasn't valid UTF-8 (`pathIsValid == false`, #36) isn't openable even for an
    /// otherwise-openable kind — its lossy path can't resolve to the real on-disk file.
    func testNonUTF8PathIsNotOpenable() {
        let status = GitFileStatus(kind: .modified, path: "caf\u{FFFD}.txt", originalPath: nil, pathIsValid: false)

        XCTAssertFalse(status.isOpenable)
    }

    /// Every kind that points at a resolvable path has a viewable diff (f-175) — including a deleted
    /// file, whose source is gone but whose deletion `git diff` renders fine.
    func testDiffViewableKinds() {
        XCTAssertTrue(status(.modified, "a.swift").isDiffViewable)
        XCTAssertTrue(status(.added, "a.swift").isDiffViewable)
        XCTAssertTrue(status(.untracked, "a.swift").isDiffViewable)
        XCTAssertTrue(status(.renamed, "new.swift", original: "old.swift").isDiffViewable)
        XCTAssertTrue(status(.copied, "copy.swift", original: "orig.swift").isDiffViewable)
        XCTAssertTrue(status(.typeChanged, "a.swift").isDiffViewable)
        XCTAssertTrue(status(.conflicted, "a.swift").isDiffViewable)
        XCTAssertTrue(status(.deleted, "gone.swift").isDiffViewable)
    }

    /// The two genuinely un-diffable cases (f-175): an untracked directory git can't diff as a single
    /// file, and a non-UTF-8 path that can't resolve to its real on-disk file (#36).
    func testUntrackedDirectoryIsNotDiffViewable() {
        XCTAssertFalse(status(.untracked, "newdir/").isDiffViewable)
    }

    func testNonUTF8PathIsNotDiffViewable() {
        let status = GitFileStatus(kind: .modified, path: "caf\u{FFFD}.txt", originalPath: nil, pathIsValid: false)

        XCTAssertFalse(status.isDiffViewable)
    }

    /// `displayName` is the last path component.
    func testDisplayNameIsLastComponent() {
        XCTAssertEqual(status(.modified, "sub/dir/file.swift").displayName, "file.swift")
    }

    /// `displayName` drops a trailing slash so an untracked directory shows its own name.
    func testDisplayNameDropsTrailingSlash() {
        XCTAssertEqual(status(.untracked, "sub/newdir/").displayName, "newdir")
    }

    /// `directory` is the parent path, or `nil` for a file at the repo root.
    func testDirectory() {
        XCTAssertEqual(status(.modified, "sub/dir/file.swift").directory, "sub/dir")
        XCTAssertNil(status(.modified, "top.swift").directory)
    }
}
