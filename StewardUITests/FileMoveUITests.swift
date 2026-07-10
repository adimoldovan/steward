import AppKit
import XCTest

/// End-to-end UI test for the file browser's drag-and-drop move (f-125), driving the real app.
///
/// This exists because the move is AppKit/SwiftUI drag wiring that unit tests can't reach — and it
/// shipped broken: the original `.draggable`/`.dropDestination` + custom `UTType(exportedAs:)` stack
/// began a drag only from thin strips beside the row's name (its tap gestures owned the rest) and no
/// drop target ever engaged. The fix moved to AppKit `.onDrag`/`.onDrop` carrying a `public.file-url`.
/// `FileOperations.move` itself is unit-tested (`FileOperationsTests`); this guards the wiring that
/// turns a real drag onto a folder row into that move. The app is pointed at a throwaway workspace via
/// `STEWARD_CONFIG_PATH`.
final class FileMoveUITests: XCTestCase {
    private var configDirectory: URL!
    private var workspace: URL!
    private let uiTimeout: TimeInterval = 120

    override func setUpWithError() throws {
        continueAfterFailure = false
    }

    override func tearDownWithError() throws {
        if let configDirectory { try? FileManager.default.removeItem(at: configDirectory) }
    }

    /// Launch the app against a temp workspace holding one top-level file and one top-level folder.
    private func launch() throws -> XCUIApplication {
        let directory = FileManager.default.temporaryDirectory
            .appendingPathComponent("steward-move-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        configDirectory = directory

        workspace = directory.appendingPathComponent("ws", isDirectory: true)
        try FileManager.default.createDirectory(at: workspace, withIntermediateDirectories: true)
        try "hello".write(to: workspace.appendingPathComponent("dragme.txt"), atomically: true, encoding: .utf8)
        try FileManager.default.createDirectory(
            at: workspace.appendingPathComponent("target-folder", isDirectory: true),
            withIntermediateDirectories: true
        )

        let configURL = directory.appendingPathComponent("workspaces.json")
        let config = """
        { "workspaces": [
            { "id": "move", "name": "Move", "path": "\(workspace.path)" }
        ] }
        """
        try config.write(to: configURL, atomically: true, encoding: .utf8)

        let app = XCUIApplication()
        app.launchEnvironment["STEWARD_CONFIG_PATH"] = configURL.path
        app.launchEnvironment["STEWARD_UI_TESTING"] = "1"
        app.launch()
        return app
    }

    /// Dragging a top-level file's row onto a folder's row moves the file into that folder on disk.
    func testDraggingFileOntoFolderMovesIt() throws {
        let app = try launch()

        let source = app.staticTexts["file-row-dragme.txt"]
        let target = app.staticTexts["file-row-target-folder"]
        XCTAssertTrue(source.waitForExistence(timeout: uiTimeout), "dragme.txt row never appeared")
        XCTAssertTrue(target.waitForExistence(timeout: uiTimeout), "target-folder row never appeared")

        source.press(forDuration: 0.6, thenDragTo: target)

        // The watcher-driven tree rebuild and the move are async; poll the filesystem.
        let moved = workspace.appendingPathComponent("target-folder/dragme.txt")
        let original = workspace.appendingPathComponent("dragme.txt")
        let deadline = Date().addingTimeInterval(10)
        while !FileManager.default.fileExists(atPath: moved.path) && Date() < deadline {
            RunLoop.current.run(until: Date().addingTimeInterval(0.2))
        }

        XCTAssertTrue(
            FileManager.default.fileExists(atPath: moved.path),
            "drag of dragme.txt onto target-folder did not move it into the folder"
        )
        XCTAssertFalse(
            FileManager.default.fileExists(atPath: original.path),
            "dragme.txt is still at the top level after the move"
        )
    }
}
