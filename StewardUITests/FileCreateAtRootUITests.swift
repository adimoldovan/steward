import XCTest

/// End-to-end UI tests for creating an entry at the *workspace root* (f-178), driving the real app.
///
/// Like `FileMoveUITests`, this exists because the affordance is hit-testing wiring that unit tests
/// can't reach. Row context menus resolve their own target directory, so before f-178 a tree whose top
/// level was all folders had no way to make a top-level entry, and an empty workspace offered nothing
/// at all. The two entry points that close those gaps both depend on behaviour only the real AppKit
/// hierarchy exhibits — whether a right-click in the List's uncovered gap bubbles past NSTableView to
/// the List's own `.contextMenu`, and whether the overlay's buttons sit above the List. `FileOperations
/// .create` itself is unit-tested (`FileOperationsTests`); these guard the wiring that reaches it.
final class FileCreateAtRootUITests: XCTestCase {
    private var configDirectory: URL!
    private var workspace: URL!
    private let uiTimeout: TimeInterval = 120

    override func setUpWithError() throws {
        continueAfterFailure = false
    }

    override func tearDownWithError() throws {
        if let configDirectory { try? FileManager.default.removeItem(at: configDirectory) }
    }

    /// Launch the app against a throwaway workspace, seeded by `populate`. Not a git repo, so the left
    /// column is the file browser alone (no changed-files pane below it) — the whole column height is
    /// the tree, which is what makes the gap below the rows addressable.
    private func launch(populate: (URL) throws -> Void) throws -> XCUIApplication {
        let directory = FileManager.default.temporaryDirectory
            .appendingPathComponent("steward-create-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        configDirectory = directory

        workspace = directory.appendingPathComponent("ws", isDirectory: true)
        try FileManager.default.createDirectory(at: workspace, withIntermediateDirectories: true)
        try populate(workspace)

        let configURL = directory.appendingPathComponent("workspaces.json")
        let config = """
        { "workspaces": [
            { "id": "create", "name": "Files", "path": "\(workspace.path)" }
        ] }
        """
        try config.write(to: configURL, atomically: true, encoding: .utf8)

        let app = XCUIApplication()
        app.launchEnvironment["STEWARD_CONFIG_PATH"] = configURL.path
        app.launchEnvironment["STEWARD_UI_TESTING"] = "1"
        app.launch()
        return app
    }

    /// Fill the create alert's name field and commit it. Queries are scoped to the alert's own sheet
    /// rather than the app: macOS mirrors an alert's buttons onto the Touch Bar, so an app-wide query
    /// for "Create" matches two elements and fails as ambiguous.
    private func commitCreate(named name: String, in app: XCUIApplication) {
        let alert = app.sheets.firstMatch
        XCTAssertTrue(alert.waitForExistence(timeout: uiTimeout), "the create alert never appeared")

        let field = alert.textFields.firstMatch
        XCTAssertTrue(field.waitForExistence(timeout: uiTimeout), "the create alert's name field never appeared")
        field.click()
        field.typeText(name)

        // "Create" stays disabled until the typed name validates, so wait it out rather than clicking
        // into a disabled button — that click is silently dropped and would surface much later as a
        // baffling "nothing was created" instead of naming the real problem.
        let create = alert.buttons["Create"]
        let enabled = expectation(for: NSPredicate(format: "isEnabled == true"), evaluatedWith: create)
        wait(for: [enabled], timeout: uiTimeout)
        create.click()
    }

    /// Poll for a file or folder to appear at `url` — the create is synchronous but the alert's commit
    /// and the watcher-driven tree rebuild are not, so give the app a moment rather than racing it.
    private func waitForFile(at url: URL) -> Bool {
        let deadline = Date().addingTimeInterval(10)
        while !FileManager.default.fileExists(atPath: url.path) && Date() < deadline {
            RunLoop.current.run(until: Date().addingTimeInterval(0.2))
        }
        return FileManager.default.fileExists(atPath: url.path)
    }

    /// A workspace holding a single top-level folder and nothing else — a folders-only tree, the shape
    /// where no row's own menu can target the root.
    private func launchWithAlphaFolder() throws -> XCUIApplication {
        try launch { workspace in
            try FileManager.default.createDirectory(
                at: workspace.appendingPathComponent("alpha", isDirectory: true),
                withIntermediateDirectories: true
            )
        }
    }

    /// Right-clicking the empty gap below the rows offers "New File…" targeting the root — the only
    /// way to make a top-level entry in this folders-only tree, where every row's own menu would create
    /// *inside* that folder instead.
    func testRightClickingListGapCreatesAtRoot() throws {
        let app = try launchWithAlphaFolder()

        let row = app.staticTexts["file-row-alpha"]
        XCTAssertTrue(row.waitForExistence(timeout: uiTimeout), "alpha row never appeared")

        // Aim well below the single row but still inside the browser pane: the uncovered gap, where a
        // right-click must fall through to the List's own context menu. Anchored to the row rather than
        // to the List element because `app.outlines` holds two lists here and the *first* is the
        // workspace sidebar, not this browser. A missed aim lands on chrome with no menu, so this can
        // only fail the test, never pass it wrongly.
        row.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 1))
            .withOffset(CGVector(dx: 0, dy: 120))
            .rightClick()

        let newFile = app.menuItems["New File…"]
        XCTAssertTrue(
            newFile.waitForExistence(timeout: uiTimeout),
            "right-clicking the gap below the rows showed no New File… item — the List's context menu never fired"
        )
        newFile.click()

        commitCreate(named: "root-file.txt", in: app)

        XCTAssertTrue(
            waitForFile(at: workspace.appendingPathComponent("root-file.txt")),
            "New File… from the gap did not create the file at the workspace root"
        )
    }

    /// A right-click on a folder row still targets that folder, not the root — the row's own menu is
    /// innermost and keeps winning, so the List-level menu added for the gap doesn't hijack it.
    func testRightClickingFolderRowStillCreatesInsideIt() throws {
        let app = try launchWithAlphaFolder()

        let row = app.staticTexts["file-row-alpha"]
        XCTAssertTrue(row.waitForExistence(timeout: uiTimeout), "alpha row never appeared")
        row.rightClick()

        let newFile = app.menuItems["New File…"]
        XCTAssertTrue(newFile.waitForExistence(timeout: uiTimeout), "the alpha row's context menu never appeared")
        newFile.click()

        commitCreate(named: "nested.txt", in: app)

        XCTAssertTrue(
            waitForFile(at: workspace.appendingPathComponent("alpha/nested.txt")),
            "New File… on the alpha row did not create the file inside alpha"
        )
        XCTAssertFalse(
            FileManager.default.fileExists(atPath: workspace.appendingPathComponent("nested.txt").path),
            "New File… on the alpha row created at the root instead of inside alpha"
        )
    }

    /// An empty workspace root has no rows to right-click, so its "Empty Folder" overlay carries the
    /// create actions itself.
    func testEmptyRootOverlayCreatesFolderAtRoot() throws {
        let app = try launch { _ in }

        let newFolder = app.buttons["New Folder…"]
        XCTAssertTrue(
            newFolder.waitForExistence(timeout: uiTimeout),
            "the Empty Folder overlay showed no New Folder… button"
        )
        newFolder.click()

        commitCreate(named: "first-folder", in: app)

        let created = workspace.appendingPathComponent("first-folder")
        XCTAssertTrue(waitForFile(at: created), "the overlay's New Folder… did not create the folder")

        var isDirectory: ObjCBool = false
        XCTAssertTrue(
            FileManager.default.fileExists(atPath: created.path, isDirectory: &isDirectory) && isDirectory.boolValue,
            "New Folder… created something that isn't a directory"
        )
    }
}
