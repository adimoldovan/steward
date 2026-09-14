/**
 * The app's one plain-text copy path (Steward's `Clipboard.swift`, f-180) — every "copy this to
 * the clipboard" action routes here. `navigator.clipboard.writeText` already replaces the whole
 * clipboard, which is what Steward's `clearContents()` then `setString()` buys.
 */
export function copyToClipboard(text: string): void {
  navigator.clipboard?.writeText(text).catch((error: unknown) => {
    console.warn('Could not copy to the clipboard', error)
  })
}
