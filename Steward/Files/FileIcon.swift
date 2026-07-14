import SwiftUI

/// Visual category for a file in the browser, derived from its name/extension, so files of
/// different types are distinguishable at a glance instead of all sharing one generic document
/// icon (#40). Each category maps to an SF Symbol plus a tint.
///
/// Presentation split: the category and its `symbol` string are pure and unit-tested; the
/// SwiftUI `color` lives here too but, being a `Color`, isn't asserted. Both the *symbol* and a
/// per-type *tint* carry the differentiation (CodeEdit's navigator style); the quieter categories
/// stay `.secondary` so the tinting doesn't overwhelm the sidebar.
///
/// Directories aren't a case here: the browser renders them with a blue `folder.fill`
/// symbol directly (see `FileRow`), so `FileIcon` only ever classifies leaves.
enum FileIcon: CaseIterable {
    /// Swift source — its own case so it gets the language's mark and orange tint.
    case swift
    /// Other programming-language source (js, py, go, rs, c, …).
    case code
    /// Markup documents (html, xhtml, xml, opf, svg).
    case markup
    /// Stylesheets (css, scss, …).
    case stylesheet
    /// Structured-data / config-data files (json, yaml, toml, plist, …).
    case data
    /// Plain text and lightweight markup (md, txt, rst, …).
    case text
    /// Rich documents (pdf, epub, office formats).
    case document
    /// Raster/vector images.
    case image
    /// Compressed archives (zip, tar, …).
    case archive
    /// Shell scripts.
    case shell
    /// Tooling/config files, including extensionless dotfiles (`.gitignore`, `Dockerfile`, …).
    case config
    /// Anything unrecognised — the generic document icon the row used for every file before.
    case generic

    /// SF Symbol shown for files of this category.
    var symbol: String {
        switch self {
        case .swift: return "swift"
        case .code: return "chevron.left.forwardslash.chevron.right"
        case .markup: return "globe"
        case .stylesheet: return "paintbrush"
        case .data: return "curlybraces"
        case .text: return "doc.text"
        case .document: return "doc.richtext"
        case .image: return "photo"
        case .archive: return "doc.zipper"
        case .shell: return "terminal"
        case .config: return "gearshape"
        case .generic: return "doc"
        }
    }

    /// Tint for the symbol. Each category takes a recognisable color (CodeEdit's navigator style), so
    /// file types read apart at a glance; the quieter categories (text, archives, config, unknown)
    /// stay `.secondary` so the sidebar doesn't turn into confetti.
    var color: Color {
        switch self {
        case .swift: return .orange
        case .code: return .blue
        case .markup: return .orange
        case .stylesheet: return .blue
        case .data: return .yellow
        case .image: return .purple
        case .document: return .red
        case .shell: return .green
        case .text, .archive, .config, .generic:
            return .secondary
        }
    }

    /// Classify a file `url` by its extension, falling back to its full name for the
    /// extensionless dotfiles and well-known toolchain files that have no usable extension
    /// (`.gitignore`, `Dockerfile`, `Makefile`). Unknown types get `.generic`. Matching is
    /// case-insensitive, mirroring `FileDocument.detectLanguage`'s lowercased-extension lookup.
    static func category(for url: URL) -> FileIcon {
        let ext = url.pathExtension.lowercased()
        if !ext.isEmpty, let category = categoriesByExtension[ext] {
            return category
        }
        if let category = categoriesByName[url.lastPathComponent.lowercased()] {
            return category
        }
        return .generic
    }

    /// Lowercased path extension → category. Deliberately broad on the common cases a developer
    /// tree holds; anything missing simply falls through to `.generic`.
    private static let categoriesByExtension: [String: FileIcon] = [
        "swift": .swift,

        "js": .code, "jsx": .code, "mjs": .code, "cjs": .code,
        "ts": .code, "tsx": .code,
        "py": .code, "rb": .code, "go": .code, "rs": .code,
        "java": .code, "kt": .code, "kts": .code, "scala": .code,
        "c": .code, "h": .code, "cc": .code, "cpp": .code, "cxx": .code,
        "hpp": .code, "hh": .code, "m": .code, "mm": .code,
        "cs": .code, "php": .code, "lua": .code, "pl": .code, "r": .code,
        "dart": .code, "ex": .code, "exs": .code, "clj": .code, "hs": .code,

        "html": .markup, "htm": .markup, "xhtml": .markup, "xht": .markup,
        "xml": .markup, "opf": .markup, "svg": .markup, "vue": .markup,

        "css": .stylesheet, "scss": .stylesheet, "sass": .stylesheet, "less": .stylesheet,

        "json": .data, "yaml": .data, "yml": .data, "toml": .data,
        "plist": .data, "ini": .data, "csv": .data, "tsv": .data,
        // A `prod.env`-style file is data; the bare dotfile `.env` is treated as config in the
        // name table below (it carries environment configuration, not a data document).
        "env": .data,

        "md": .text, "markdown": .text, "mdx": .text, "rst": .text,
        "txt": .text, "text": .text, "org": .text, "rtf": .text,

        "pdf": .document, "epub": .document,
        "doc": .document, "docx": .document, "odt": .document, "pages": .document,
        "ppt": .document, "pptx": .document, "key": .document,
        "xls": .document, "xlsx": .document, "numbers": .document,

        "png": .image, "jpg": .image, "jpeg": .image, "gif": .image, "bmp": .image,
        "tiff": .image, "tif": .image, "webp": .image, "heic": .image, "heif": .image,
        "icns": .image, "ico": .image,

        "zip": .archive, "tar": .archive, "gz": .archive, "tgz": .archive,
        "bz2": .archive, "xz": .archive, "zst": .archive, "7z": .archive, "rar": .archive,

        "sh": .shell, "bash": .shell, "zsh": .shell, "fish": .shell,
        "bat": .shell, "ps1": .shell,

        "cfg": .config, "conf": .config, "config": .config, "lock": .config,
    ]

    /// Lowercased full file name → category, for files whose type lives in the name rather than an
    /// extension. Covers the dotfiles (`.gitignore`) and extensionless toolchain files
    /// (`Dockerfile`, `Makefile`) common in a project root.
    ///
    /// Keys must be **extensionless** (a leading dot doesn't count): `category(for:)` consults the
    /// extension table first, so a name with a real extension never reaches here. `.swiftlint.yml`,
    /// for instance, has extension `yml` and is classified as `.data` up there — adding it here
    /// would be dead code.
    private static let categoriesByName: [String: FileIcon] = [
        ".gitignore": .config, ".gitattributes": .config, ".gitmodules": .config,
        ".editorconfig": .config, ".env": .config, ".swift-version": .config,
        "dockerfile": .config, "makefile": .config, "rakefile": .code, "podfile": .code,
        "readme": .text, "license": .text,
    ]
}
