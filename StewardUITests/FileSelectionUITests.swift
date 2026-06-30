import AppKit
import XCTest

/// End-to-end UI tests for the file browser → viewer selection path, driving the real app.
///
/// These exist because the editor-reuse rework (#21) is AppKit/SwiftUI wiring that unit tests
/// can't reach: the failure mode — clicking a file in the sidebar not opening it — only appears
/// when SwiftUI actually drives `List(selection:)` and the `NSViewControllerRepresentable`
/// lifecycle in a running app. The app is pointed at a throwaway config whose single workspace
/// is *this repo* (via `STEWARD_CONFIG_PATH`), so there are real files to click.
final class FileSelectionUITests: XCTestCase {
    private var configDirectory: URL!

    /// Generous: the first accessibility snapshot of this app's tree can be slow and variable.
    private let uiTimeout: TimeInterval = 120

    override func setUpWithError() throws {
        continueAfterFailure = false
    }

    override func tearDownWithError() throws {
        if let configDirectory {
            try? FileManager.default.removeItem(at: configDirectory)
        }
    }

    /// Launch the app with its workspace list pointed at a temp config that contains one
    /// workspace: this repository. Returns the launched app.
    private func launchAppRootedAtRepo() throws -> XCUIApplication {
        // `#filePath` is .../steward/StewardUITests/FileSelectionUITests.swift — strip the file
        // and the StewardUITests dir to get the repo root, so this isn't tied to one machine.
        let repoRoot = URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent()
            .deletingLastPathComponent()

        let directory = FileManager.default.temporaryDirectory
            .appendingPathComponent("steward-uitests-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        configDirectory = directory

        let configURL = directory.appendingPathComponent("workspaces.json")
        let config = """
        { "workspaces": [
            { "id": "test-repo", "name": "Steward", "path": "\(repoRoot.path)", "type": "code" }
        ] }
        """
        try config.write(to: configURL, atomically: true, encoding: .utf8)

        let app = XCUIApplication()
        app.launchEnvironment["STEWARD_CONFIG_PATH"] = configURL.path
        app.launchEnvironment["STEWARD_UI_TESTING"] = "1"
        app.launch()
        return app
    }

    /// The sidebar row for `name` (a top-level repo entry). Rows surface as `StaticText` with a
    /// `file-row-<name>` identifier — querying that specific type keeps the snapshot fast.
    private func fileRow(_ name: String, in app: XCUIApplication) -> XCUIElement {
        app.staticTexts["file-row-\(name)"]
    }

    /// The viewer tab for `name`, identified by `file-tab-<name>`.
    private func fileTab(_ name: String, in app: XCUIApplication) -> XCUIElement {
        app.descendants(matching: .any).matching(identifier: "file-tab-\(name)").firstMatch
    }

    /// Select the file row for `name` by clicking *on the file-name text* — exactly what a user
    /// does with the mouse. This is the real regression surface: clicking the name text must select
    /// and open the file, not just clicking the empty part of the row away from the text.
    private func clickFileRow(_ name: String, in app: XCUIApplication) {
        let row = fileRow(name, in: app)
        XCTAssertTrue(row.waitForExistence(timeout: uiTimeout), "file browser never listed \(name)")
        row.click()
    }

    /// Double-click *on the file-name text* to pin the file as a permanent tab.
    private func doubleClickFileRow(_ name: String, in app: XCUIApplication) {
        let row = fileRow(name, in: app)
        XCTAssertTrue(row.waitForExistence(timeout: uiTimeout), "file browser never listed \(name)")
        row.doubleClick()
    }

    /// The core regression, end to end, driven by clicking *on the file-name text*:
    ///
    /// 1. A single click on a file's name opens it as a tab — the bug was that clicking the name
    ///    text did nothing, only clicking the empty part of the row away from the text worked.
    /// 2. A single click on a second file switches to it (exercising the editor-reuse `setText`
    ///    path from #21, not a controller rebuild).
    /// 3. A double click *pins* a file as a permanent tab, and that pinned tab then survives opening
    ///    another file in the preview slot — proving the double-click-to-pin wiring still works after
    ///    selection moved off the List's native row-click onto explicit row taps.
    func testSelectingFilesOpensAndSwitchesTabs() throws {
        let app = try launchAppRootedAtRepo()

        clickFileRow("README.md", in: app)
        XCTAssertTrue(
            fileTab("README.md", in: app).waitForExistence(timeout: uiTimeout),
            "clicking the README.md name did not open a tab — file selection is broken"
        )

        clickFileRow("AGENTS.md", in: app)
        XCTAssertTrue(
            fileTab("AGENTS.md", in: app).waitForExistence(timeout: uiTimeout),
            "switching to AGENTS.md did not open its tab"
        )

        // Double-click pins project.yml as its own tab (the others so far were preview tabs).
        doubleClickFileRow("project.yml", in: app)
        XCTAssertTrue(
            fileTab("project.yml", in: app).waitForExistence(timeout: uiTimeout),
            "double-clicking project.yml did not open its tab"
        )

        // Opening another file reuses the single preview slot; a *pinned* tab must persist. If
        // project.yml had stayed a mere preview, this single click would have replaced it.
        clickFileRow("README.md", in: app)
        XCTAssertTrue(
            fileTab("README.md", in: app).waitForExistence(timeout: uiTimeout),
            "re-opening README.md did not show its tab"
        )
        XCTAssertTrue(
            fileTab("project.yml", in: app).exists,
            "pinned project.yml tab vanished when another file opened — double-click did not pin it"
        )
    }

    /// #32, end to end: the hover-revealed copy button copies the row's workspace-relative path to
    /// the pasteboard, and must **not** also select/open the file. The gestures were deliberately
    /// scoped to the name region so the button has its own hit area — this proves clicking it does
    /// the copy without falling through to selection, which only a running app can exercise.
    func testCopyButtonCopiesRelativePathWithoutOpeningFile() throws {
        let app = try launchAppRootedAtRepo()

        // Reveal the hover-only copy button by moving the pointer over the row.
        let row = fileRow("README.md", in: app)
        XCTAssertTrue(row.waitForExistence(timeout: uiTimeout), "file browser never listed README.md")
        row.hover()

        // The button exists in the tree even while transparent; wait until hovering makes it
        // hittable (it gates hit-testing on hover) before clicking.
        let copyButton = app.buttons["file-row-copy-README.md"]
        XCTAssertTrue(
            copyButton.waitForExistence(timeout: uiTimeout),
            "copy button never appeared for README.md"
        )
        let hittableDeadline = Date().addingTimeInterval(uiTimeout)
        while !copyButton.isHittable && Date() < hittableDeadline {
            RunLoop.current.run(until: Date().addingTimeInterval(0.1))
        }
        XCTAssertTrue(copyButton.isHittable, "copy button never became hittable on hover")

        // Seed a sentinel so we can prove the click overwrote the pasteboard.
        let pasteboard = NSPasteboard.general
        pasteboard.clearContents()
        pasteboard.setString("SENTINEL", forType: .string)

        copyButton.click()

        // The copy happens synchronously in the button action; poll briefly for UI latency,
        // spinning the run loop so the click's event handling can complete.
        var copied = pasteboard.string(forType: .string)
        let deadline = Date().addingTimeInterval(uiTimeout)
        while copied != "README.md" && Date() < deadline {
            RunLoop.current.run(until: Date().addingTimeInterval(0.1))
            copied = pasteboard.string(forType: .string)
        }

        // README.md is a top-level entry, so its workspace-relative path is just its name.
        XCTAssertEqual(copied, "README.md")
        // Crucially, copying must not have opened the file. Give a leaked selection a short window
        // to render a tab (it would open roughly synchronously with the click) and assert none does,
        // rather than checking `.exists` a single tick after the click and risking a false pass.
        XCTAssertFalse(
            fileTab("README.md", in: app).waitForExistence(timeout: 2),
            "clicking the copy button also opened README.md — the copy gesture leaked into selection"
        )
    }
}
