// swift-tools-version: 5.9
// The swift-tools-version declares the minimum version of Swift required to build this package.

import PackageDescription

// Locally vendored copy of CodeEditApp/CodeEditSourceEditor 0.15.2 (upstream commit
// 424453d2232c9912933a3b5a1f3d3df669404ed0), carrying a fix to the line-fold system so code
// folding can be enabled without crashing (see Sources/.../LineFolding, f-113). Steward depends on
// CodeEditSourceEditor directly; this local package overrides the remote 0.15.2 by package identity
// so the fix takes effect without forking. The SwiftLint build plugin and the test target from
// upstream's manifest are dropped here — they only add build-time tooling and test dependencies
// that Steward doesn't need to compile the library. CodeEditTextView is itself vendored (f-132),
// resolved in place of the remote 0.12.1 by identity.
let package = Package(
    name: "CodeEditSourceEditor",
    platforms: [.macOS(.v13)],
    products: [
        // A source editor with useful features for code editing.
        .library(
            name: "CodeEditSourceEditor",
            targets: ["CodeEditSourceEditor"]
        )
    ],
    dependencies: [
        // A fast, efficient, text view for code.
        .package(
            url: "https://github.com/CodeEditApp/CodeEditTextView.git",
            from: "0.12.1"
        ),
        // tree-sitter languages
        .package(
            url: "https://github.com/CodeEditApp/CodeEditLanguages.git",
            exact: "0.1.20"
        ),
        // CodeEditSymbols
        .package(
            url: "https://github.com/CodeEditApp/CodeEditSymbols.git",
            exact: "0.2.3"
        ),
        // Rules for indentation, pair completion, whitespace
        .package(
            url: "https://github.com/ChimeHQ/TextFormation",
            from: "0.8.2"
        )
    ],
    targets: [
        // A source editor with useful features for code editing.
        .target(
            name: "CodeEditSourceEditor",
            dependencies: [
                "CodeEditTextView",
                "CodeEditLanguages",
                "TextFormation",
                "CodeEditSymbols"
            ]
        )
    ]
)
