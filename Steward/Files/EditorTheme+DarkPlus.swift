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
    /// unified-diff colors — additions green, deletions red, hunk headers teal, and the
    /// `diff`/`index`/`+++`/`---` file-header lines a muted gray. Context lines carry no capture, so
    /// they fall back to the plain `text` color. Chrome (background/selection) matches `darkPlus` so
    /// the diff sits in the same editor frame.
    ///
    /// The dimmed green/red are the word-level highlight (#194): where a removed line and its added
    /// counterpart could be paired, the text they share is dimmed to these and only the edit itself
    /// keeps the full color, so the eye lands on the actual change instead of the whole line. Each is
    /// its line color at 60% over the background. VS Code marks the same distinction with a faint
    /// line tint under a stronger word tint, which has no foreground-color equivalent to copy here,
    /// since the editor's capture attributes carry no background
    /// (`TextViewController.attributesFor` returns font, foreground and kern only).
    ///
    /// That pairing is why the deletion red is no longer VS Code's `gitDecoration` hue (#C74E39, kept
    /// through #39): at 3.63:1 on this background it had no room to dim — a 60% blend of it lands at
    /// 2.09:1, well under the 3:1 floor, and most of a removed line is that muted text. The lighter
    /// red below is the same hue with the headroom to halve, so both sides dim by ~2.1x and stay
    /// legible: full 6.92:1 / 7.27:1, muted 3.34:1 / 3.47:1 (red / green).
    static var darkPlusDiff: EditorTheme {
        EditorTheme(
            text: Attribute(color: hex(0xD4D4D4)),
            insertionPoint: hex(0xD4D4D4),
            invisibles: Attribute(color: hex(0x404040)),
            background: hex(0x1E1E1E),
            lineHighlight: hex(0x2A2A2A),
            selection: hex(0x264F78),
            keywords: Attribute(color: hex(0x4EC9B0)),   // hunk headers (`@@`)
            commands: Attribute(color: hex(0x569CD6)),   // unreachable from any capture
            types: Attribute(color: hex(0x858585)),      // file-header / metadata lines
            attributes: Attribute(color: hex(0x976258)), // deletions: text the addition kept
            variables: Attribute(color: hex(0xD4D4D4)),
            values: Attribute(color: hex(0x569CD6)),     // unreachable from any capture
            numbers: Attribute(color: hex(0x597A5F)),    // additions: text the deletion already had
            strings: Attribute(color: hex(0xE8907E)),    // deletions (`-`)
            characters: Attribute(color: hex(0xE8907E)), // unreachable from any capture
            comments: Attribute(color: hex(0x81B88B))    // additions (`+`)
        )
    }
}
