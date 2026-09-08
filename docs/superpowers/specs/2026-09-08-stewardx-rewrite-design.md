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

## The dependency budget

**Rule: a dependency must earn its place against the standard library, the platform, and
thirty lines of our own code — in that order.** VS Code's stack is Electron, TypeScript,
esbuild, Monaco and xterm.js. Everything else it uses, it wrote. So do we.

### The whole list

**Ships in the app (5):**

| Package | Why nothing else will do |
|---|---|
| `monaco-editor` | The editor. One of the two reasons for the rewrite |
| `@xterm/xterm` | The terminal. The other reason |
| `@xterm/addon-fit` | 2 KB. Measures the cell box to get `cols`/`rows` right. Hand-rolling this is twenty lines that are wrong on fractional pixels |
| `node-pty` | The pty. There is no other option on npm |
| `@vscode/codicons` | A font file and a stylesheet, no code. It **is** the VS Code icon set |

**Build and test (3):** `electron`, `typescript`, `esbuild`.

Phase 8 adds `markdown-it` and its GFM plugins. Nothing else is planned. A phase that
wants a new dependency argues for it in that phase's plan.

### What we deliberately do not take

| Rejected | Used instead |
|---|---|
| React, Vue, Svelte, any framework | Hand-written DOM, as VS Code does. A 25-line `h()` helper and a `View` interface, in `src/renderer/dom.ts`. That is the whole UI layer |
| A widget or component library | VS Code's look comes from its **CSS tokens** and **codicons**, not from its widget classes. We take the tokens and the icons and write the few widgets we need |
| Vitest, Jest, Mocha | `node --test` with `--experimental-strip-types`. Node 22.22.3 runs TypeScript test files directly, verified. No runner, no config file |
| Playwright | Nothing, for now. The logic worth testing is pure and unit-tested; the rest is judged by eye. Add it when a regression escapes twice |
| `@parcel/watcher`, chokidar | `fs.watch(dir, { recursive: true })`. On macOS this **is** FSEvents, in the standard library, verified to report nested paths. We add our own debounce, which every watcher library is mostly made of anyway |
| `@electron/rebuild` | `node-pty` 1.1.0 builds on `node-addon-api`, so it is N-API and ABI-stable across Node and Electron. Verify this in Phase 2; add the rebuild step only if the import actually fails |
| `electron-store`, `conf` | `fs.writeFile` to a JSON file. The Swift app's `WorkspaceStore` is the same thing and its atomic-write behaviour is what we must copy |
| `electron-builder` | Nothing until Phase 11. Nothing is packaged before the cutover; `npx electron .` runs the app |
| A CSS framework or preprocessor | Plain CSS with custom properties. That is what VS Code's tokens already are |
| `pdf.js` | Chromium has a PDF viewer. Try `<embed>` first in Phase 3 |

## What we are moving to

| Concern | Choice |
|---|---|
| Shell | Electron — Chromium renderer + Node main, as VS Code |
| Language | TypeScript, `strict: true` |
| Bundler | esbuild — VS Code's own bundler |
| UI | Hand-written DOM + VS Code design tokens + codicons |
| Editor and diff | `monaco-editor` |
| Terminal | `@xterm/xterm` + `node-pty` |
| File watching | `node:fs` `watch(…, { recursive: true })` |
| Markdown | `markdown-it` + GFM plugins, from Phase 8 |
| Tests | `node --test --experimental-strip-types` |
| Secrets | Electron `safeStorage` — replaces Keychain `SecItem` |
| Packaging | electron-builder, Phase 11 only |

### The UI layer, in full

`src/renderer/dom.ts` is the entire abstraction over the DOM:

```ts
export interface View {
  readonly el: HTMLElement
  dispose(): void
}

type Child = Node | string | null | undefined
type Attrs = Record<string, string | number | boolean | EventListener | null | undefined>

export function h<K extends keyof HTMLElementTagNameMap>(
  tag: K, attrs: Attrs = {}, ...children: Child[]
): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag)
  for (const [key, value] of Object.entries(attrs)) {
    if (value == null || value === false) continue
    if (typeof value === 'function') el.addEventListener(key.slice(2).toLowerCase(), value)
    else el.setAttribute(key, String(value))
  }
  for (const child of children) if (child != null) el.append(child)
  return el
}
```

A component is a function returning a `View`. It owns its `el`, and `dispose()` removes
its listeners and its children's. There is no virtual DOM, no reconciler, and no
re-render: a component that changes exposes a method that mutates its own nodes.

If this proves too thin for the file tree or the sidebar, the answer is a list widget of
our own — the way VS Code has one — not a framework.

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
  images itself, tries Chromium's built-in viewer for PDFs, and offers "Open externally"
  for everything else.
- **TCC grants.** Full Disk Access and Automation grants are keyed to the code
  signature. Electron makes this no better and no worse, but the grants must be given
  again for the new app.
- **Memory.** Electron's baseline is a few hundred megabytes against the Swift app's
  tens. With many warm workspaces this matters — see the Phase 2 note on disposing
  inactive terminal views while keeping their ptys.

## Risks to watch

1. **`node-pty` is a native module.** It compiles at install and needs the Xcode command
   line tools. It should be ABI-stable under Electron because it is N-API, but that is
   an assumption to test in Phase 2, not a fact yet.
2. **Many warm workspaces in one renderer.** Steward keeps a dozen workspaces running.
   Twelve workspaces means twenty-four ptys and twenty-four xterm instances. Keep the
   ptys, dispose the xterm views of workspaces you are not looking at, and restore them
   from the pty's own scrollback.
3. **Monaco's keyboard map against the app's.** Monaco claims many key combinations.
   Steward's own shortcuts (⌘1..9, the command palette) must win where they conflict.
4. **The hand-written DOM becoming spaghetti.** No framework means no imposed structure.
   The `View` interface and one rule — a component owns its element and disposes what it
   made — are what stand between us and a mess. Hold to them.
5. **`--experimental-strip-types` is experimental.** It cannot handle enums, namespaces,
   or parameter properties. Do not use those. If Node drops the flag, esbuild can emit
   the test bundle instead; it is already in the toolchain.
6. **The rewrite outlives the appetite for it.** This is why every phase ships something
   usable and why Steward keeps working until the last one.

## Rules that hold for every phase

- `main` always builds and runs **both** apps. The Swift tree is deleted in one commit,
  at the end, and not before.
- Every push to `main` leaves StewardX launchable and no worse than the push before.
- Ported logic keeps its tests. The 24k lines of `StewardTests` are the specification
  for the 11k lines of portable logic; translate the tests with the code, in the same
  commit.
- A new dependency needs an argument in the phase plan that proposes it, measured
  against the budget above.
