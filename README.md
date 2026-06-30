# Steward

A native macOS command center to view and coordinate AI-assisted projects.

Each **workspace** (a project path) opens into a single window with two embedded live
terminals — one auto-running Claude Code, one a free shell — plus a file browser and file
viewer, all rooted at the workspace path. macOS-only, personal use.

Built with SwiftUI + [SwiftTerm](https://github.com/migueldeicaza/SwiftTerm).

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
