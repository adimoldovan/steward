import Foundation

/// Formats a file/directory URL for the file browser's "copy path" action (#32): the path
/// relative to the workspace root by default, or the absolute path when Shift is held.
///
/// Kept as plain, isolation-free static logic so it's trivially unit-testable without spinning
/// up a view or the main actor — the view layer (`FileBrowserView`) only decides *which* variant
/// to copy and pushes the result to the pasteboard.
enum FilePathFormatter {
    /// The text to copy for `url`. `absolute` true → the full filesystem path; false → the path
    /// relative to `root` (the workspace root), falling back to the absolute path when `url`
    /// isn't actually under `root`.
    static func copyText(for url: URL, relativeTo root: URL, absolute: Bool) -> String {
        if absolute { return url.path }
        return relativePath(of: url, to: root) ?? url.path
    }

    /// `url`'s path relative to `root`, joined with `/`, or `nil` when `url` is not a descendant
    /// of `root`. Both are standardized first so `..` segments don't defeat the prefix match.
    /// Returns `nil` (not `""`) for `url == root`, since the root itself never appears as a row.
    static func relativePath(of url: URL, to root: URL) -> String? {
        let rootComponents = root.standardizedFileURL.pathComponents
        let urlComponents = url.standardizedFileURL.pathComponents
        guard urlComponents.count > rootComponents.count,
              Array(urlComponents.prefix(rootComponents.count)) == rootComponents else {
            return nil
        }
        return urlComponents.dropFirst(rootComponents.count).joined(separator: "/")
    }
}
