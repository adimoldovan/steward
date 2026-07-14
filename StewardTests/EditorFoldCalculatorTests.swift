import AppKit
import XCTest
import CodeEditSourceEditor
@testable import Steward

/// Regression tests for the launch-loop crash (`Steward-2026-07-14-015514/20/36/48`,
/// EXC_BREAKPOINT in `LineFoldCalculator.buildFoldsForDocument()`).
///
/// The stock calculator walks the document in 50-line chunks with a main-actor hop between chunks,
/// capturing `documentRange` once at walk start; its line iterator reads the *live* line storage.
/// An edit landing between chunks that grows the document lets the walk open folds beyond the
/// captured range, and the hanging-folds cleanup then builds the inverted range
/// `fold.range.lowerBound..<documentRange.length` and traps. Disassembly of the crashing binary
/// pins the trap to that cleanup: the only branch to the `brk` at `buildFoldsForDocument + 444` is
/// its lower-vs-upper-bound check.
///
/// Steward's crash came from its async load: it bound an *empty* `NSTextStorage` to the editor,
/// which the load then ballooned to full **while the first fold walk was in flight**. The fix keeps
/// folding on and removes the trigger: the editor is mounted only after the document has loaded (see
/// `FilePreviewPresentation` / `FilePreviewPane`), so it binds an already-full buffer and the first
/// walk sees a complete document — a synchronous-load editor's (CodeEdit's) precondition. `DiffPane`,
/// whose whole-text refreshes can still grow the buffer mid-walk, keeps folding off via
/// `NoLineFoldProvider`.
@MainActor
final class EditorFoldCalculatorTests: XCTestCase {
    /// Rise-and-fall indentation so the stock indentation fold provider constantly opens and closes
    /// folds — the worst case the walk can face.
    private func indentedDocument(blocks: Int) -> String {
        var lines: [String] = []
        lines.reserveCapacity(blocks * 5)
        for index in 0..<blocks {
            lines.append("func block\(index)() {")
            lines.append("    if x {")
            lines.append("        y()")
            lines.append("    }")
            lines.append("}")
        }
        return lines.joined(separator: "\n")
    }

    /// Mirrors `EditorPane.Coordinator.configuration` where it matters: bracket emphasis off, folding
    /// ribbon **on** (folding enabled, as the editor now ships it).
    private func makeConfiguration() -> SourceEditorConfiguration {
        SourceEditorConfiguration(
            appearance: .init(
                theme: .darkPlus,
                font: .monospacedSystemFont(ofSize: 12, weight: .regular),
                wrapLines: false,
                bracketPairEmphasis: nil
            ),
            peripherals: .init(showMinimap: false, showFoldingRibbon: true)
        )
    }

    /// The editor's precondition after the load-ordering fix: mount against an **already-full**
    /// buffer, with the *stock* fold provider (no override → real indentation folding). The mount-time
    /// fold walk (kicked when the gutter's `LineFoldModel` is created) runs over the complete document,
    /// so every fold range is valid and nothing traps. This is the positive proof that folding-on is
    /// safe once the buffer is full at bind — the whole basis for re-enabling it.
    func test_foldingOverFullBufferAtMountDoesNotCrash() {
        let storage = NSTextStorage(string: indentedDocument(blocks: 3_000)) // 15k lines
        let controller = TextViewController(
            string: "",
            language: .default,
            configuration: makeConfiguration(),
            cursorPositions: []
            // No foldProvider override → stock LineIndentationFoldProvider (real folding).
        )
        controller.textView.setTextStorage(storage)
        _ = controller.view // loadView → gutter → LineFoldModel → walk over the FULL buffer

        // Type within the loaded document (growth stays inside; ranges stay valid) and let walks run.
        for _ in 0..<20 {
            let at = min(64, storage.length)
            storage.replaceCharacters(in: NSRange(location: at, length: 0), with: "// note\n")
            RunLoop.main.run(mode: .default, before: Date(timeIntervalSinceNow: 0.01))
        }
        RunLoop.main.run(until: Date(timeIntervalSinceNow: 1.0))
    }

    /// `NoLineFoldProvider` (DiffPane's guard) never yields a fold — the property that keeps the
    /// calculator from ever constructing a `Range`.
    func test_noLineFoldProviderYieldsNothing() {
        let controller = TextViewController(
            string: "a\n    b\n        c\n    b\na",
            language: .default,
            configuration: makeConfiguration(),
            cursorPositions: [],
            foldProvider: NoLineFoldProvider()
        )
        let provider = NoLineFoldProvider()
        for line in 0..<5 {
            let info = provider.foldLevelAtLine(
                lineNumber: line,
                lineRange: NSRange(location: line * 2, length: 2),
                previousDepth: 0,
                controller: controller
            )
            XCTAssertTrue(info.isEmpty, "NoLineFoldProvider must never report folds")
        }
    }

    /// DiffPane's scenario: a growth landing *mid-walk* (the choreography that traps the stock
    /// calculator), but with `NoLineFoldProvider` in place. Grows the document from inside a fold
    /// query — the deterministic form of an edit landing between the walk's chunk hops — and confirms
    /// the guard provider keeps it inert. Swapping `delegate` for a fold-yielding provider that
    /// reports folds past the captured range reproduces the upstream trap; that's how the root cause
    /// was confirmed.
    @MainActor
    private final class AppendingFoldProvider: LineFoldProvider {
        let storage: NSTextStorage
        let appendText: String
        let delegate = NoLineFoldProvider()
        private(set) var didAppend = false
        private(set) var callsAfterAppend = 0

        init(storage: NSTextStorage, appendText: String) {
            self.storage = storage
            self.appendText = appendText
        }

        func foldLevelAtLine(
            lineNumber: Int,
            lineRange: NSRange,
            previousDepth: Int,
            controller: TextViewController
        ) -> [LineFoldProviderLineInfo] {
            if didAppend { callsAfterAppend += 1 }
            if !didAppend && lineNumber >= 100 {
                didAppend = true
                storage.replaceCharacters(in: NSRange(location: storage.length, length: 0), with: appendText)
            }
            return delegate.foldLevelAtLine(
                lineNumber: lineNumber,
                lineRange: lineRange,
                previousDepth: previousDepth,
                controller: controller
            )
        }
    }

    func test_midWalkGrowthWithGuardProviderDoesNotCrash() {
        let storage = NSTextStorage(string: indentedDocument(blocks: 2_000)) // 10k lines
        let provider = AppendingFoldProvider(
            storage: storage,
            appendText: "\n" + indentedDocument(blocks: 400)
        )
        let controller = TextViewController(
            string: "",
            language: .default,
            configuration: makeConfiguration(),
            cursorPositions: [],
            foldProvider: provider
        )
        controller.textView.setTextStorage(storage)
        _ = controller.view

        storage.replaceCharacters(in: NSRange(location: 0, length: 0), with: "x\n")
        // Spin the runloop until the walk has both reached the mutating provider (`didAppend`) and made
        // progress past the mid-walk growth (`callsAfterAppend > 0`), rather than betting a flat sleep is
        // long enough on a loaded CI machine. The cap is generous so a genuinely stuck walk still fails.
        let deadline = Date(timeIntervalSinceNow: 10.0)
        while (!provider.didAppend || provider.callsAfterAppend == 0) && Date() < deadline {
            RunLoop.main.run(mode: .default, before: Date(timeIntervalSinceNow: 0.05))
        }

        XCTAssertTrue(provider.didAppend, "the walk never reached the mutating provider — scenario did not run")
        XCTAssertGreaterThan(provider.callsAfterAppend, 0, "the walk did not continue past the mid-walk append")
    }
}
