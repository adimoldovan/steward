/**
 * The app's one plain-text copy path (f-180) — every "copy this to the clipboard" action routes
 * here. `navigator.clipboard.writeText` replaces the whole clipboard.
 */
export function copyToClipboard(text: string): void {
  navigator.clipboard?.writeText(text).catch((error: unknown) => {
    console.warn('Could not copy to the clipboard', error)
  })
}
