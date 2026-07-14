import XCTest
import CodeEditSourceEditor
import CodeEditTextView
@testable import Steward

/// Regression test for the off-main completion crash (`Steward-2026-07-14-024417`, EXC_BREAKPOINT in
/// `MarkdownCompositeHighlightProvider.applyEdit`'s completion closure).
///
/// Stock `TreeSitterClient.applyEdit` invokes its completion **off the main thread** on its async path
/// (`operation: { completion(.success(operation())) }`, missing the `dispatchMainIfNot` hop every other
/// path uses). The async path is taken whenever the edit is "long" (`range.length > 1024`) or the
/// document is large. Our composite provider wraps that completion; if the wrapping closure is
/// `@MainActor`, the Swift 6 runtime's main-actor entry assertion aborts the moment it's called off-main
/// — before any thread-hopping code inside can run. The fix keeps that closure non-isolated and marshals
/// to the main actor explicitly, so it delivers the completion on main instead of trapping.
@MainActor
final class MarkdownCompositeApplyEditTests: XCTestCase {
    func test_longEditAsyncPathDeliversCompletionOnMainWithoutTrapping() {
        let text = String(repeating: "let value = 1\n", count: 400) // ~5.6k chars
        let controller = TextViewController(
            string: text,
            language: .swift,
            configuration: SourceEditorConfiguration(
                appearance: .init(
                    theme: .darkPlus,
                    font: .monospacedSystemFont(ofSize: 12, weight: .regular),
                    wrapLines: false
                )
            ),
            cursorPositions: []
        )
        _ = controller.view

        let provider = MarkdownCompositeHighlightProvider()
        provider.setUp(textView: controller.textView, codeLanguage: .swift)

        // range.length > maxSyncEditLength (1024) forces tree-sitter's async path, which calls the
        // completion off-main. Before the fix this trapped; now it must land on main.
        let done = expectation(description: "applyEdit completion delivered")
        provider.willApplyEdit(textView: controller.textView, range: NSRange(location: 0, length: 2000))
        provider.applyEdit(
            textView: controller.textView,
            range: NSRange(location: 0, length: 2000),
            delta: 0
        ) { _ in
            XCTAssertTrue(Thread.isMainThread, "completion must be delivered on the main thread")
            done.fulfill()
        }

        wait(for: [done], timeout: 5)
    }
}
