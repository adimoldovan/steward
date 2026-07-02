import XCTest
import CodeEditLanguages
@testable import Steward

/// Unit tests for `MarkdownPreview`'s pure decisions (#42): which files count as markdown (the gate for
/// the tab-bar preview toggle and the split), and whether the rendered-preview split should show. The
/// MarkdownUI render surface itself is third-party UI and out of scope here.
final class MarkdownPreviewTests: XCTestCase {
    // MARK: - Markdown detection

    func testMarkdownExtensionsAreMarkdown() {
        XCTAssertTrue(MarkdownPreview.isMarkdown(url: URL(fileURLWithPath: "/x/README.md")))
        XCTAssertTrue(MarkdownPreview.isMarkdown(url: URL(fileURLWithPath: "/x/notes.markdown")))
    }

    func testDetectionIsCaseInsensitiveOnExtension() {
        XCTAssertTrue(MarkdownPreview.isMarkdown(url: URL(fileURLWithPath: "/x/README.MD")))
    }

    func testNonMarkdownFilesAreNotMarkdown() {
        XCTAssertFalse(MarkdownPreview.isMarkdown(url: URL(fileURLWithPath: "/x/main.swift")))
        XCTAssertFalse(MarkdownPreview.isMarkdown(url: URL(fileURLWithPath: "/x/data.json")))
        XCTAssertFalse(MarkdownPreview.isMarkdown(url: URL(fileURLWithPath: "/x/plain.txt")))
    }

    func testExtensionlessFileIsNotMarkdown() {
        XCTAssertFalse(MarkdownPreview.isMarkdown(url: URL(fileURLWithPath: "/x/README")))
    }

    /// The URL and language overloads must agree, since one gates the tab-bar toggle (URL) and the other
    /// gates the split inside the viewer (the document's already-detected language).
    func testURLAndLanguageOverloadsAgree() {
        let markdown = CodeLanguage.detectLanguageFrom(url: URL(fileURLWithPath: "/x/README.md"))
        XCTAssertTrue(MarkdownPreview.isMarkdown(markdown))
        let swift = CodeLanguage.detectLanguageFrom(url: URL(fileURLWithPath: "/x/main.swift"))
        XCTAssertFalse(MarkdownPreview.isMarkdown(swift))
    }

    /// Lock the gate to the *production* detection path: the split inside the viewer reads
    /// `document.language`, i.e. `FileDocument.detectLanguage`, which layers `extraLanguagesByExtension`
    /// over `CodeLanguage.detectLanguageFrom`. Guards the URL-overload agreement above against a future
    /// markdown-ish extension being added to that override map.
    @MainActor
    func testProductionLanguageDetectionMatches() {
        XCTAssertTrue(MarkdownPreview.isMarkdown(FileDocument.detectLanguage(for: URL(fileURLWithPath: "/x/README.md"))))
        XCTAssertFalse(MarkdownPreview.isMarkdown(FileDocument.detectLanguage(for: URL(fileURLWithPath: "/x/main.swift"))))
    }

    // MARK: - Preview gate

    func testPreviewShownOnlyForMarkdownWhileEnabled() {
        XCTAssertTrue(MarkdownPreview.showsPreview(isMarkdown: true, previewEnabled: true))
        XCTAssertFalse(MarkdownPreview.showsPreview(isMarkdown: true, previewEnabled: false))
        XCTAssertFalse(MarkdownPreview.showsPreview(isMarkdown: false, previewEnabled: true))
        XCTAssertFalse(MarkdownPreview.showsPreview(isMarkdown: false, previewEnabled: false))
    }
}
