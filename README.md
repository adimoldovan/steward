# Steward

A native macOS command center to view and coordinate AI-assisted projects.

Each **workspace** (a project path) opens into a single window with two embedded live
terminals — one auto-running Claude Code, one a free shell — plus a file browser and file
viewer, all rooted at the workspace path. macOS-only, personal use.

Built with SwiftUI + [SwiftTerm](https://github.com/migueldeicaza/SwiftTerm).

## Tests

The project (generated from `project.yml` via [XcodeGen](https://github.com/yonaskolb/XcodeGen)) has two test schemes:

- **`Steward`** — runs the unit tests (`StewardTests`) only. This is the default; nothing pops up.
- **`StewardUITests`** — runs the XCUITest UI tests (`StewardUITests`). macOS UI tests can't run headless: they launch the real app window, so it will appear on screen while they run.

Run the unit tests (the usual case):

```sh
xcodebuild test -scheme Steward -destination 'platform=macOS' -skipPackagePluginValidation
```

Run the UI tests only:

```sh
xcodebuild test -scheme StewardUITests -destination 'platform=macOS' -skipPackagePluginValidation
```

Run everything (unit + UI) — two invocations, since `xcodebuild` takes one scheme at a time:

```sh
xcodebuild test -scheme Steward -destination 'platform=macOS' -skipPackagePluginValidation
xcodebuild test -scheme StewardUITests -destination 'platform=macOS' -skipPackagePluginValidation
```

`-skipPackagePluginValidation` is required because CodeEditSourceEditor bundles a SwiftLint build plugin. After editing `project.yml`, run `xcodegen generate`.

## Terminal mouse behavior

Mouse **clicks and drags are not forwarded to programs running in the terminal** (e.g.
selecting a Claude Code menu item by clicking it does nothing — use the keyboard). This is
intentional, and it applies to any mouse-aware program, not just Claude Code: the mouse also
won't drive `vim` (`set mouse=a`), `tmux`, `htop`, or `less`. Use their keyboard controls.

The trigger is a SwiftTerm 1.13 bug: it mis-encodes a button-less hover as a *left-button*
mouse event when a full-screen program enables any-event mouse tracking (DEC mode 1003), so
merely hovering over a menu option commits it. SwiftTerm's mouse encoding is `public`, not
`open`, and the bug can't be narrowed to only motion reporting from outside the library, so
mouse reporting is turned off entirely (`allowMouseReporting = false`) rather than forking
SwiftTerm. This app is keyboard-driven, so losing program mouse interaction is an acceptable
trade for never committing a choice by accident.

In exchange:

- **Hover** never commits a choice.
- **Click-drag** selects terminal text, including inside full-screen programs like Claude
  Code, and the selection now persists as new output streams in.
- **Scroll wheel** is still forwarded to mouse-tracking programs (handled separately).

> Implementation plan in progress.
