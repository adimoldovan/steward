import AppKit
import WebKit

/// Trims WebKit's stock right-click menu on the markdown preview down to the items that do something
/// here (f-208).
///
/// A `WKWebView` in this pane holds exactly one page and refuses every document-driven navigation
/// (`MarkdownPreviewLink`'s default-deny policy), so most of the default context menu is dead: **Reload**
/// is refused, **Back / Forward** have nowhere to go, and **Open Link in New Window** / **Download Linked
/// File** / **Open Frame in New Window** want a browser this isn't. What a reader actually wants from the
/// preview is the reason it moved to a web view in the first place — a **Copy** that spans the document —
/// and **Select All**. So this keeps those two and drops the rest.
///
/// macOS has no `WKUIDelegate` context-menu hook (that API is iOS-only), so the menu is filtered by
/// overriding `willOpenMenu(_:with:)` on `MarkdownPreviewWebKitView`. The decision is pulled out here,
/// pure, so it's unit-tested against constructed menu items rather than only reachable by right-clicking a
/// running app.
enum MarkdownPreviewContextMenu {
    /// WebKit menu-item identifiers worth keeping. Copy carries `WKMenuItemIdentifierCopy`; Select All is a
    /// standard responder item WebKit adds *without* an identifier, so it's matched by action below instead.
    static let keptIdentifiers: Set<String> = ["WKMenuItemIdentifierCopy"]

    /// Standard responder actions worth keeping — the items WebKit leaves unidentified. Just Select All,
    /// which arrives with a `selectAll:` action and no identifier. (Copy, which WebKit *does* identify, is
    /// matched above.)
    static let keptActions: Set<Selector> = [#selector(NSStandardKeyBindingResponding.selectAll(_:))]

    /// Removes every item from `menu` that isn't one worth keeping, including the separators between the
    /// groups it strips. Iterates a snapshot of `items` so removing as it goes is safe.
    ///
    /// Leaves the menu untouched if *nothing* matched: that only happens if WebKit changes the identifiers
    /// and actions this relies on, and a too-full stock menu then beats popping a blank one — the reader
    /// keeps a working Copy rather than losing the feature silently.
    static func trim(_ menu: NSMenu) {
        guard menu.items.contains(where: shouldKeep) else { return }
        for item in menu.items where !shouldKeep(item) {
            menu.removeItem(item)
        }
    }

    static func shouldKeep(_ item: NSMenuItem) -> Bool {
        shouldKeep(identifier: item.identifier?.rawValue, action: item.action)
    }

    /// Whether a menu item with this identifier and action is one the preview keeps. Separators (no
    /// identifier, no action) fall through to `false`, so the groupings around the removed items go too.
    static func shouldKeep(identifier: String?, action: Selector?) -> Bool {
        if let identifier, keptIdentifiers.contains(identifier) { return true }
        if let action, keptActions.contains(action) { return true }
        return false
    }
}

/// The `WKWebView` the markdown preview mounts, trimming its right-click menu to what works here (f-208).
///
/// The only reason to subclass: macOS offers no `WKUIDelegate` context-menu callback, so `willOpenMenu`
/// is where the menu can be filtered before it's shown. Everything else about the web view is configured
/// by `MarkdownWebView.makeWebView`.
final class MarkdownPreviewWebKitView: WKWebView {
    override func willOpenMenu(_ menu: NSMenu, with event: NSEvent) {
        super.willOpenMenu(menu, with: event)
        MarkdownPreviewContextMenu.trim(menu)
    }
}
