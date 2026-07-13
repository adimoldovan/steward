import AppKit
import CodeEditSourceEditor

extension EditorTheme {
    /// Build a solid sRGB `NSColor` from a `0xRRGGBB` literal. `SourceEditor` reads raw color
    /// components (e.g. `brightnessComponent`), which **trap** on unresolved catalog colors — an
    /// sRGB color built here is concrete, so it's always safe to read.
    static func hex(_ value: UInt32) -> NSColor {
        NSColor(
            srgbRed: CGFloat((value >> 16) & 0xFF) / 255,
            green: CGFloat((value >> 8) & 0xFF) / 255,
            blue: CGFloat(value & 0xFF) / 255,
            alpha: 1
        )
    }

    /// The editor theme: VS Code's built-in **Dark+** palette, applied verbatim. Unlike the old
    /// system-color theme this is a *fixed dark* palette, so the editor stays Dark+ in both light and
    /// dark mode — matching how VS Code shows the same theme regardless of OS appearance. Styles
    /// follow VS Code too: comments aren't italic and keywords aren't bold. (Source: VS Code's
    /// `theme-defaults/dark_plus.json` plus the `dark_vs.json` it includes.)
    ///
    /// VS Code splits some scopes that Steward's single slots can't: control-flow keywords (`#C586C0`
    /// purple) collapse into the one blue `keywords` slot, and the light-blue `#9CDCFE` parameter
    /// color is kept for `attributes` only — blanket-coloring every tree-sitter `@variable` light blue
    /// would over-tint code that VS Code leaves as default foreground, so `variables` stays `#D4D4D4`.
    static var darkPlus: EditorTheme {
        EditorTheme(
            text: Attribute(color: hex(0xD4D4D4)),
            insertionPoint: hex(0xD4D4D4),
            invisibles: Attribute(color: hex(0x404040)),
            background: hex(0x1E1E1E),
            lineHighlight: hex(0x2A2A2A),
            selection: hex(0x264F78),
            keywords: Attribute(color: hex(0x569CD6)),   // keyword / storage / this
            commands: Attribute(color: hex(0xDCDCAA)),   // function names
            types: Attribute(color: hex(0x4EC9B0)),      // types / classes
            attributes: Attribute(color: hex(0x9CDCFE)), // attributes / parameters
            variables: Attribute(color: hex(0xD4D4D4)),
            values: Attribute(color: hex(0x569CD6)),     // language constants (true/false/nil)
            numbers: Attribute(color: hex(0xB5CEA8)),
            strings: Attribute(color: hex(0xCE9178)),
            characters: Attribute(color: hex(0xCE9178)),
            comments: Attribute(color: hex(0x6A9955))
        )
    }

    /// A diff-specific theme (#39): `DiffHighlightProvider` repurposes the editor's capture slots as
    /// unified-diff line colors — additions green, deletions red, hunk headers teal, and the
    /// `diff`/`index`/`+++`/`---` file-header lines a muted gray. Context lines carry no capture, so
    /// they fall back to the plain `text` color. Chrome (background/selection) matches `darkPlus` so
    /// the diff sits in the same editor frame; the red/green line colors borrow VS Code's
    /// `gitDecoration` added/deleted hues rather than a textmate scope (VS Code tints diff lines by
    /// background, which has no foreground-color equivalent to copy here).
    static var darkPlusDiff: EditorTheme {
        EditorTheme(
            text: Attribute(color: hex(0xD4D4D4)),
            insertionPoint: hex(0xD4D4D4),
            invisibles: Attribute(color: hex(0x404040)),
            background: hex(0x1E1E1E),
            lineHighlight: hex(0x2A2A2A),
            selection: hex(0x264F78),
            keywords: Attribute(color: hex(0x4EC9B0)),   // hunk headers (`@@`)
            commands: Attribute(color: hex(0x569CD6)),   // unused by diff captures
            types: Attribute(color: hex(0x858585)),      // file-header / metadata lines
            attributes: Attribute(color: hex(0x9CDCFE)),
            variables: Attribute(color: hex(0xD4D4D4)),
            values: Attribute(color: hex(0x569CD6)),
            numbers: Attribute(color: hex(0xB5CEA8)),
            strings: Attribute(color: hex(0xC74E39)),    // deletions (`-`)
            characters: Attribute(color: hex(0xC74E39)),
            comments: Attribute(color: hex(0x81B88B))    // additions (`+`)
        )
    }
}
