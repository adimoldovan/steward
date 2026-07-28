import AppKit
import CodeEditSourceEditor

/// A fold provider that never yields a fold, keeping CodeEditSourceEditor's `LineFoldCalculator`
/// permanently idle. Used by **both `DiffPane` and `EditorPane`**.
///
/// The stock calculator walks the document in 50-line chunks with a main-actor hop between chunks
/// and captures `documentRange` once, at walk start. Any edit that lands between chunks and *grows*
/// the document lets the walk (whose line iterator reads the live storage) open folds at offsets
/// beyond that captured range, and the hanging-folds cleanup then builds the inverted range
/// `fold.range.lowerBound..<documentRange.length` and traps (crash loop
/// `Steward-2026-07-14-015514/20/36/48` and `Steward-2026-07-28-204703`, EXC_BREAKPOINT in
/// `buildFoldsForDocument()`; `EditorFoldCalculatorTests` reproduces it deterministically). It does
/// not need `setText` — in-place `replaceCharacters` is enough.
///
/// Both panes bind the calculator to a buffer that can grow *after* the first walk, so both are
/// exposed. `DiffPane` replaces its whole text in place on every git `changeToken` bump; `EditorPane`
/// takes external reloads (`FileDocument.reloadFromDisk` — an agent rewriting the open file) and live
/// typing. Mounting `EditorPane` post-load (see `FilePreviewPane`) removed only the empty→full *launch*
/// race, not these later growths (`Steward-2026-07-28-204703`). Folding either over a live buffer isn't
/// worth the trap, so both take this never-folds provider (and hide the ribbon).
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
