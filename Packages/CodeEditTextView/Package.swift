// swift-tools-version: 5.9
// The swift-tools-version declares the minimum version of Swift required to build this package.

import PackageDescription

// Locally vendored copy of CodeEditApp/CodeEditTextView 0.12.1 (upstream commit
// d7ac3f11f22ec2e820187acce8f3a3fb7aa8ddec), carrying a one-line fix to the
// word-wrap typesetter (see Sources/.../Typesetter.swift). Steward pulls CodeEditTextView in
// transitively through CodeEditSourceEditor; this local package overrides that remote 0.12.1 by
// package identity so the fix takes effect without forking. The SwiftLint build plugin and the
// test target from upstream's manifest are dropped here — they only add build-time tooling and
// test dependencies that Steward doesn't need to compile the library.
let package = Package(
    name: "CodeEditTextView",
    platforms: [.macOS(.v13)],
    products: [
        // A Fast, Efficient text view for code.
        .library(
            name: "CodeEditTextView",
            targets: ["CodeEditTextView"]
        ),
    ],
    dependencies: [
        // Text mutation, storage helpers
        .package(
            url: "https://github.com/ChimeHQ/TextStory",
            from: "0.9.0"
        ),
        // Useful data structures
        .package(
            url: "https://github.com/apple/swift-collections.git",
            .upToNextMajor(from: "1.0.0")
        )
    ],
    targets: [
        // The main text view target.
        .target(
            name: "CodeEditTextView",
            dependencies: [
                "TextStory",
                .product(name: "Collections", package: "swift-collections"),
                "CodeEditTextViewObjC"
            ]
        ),

        // ObjC addons
        .target(
            name: "CodeEditTextViewObjC",
            publicHeadersPath: "include"
        ),
    ]
)
