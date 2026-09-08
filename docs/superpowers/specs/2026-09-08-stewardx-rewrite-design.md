# StewardX — design decisions for the rewrite

**Status:** accepted, 2026-09-08.
**Supersedes:** nothing. The Swift app is frozen on branch `1.0-macos-native` at `0971ca5`.

## Why

Steward is a native SwiftUI app. Two of its parts are a constant cost, and both are
parts VS Code already solved:

- The editor. `CodeEditSourceEditor` needs a vendored, patched copy of
  `CodeEditTextView`, has folding disabled because the fold calculator crashes, and
  cannot scroll horizontally with word-wrap off (#69). Monaco has none of these faults.
- The terminal. SwiftTerm 1.13 mis-encodes hover as a left click under DEC mode 1003,
  so mouse reporting is off entirely and no full-screen program in a Steward terminal
  can be driven with the mouse. xterm.js does not have this fault.

The decision is to rewrite the whole app on VS Code's stack, not only to replace those
two parts. The user wants VS Code's look and feel throughout.

## What we are moving to

| Concern | Choice | Note |
|---|---|---|
| Shell | Electron | Chromium renderer + Node main, as VS Code |
| Language | TypeScript, `strict: true` | |
| Bundler | esbuild | VS Code's own bundler |
| UI | React + VS Code design tokens + `@vscode/codicons` | See "Deviation from VS Code" below |
| Editor and diff | `monaco-editor` | |
| Terminal | `@xterm/xterm` + `node-pty` | |
| File watching | `@parcel/watcher` | VS Code's watcher |
| Markdown | `markdown-it` + GFM plugins | VS Code's markdown renderer |
| Unit tests | Vitest | |
| End-to-end tests | Playwright (`_electron`) | Opens a window. Never run by default |
| Packaging | electron-builder | |
| Secrets | Electron `safeStorage` | Replaces Keychain `SecItem` |

### Deviation from VS Code: React

VS Code writes its UI as hand-built DOM with its own widget, list, and tree library. It
does this for historical reasons and because it also compiles to the web. Copying that
choice would mean writing a widget library before writing the app.

The look and feel the user wants comes from VS Code's **CSS design tokens** and its
**codicon** icon set, not from the absence of a UI framework. So StewardX uses React
with those tokens. The result looks like VS Code; the code is a fraction of the size.

If this turns out wrong, it is reversible per component — the tokens and codicons stay
whichever way the DOM is produced.

## Running both apps at the same time

Steward and StewardX must run side by side until the cutover. They are kept apart on
every axis that macOS or the file system could confuse:

| Axis | Steward (frozen) | StewardX |
|---|---|---|
| Bundle id | `com.adimoldovan.Steward` (`.debug` for dev) | `com.adimoldovan.StewardX` (`.debug` for dev) |
| Display name | Steward / Steward Dev | StewardX / StewardX Dev |
| Icon | slate blue / violet | new colour, chosen in Phase 0 |
| Config dir | `~/.config/steward/` | `~/.config/stewardx/` |
| Claude hook env var | `STEWARD_SPACE_ID` | `STEWARDX_SPACE_ID` |
| Claude hook settings | `~/.config/steward/claude-sessions/hook-settings.json` | `~/.config/stewardx/claude-sessions/hook-settings.json` |
| Repo location | repo root (unchanged) | `stewardx/` |

`~/.claude/projects/` is Claude Code's own store. Both apps read and write it, as any
two terminals would. Nothing changes there.

### The workspace config, in two stages

Both apps must show the same workspaces while the rewrite runs, and neither may corrupt
the other's writes.

- **Phases 1 to 4, read-only.** StewardX reads `~/.config/steward/workspaces.json`
  directly. Two readers cannot corrupt a file. Steward stays the only writer, so you keep
  adding and removing workspaces there and StewardX sees them at once.
- **Phase 5 onward, forked.** When StewardX gains write operations it copies the config
  to `~/.config/stewardx/workspaces.json` on first launch and never touches Steward's
  copy again. From that point StewardX is the app you manage workspaces in. A
  `File ▸ Re-import from Steward` menu item re-copies on demand.

The schema does not change. `workspaces.json` written by either app stays readable by
the other, so a fallback to Steward is always possible.

## Process model

One Electron main process, one renderer per window, `node-pty` in the main process.

VS Code puts ptys in a separate host process so a renderer crash does not kill the
shells. StewardX starts without that: it is one window, and the extra process costs
complexity we do not need yet. If renderer crashes turn out to kill live Claude sessions,
move `node-pty` to a `utilityProcess` — the IPC surface is the same either way.

`contextIsolation: true`, `nodeIntegration: false`, a typed preload bridge. This is not
optional: StewardX renders markdown from repositories you clone.

## What we lose, knowingly

- **QuickLook.** `QLPreviewView` previews any file type for free. StewardX renders
  images and PDFs itself (`<img>`, pdf.js) and offers "Open externally" for the rest.
- **TCC grants.** Full Disk Access and Automation grants are keyed to the code
  signature. Electron makes this no better and no worse, but the grants must be given
  again for the new app.
- **Memory.** Electron's baseline is a few hundred megabytes against the Swift app's
  tens. With many warm workspaces this matters — see the Phase 2 note on disposing
  inactive terminal views while keeping their ptys.

## Risks to watch

1. **`node-pty` is a native module.** It must be rebuilt against Electron's ABI
   (`electron-rebuild`). This bites in Phase 2 and again on every Electron upgrade.
2. **Many warm workspaces in one renderer.** Steward keeps a dozen workspaces running.
   Twelve workspaces means twenty-four ptys and twenty-four xterm instances. Keep the
   ptys, dispose the xterm views of workspaces you are not looking at, and restore them
   from the pty's own scrollback.
3. **Monaco's keyboard map against the app's.** Monaco claims many key combinations.
   Steward's own shortcuts (⌘1..9, the command palette) must win where they conflict.
4. **The rewrite outlives the appetite for it.** This is why every phase ships something
   usable and why Steward keeps working until the last one.

## Rules that hold for every phase

- `main` always builds and runs **both** apps. The Swift tree is deleted in one commit,
  at the end, and not before.
- Every push to `main` leaves StewardX launchable and no worse than the push before.
- Ported logic keeps its tests. The 24k lines of `StewardTests` are the specification
  for the 11k lines of portable logic; translate the tests with the code, in the same
  commit.
- Playwright end-to-end tests open a real window. They stay behind `npm run test:e2e`
  and are never part of the default test command, for the same reason `StewardUITests`
  is a separate scheme.
