import AppKit
import XCTest
@testable import Steward

/// Unit tests for `WorkspaceCommandsView.writeCommand(_:to:)` — the pasteboard mechanism behind the
/// "Copy command" context-menu action. Pins the one invariant a regression could silently break:
/// it copies the runnable shell text (`command.command`), never the button label (`command.name`).
@MainActor
final class WorkspaceCommandsViewTests: XCTestCase {

    /// Copies the shell command, not the button label.
    func testWriteCommandCopiesTheShellCommandNotTheLabel() {
        withScratchPasteboard { pasteboard in
            let command = WorkspaceCommand(name: "Build", command: "make build")

            WorkspaceCommandsView.writeCommand(command, to: pasteboard)

            XCTAssertEqual(pasteboard.string(forType: .string), "make build")
        }
    }

    /// Clear-then-set: an earlier clipboard value is replaced, not appended to.
    func testWriteCommandReplacesExistingClipboardContents() {
        withScratchPasteboard { pasteboard in
            pasteboard.clearContents()
            pasteboard.setString("previously copied", forType: .string)

            WorkspaceCommandsView.writeCommand(
                WorkspaceCommand(name: "Test", command: "swift test"),
                to: pasteboard
            )

            XCTAssertEqual(pasteboard.string(forType: .string), "swift test")
        }
    }
}
