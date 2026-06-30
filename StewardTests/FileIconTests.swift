import AppKit
import XCTest
@testable import Steward

/// Tests the pure file-type → icon classification behind the browser's per-file icons (#40).
/// The `Color` part isn't easily asserted; what must hold is that known extensions land in the
/// right category, every category exposes a stable non-empty SF Symbol, and anything unknown
/// falls back to the generic document icon.
final class FileIconTests: XCTestCase {
    private func category(_ name: String) -> FileIcon {
        FileIcon.category(for: URL(fileURLWithPath: "/tmp/\(name)"))
    }

    func testKnownExtensionsMapToExpectedCategories() {
        XCTAssertEqual(category("main.swift"), .swift)
        XCTAssertEqual(category("app.js"), .code)
        XCTAssertEqual(category("script.py"), .code)
        XCTAssertEqual(category("index.html"), .markup)
        XCTAssertEqual(category("book.opf"), .markup)
        XCTAssertEqual(category("style.css"), .stylesheet)
        XCTAssertEqual(category("config.json"), .data)
        XCTAssertEqual(category("settings.yml"), .data)
        XCTAssertEqual(category("README.md"), .text)
        XCTAssertEqual(category("report.pdf"), .document)
        XCTAssertEqual(category("photo.png"), .image)
        XCTAssertEqual(category("bundle.tar.gz"), .archive)
        XCTAssertEqual(category("install.sh"), .shell)
        XCTAssertEqual(category("app.cfg"), .config)
    }

    func testExtensionMatchingIsCaseInsensitive() {
        XCTAssertEqual(category("Main.SWIFT"), .swift)
        XCTAssertEqual(category("PHOTO.JPG"), .image)
    }

    func testExtensionlessAndDotfilesClassifyByName() {
        XCTAssertEqual(category(".gitignore"), .config)
        XCTAssertEqual(category(".env"), .config)
        XCTAssertEqual(category("Dockerfile"), .config)
        XCTAssertEqual(category("Makefile"), .config)
        XCTAssertEqual(category("Podfile"), .code)
        XCTAssertEqual(category("Rakefile"), .code)
        XCTAssertEqual(category("LICENSE"), .text)
    }

    /// The extension table wins over the name table. A name with a real extension (even a dotfile
    /// like `.swiftlint.yml`, whose extension is `yml`) is classified by that extension, never by
    /// a name-table entry. Locks the precedence and guards against re-adding a dead name-table key.
    func testExtensionTakesPrecedenceOverName() {
        XCTAssertEqual(category(".swiftlint.yml"), .data)
        XCTAssertEqual(category("prod.env"), .data)
    }

    func testUnknownTypesFallBackToGeneric() {
        XCTAssertEqual(category("mystery.qwertyz"), .generic)
        XCTAssertEqual(category("noextension"), .generic)
    }

    /// A non-empty string isn't enough — an invalid `systemName` renders a blank icon at runtime.
    /// Assert every category's symbol actually resolves to a real SF Symbol on this macOS.
    func testEveryCategorySymbolResolvesToARealSFSymbol() {
        for icon in FileIcon.allCases {
            XCTAssertFalse(icon.symbol.isEmpty, "\(icon) must have a non-empty SF Symbol")
            XCTAssertNotNil(
                NSImage(systemSymbolName: icon.symbol, accessibilityDescription: nil),
                "\(icon) has invalid SF Symbol \"\(icon.symbol)\""
            )
        }
    }
}
