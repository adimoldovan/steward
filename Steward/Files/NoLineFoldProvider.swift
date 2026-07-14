import AppKit
import CodeEditSourceEditor

/// A fold provider that never yields a fold, keeping CodeEditSourceEditor's `LineFoldCalculator`
/// permanently idle. Used by **`DiffPane` only** — the editor (`EditorPane`) keeps folding on.
///
/// The stock calculator walks the document in 50-line chunks with a main-actor hop between chunks
/// and captures `documentRange` once, at walk start. Any edit that lands between chunks and *grows*
/// the document lets the walk (whose line iterator reads the live storage) open folds at offsets
/// beyond that captured range, and the hanging-folds cleanup then builds the inverted range
/// `fold.range.lowerBound..<documentRange.length` and traps (crash loop
/// `Steward-2026-07-14-015514/20/36/48`, EXC_BREAKPOINT in `buildFoldsForDocument()`;
/// `EditorFoldCalculatorTests` reproduces it deterministically). It does not need `setText` —
/// in-place `replaceCharacters` is enough.
///
/// `EditorPane` avoids that growth by mounting only after the file has loaded (so its first walk
/// sees a full buffer — see `FilePreviewPane`), so it can fold safely. `DiffPane` can't: it replaces
/// its whole text in place on every git `changeToken` bump, an ongoing refresh (not a one-time load)
/// that can grow the buffer mid-walk. Folding a read-only diff is pointless anyway, so it takes this
/// never-folds provider (and hides the ribbon) rather than risk the trap.
final class NoLineFoldProvider: LineFoldProvider {
    func foldLevelAtLine(
        lineNumber: Int,
        lineRange: NSRange,
        previousDepth: Int,
        controller: TextViewController
    ) -> [LineFoldProviderLineInfo] {
        []
    }
}
