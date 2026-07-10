import UniformTypeIdentifiers
import XCTest

@testable import Steward

/// Unit coverage for the file-browser drag payload (f-125). The full drag→drop→move is only reachable
/// through the GUI (`FileMoveUITests`, in the UI scheme), but the payload's encode/decode round-trip —
/// the half that silently broke before, when the drag type didn't match on the drop side — is testable
/// headless here: build an `NSItemProvider` with `itemProvider(for:)`, run it back through `load`, and
/// confirm the same URL comes out under the expected type.
@MainActor
final class DraggedFileEntryTests: XCTestCase {
    /// A provider from `itemProvider(for:)` round-trips through `load` to the same URL, including a path
    /// with spaces and non-ASCII characters (which `url.dataRepresentation` must preserve).
    func testItemProviderRoundTripsThroughLoad() {
        let url = URL(fileURLWithPath: "/tmp/a workspace/sub dir/réport 📄.md")
        let provider = DraggedFileEntry.itemProvider(for: url)

        let expectation = expectation(description: "load decodes the dragged URL")
        var decoded: URL?
        let matched = DraggedFileEntry.load(from: [provider]) { loaded in
            decoded = loaded
            expectation.fulfill()
        }

        XCTAssertTrue(matched, "load did not recognize a provider it produced")
        wait(for: [expectation], timeout: 5)
        XCTAssertEqual(decoded?.path, url.path, "round-tripped URL differs from the dragged one")
    }

    /// The provider advertises `public.file-url` — the exact type `.onDrop(of: [.fileURL])` matches. A
    /// mismatch here is the drop-never-fires regression this whole change fixed.
    func testItemProviderAdvertisesFileURLType() {
        let provider = DraggedFileEntry.itemProvider(for: URL(fileURLWithPath: "/tmp/x.txt"))
        XCTAssertTrue(
            provider.hasItemConformingToTypeIdentifier(UTType.fileURL.identifier),
            "drag payload must advertise public.file-url or the drop target won't engage"
        )
    }

    /// `load` reports no match (and never calls `perform`) for an empty drop or a provider carrying an
    /// unrelated type — e.g. plain text dragged from another app.
    func testLoadRejectsNonFileURLProviders() {
        XCTAssertFalse(DraggedFileEntry.load(from: []) { _ in XCTFail("perform ran for an empty drop") })

        let textProvider = NSItemProvider(object: "not a file url" as NSString)
        XCTAssertFalse(
            DraggedFileEntry.load(from: [textProvider]) { _ in XCTFail("perform ran for a text provider") },
            "load matched a provider that carries no file URL"
        )
    }
}
