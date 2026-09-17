# StewardX — design decisions for the rewrite

**Status:** accepted, 2026-09-08.
**Supersedes:** nothing. The Swift app is frozen on branch `steward-native` at `0e7b4eb`.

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

There are **two budgets, not one**, because a package that ships in the app and a package
that only runs on this machine are not the same kind of cost. A shipped dependency is
weight, attack surface, and a thing to keep upgrading forever. A test tool is none of
those — it never reaches the user, and if it rots we delete it in an afternoon.

The first budget is hard. The second is pragmatic.

### Budget 1 — ships in the app: seven packages, and it stays seven

| Package | Why nothing else will do | Status |
|---|---|---|
| `monaco-editor` | The editor. One of the two reasons for the rewrite | reserved, Phase 3 |
| `@xterm/xterm` | The terminal. The other reason | spent, Phase 2 |
| `@xterm/addon-fit` | 2 KB. Measures the cell box to get `cols`/`rows` right. Hand-rolling this is twenty lines that are wrong on fractional pixels | spent, Phase 2 |
| `node-pty` | The pty. There is no other option on npm | spent, Phase 2 |
| `@vscode/codicons` | A font file and a stylesheet, no code. It **is** the VS Code icon set | spent, Phase 0 |
| `markdown-it` | The markdown parser VS Code uses. A CommonMark and GFM parser is not thirty lines, and a hand-rolled one is a security surface for untrusted READMEs | spent, Phase 8 |
| `markdown-it-footnote` | From the markdown-it organisation, no dependencies. Footnotes need block and inline rules plus a tail pass; task lists and heading ids were small enough to write in-tree, this was not | spent, Phase 8 |

Phases 0 to 3 spent five, and Phase 8 adds two for markdown. `markdown-it` brings five small
transitive packages that reach the bundle, `entities` and `linkify-it` the largest. Anything
else must be argued for in the phase plan that wants it, against the rejection table below.

**Rule: a shipped dependency must earn its place against the standard library, the
platform, and thirty lines of our own code — in that order.**

#### What we deliberately do not ship

Judged against Budget 1. None of this applies to test or build tooling.

| Rejected | Used instead |
|---|---|
| React, Vue, Svelte, any framework | Hand-written DOM, as VS Code does. A 25-line `h()` helper and a `View` interface, in `src/renderer/dom.ts`. That is the whole UI layer |
| A widget or component library | VS Code's look comes from its **CSS tokens** and **codicons**, not its widget classes. We take the tokens and the icons and write the few widgets we need |
| `@parcel/watcher`, chokidar | `fs.watch(dir, { recursive: true })`. On macOS this **is** FSEvents, in the standard library, verified to report nested paths. We add our own debounce, which is most of what a watcher library is. (emdash ships `@parcel/watcher`; it watches many roots across SSH, we watch one local folder) |
| `electron-store`, `conf` | `fs.writeFile` to a temp file plus `fs.rename`. `WorkspaceStore` already does exactly this and its atomic-write behaviour is what we must copy |
| SQLite, an ORM, migrations | `workspaces.json`. emdash needs a database because it stores conversation history. We store a list of folders |
| A CSS framework or preprocessor | Plain CSS with custom properties. That is what VS Code's tokens already are |
| `pdf.js` | Chromium has a PDF viewer. Try `<embed>` first in Phase 3 |
| `@octokit/rest`, `@linear/sdk` | Shell out to `gh` and `fizzy` through one runner. See the prior-art section: this is a deliberate divergence, not an oversight |

### Budget 2 — build and test: whatever makes the tests good

| Package | For |
|---|---|
| `electron` | The shell |
| `typescript` | The language |
| `esbuild` | The bundler |
| `vitest` | Unit tests, including everything that touches the DOM |
| `happy-dom` | Vitest's DOM environment. Lighter than jsdom |
| `@playwright/test` | End-to-end tests, driving the real app through `_electron` |
| `@electron/rebuild` | Rebuilds `node-pty` against Electron's ABI. Arrives with `node-pty` in Phase 2 |

`electron-builder` joins them in Phase 11, for packaging only.

We do **not** economise here. The Swift app has 24k lines of tests against 29k lines of
code, and that ratio is why it can be rewritten at all — the tests are the specification.
StewardX earns the same treatment. A test tool that saves an hour of writing a test has
paid for itself.

### Why not `node --test`

It was considered and rejected. `node --test` with `--experimental-strip-types` runs
TypeScript directly and needs no packages at all, which is genuinely tempting. It fails
on two counts:

- **No DOM.** Everything the renderer draws would go untested, or would need jsdom
  bolted on — at which point the saving is one package, not two.
- **The stripper is experimental and partial.** No enums, no namespaces, no parameter
  properties. That is a permanent tax on 11k lines of ported logic to avoid a dev
  dependency.

## Testing strategy

Three layers, and each phase says which of them it owes.

- **Unit (Vitest, `npm test`).** Pure logic — parsing, grouping, path handling, diff
  arithmetic, the Claude hook settings, the markdown sanitiser. This is where the ported
  `StewardTests` land, near enough line for line. Fast, run constantly, run by agents.
- **Component (Vitest + `happy-dom`, also `npm test`).** Anything that builds DOM: the
  sidebar rows, the file tree, tabs, the command palette matcher's rendering. A component
  is a function returning a `View`, so a test makes one, asserts on `view.el`, and calls
  `dispose()`. No framework needed on either side.
- **End-to-end (Playwright, `npm run test:e2e`).** The real app, launched through
  `_electron.launch()`. Reserved for what only the whole app can prove — and the two
  faults that justify the rewrite live here:
  - a full-screen program in a terminal responds to a **mouse click** (Phase 2);
  - a long line **scrolls horizontally** with word-wrap off (Phase 3, issue #69);
  - Claude session pinning: two panes on one folder hold two conversations (Phase 2/6);
  - the markdown preview refuses to navigate and refuses `../../../etc/passwd` (Phase 8).

  These open a real window, so they stay out of `npm test` and are never run unattended —
  the same rule `StewardUITests` lives under today.

Every phase merges with its unit tests. A phase whose acceptance criterion is a
behaviour, not a value, owes an end-to-end test for it.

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
| Unit and component tests | `vitest` + `happy-dom` |
| End-to-end tests | `@playwright/test`, driving Electron |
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

## Options considered and not taken

Two ways of building **on** VS Code rather than beside it were weighed before the plan was
written. Both are recorded here so they are not re-proposed.

### A VS Code extension

Install VS Code, ship a Steward extension and a Profile. It gets the whole workbench free
and forever with no rebase: editor, tabs, explorer, search, SCM, diff, terminal, themes. An
extension can add an activity-bar container, tree and webview views, editor tabs, terminals
with any cwd, commands, keybindings, and entries in existing menus.

What it cannot do is **remove** anything built in. There is no API to delete a command, a
menu entry, or a view container — `when` clauses gate only your own contributions, the
File/Edit menu bar stays, and the app keeps Microsoft's name and icon. Chrome can be hidden
by hand and remembered in a Profile, never removed programmatically.

The deeper mismatch is structural. VS Code's centre is one folder per window; Steward's is a
list of live workspaces in one window. Switching would mean
`vscode.openFolder(forceReuseWindow)`, which reloads the window and restarts the extension
host on every switch.

**A throwaway extension was built to measure this** (commit `2687ff2`, since removed —
recover it from git if the question reopens). It read the live config, drew the grouped
tree, switched folders, and logged timings across the host restart. Two numbers came back
before it was dropped, and both are worth keeping:

- Parsing `workspaces.json` and grouping **61 active workspaces: 1 ms.** The tree is free.
- `git status` across all **37 roots in parallel: 864 ms.** A full cross-workspace status
  refresh costs about a second, and the host restarting on every switch means paying it
  every time. Annoying, not fatal.

The question that would have decided it — whether a warm `claude` terminal survives a folder
switch, given that `terminal.integrated.enablePersistentSessions` is on by default — **was
never measured.** The extension path is therefore *not pursued*, not *disproved*. If the
rewrite ever stalls, this is the cheap thing to try before giving up.

### A VS Code fork

Cursor, Windsurf, VSCodium and Positron all fork. It gives total control — rename, delete
menus, restructure the workbench — at the cost of rebasing a 2M-line codebase against every
upstream release, plus losing the Marketplace and the proprietary extensions.

Rejected for a reason specific to this app: **Cursor forks to keep the workbench and add to
it; Steward would fork to replace it.** A sidebar of a dozen live workspaces is not VS
Code's model, so we would be rebasing, forever, the very code we deleted. That is the worst
of both.

## Prior art, and what it changed here

[emdash](https://github.com/generalaction/emdash) (YC W26, open source) builds nearly the
same app: an Electron desktop running coding agents in isolated git worktrees, locally or
over SSH, with issue-tracker integration and diff review. Its manifest is public, so the
choices below are checked against a shipping product instead of reasoned from first
principles.

**Where it agrees with this document:** Electron; `monaco-editor`; `@xterm/xterm` with
`node-pty` pinned to an exact version; TypeScript strict; a preload bridge exposing a tiny
surface; Vitest with separate node and browser **projects**; electron-builder.

**Where it goes further and we deliberately do not:**

| emdash | StewardX | Why |
|---|---|---|
| React 19, MobX, Tailwind 4, framer-motion | Hand-written DOM | They have a team. We have a budget |
| `better-sqlite3` + Drizzle + migrations | `workspaces.json` | They store conversation history. We store a list |
| Nx + pnpm monorepo | One `stewardx/` package | One app does not need a build graph |
| `electron-vite` | `esbuild.mjs`, 15 lines | Ours does the same minus renderer HMR. If the build config grows, this is the fallback |
| `@octokit/rest`, `@linear/sdk`, `@gitbeaker/rest` | Shell out to `gh` and `fizzy` | **Ours is better for this app.** Steward exists partly to keep a work and a personal identity apart. A token inside the app defeats that; a prefixed CLI call runs as whichever identity that machine is authenticated as |

**Where it corrected us:** `@electron/rebuild`. See risk 1.

**Where it may be ahead of us.** emdash carries `@agentclientprotocol/sdk` and calls its
pty path *legacy*. [ACP](https://agentclientprotocol.com) lets a GUI drive a coding agent
with structured messages — tool-call cards, inline diffs, native permission dialogs —
instead of a terminal emulator. Claude Code speaks it.

We are not taking that road. Steward's premise is the **real** Claude Code TUI, and this
rewrite exists partly to make its menus mouse-driveable. But it is a live option, so
**Phase 2 keeps the pty behind a seam**: the renderer talks to a session interface, never
to `node-pty` directly, so an ACP-backed session could be added beside the pty one later
without touching the panes.

**Superset** ([superset-sh/superset](https://github.com/superset-sh/superset), Elastic License 2.0) is
the closer analogue, found on 2026-09-17, and from then on the design reference. Its stack is further
from ours than emdash's; what it offers is what it learned. The analysis and what StewardX takes from
it: `docs/superpowers/research/2026-09-17-superset.md`.

**A note on the category.** Crystal — Electron, MIT, the same shape as Steward — was
deprecated in February 2026. Vibe Kanban's company shut down in April 2026. Melty was
abandoned by its own authors in favour of Conductor. Three of the nearest analogues died
or changed hands within a year. Steward is a personal tool with no business model to
fail, which is its advantage. It is also a reason to depend on none of them, and not to
assume emdash will be here in two years.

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

The markdown preview is the one place the renderer's CSP widens: `img-src` gains `https:` and
`stewardx-markdown:`. The preview is a `srcdoc` frame, and a srcdoc document inherits the app's
policy on top of its own, so without the widening no badge or workspace image could load. The
cost is that the app window, too, may now show a remote image; script stays `'self'` only. The
frame's own policy is the narrower one (`default-src 'none'`, `script-src 'none'`, images from
those two sources only, no `'self'`), its `sandbox` has no `allow-scripts`, and every URL is
rewritten before the document reaches it. `frame-src` does not change. By our reading of the HTML
and CSP specs, a srcdoc load is not a fetch, so no fetch directive is checked for it; the preview's
end-to-end test is what proves that in Chromium.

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

1. **`node-pty` is a native module and needs rebuilding for Electron.** An earlier draft
   of this document argued otherwise: `node-pty` 1.1.0 builds on `node-addon-api`, so it
   is N-API, so it ought to be ABI-stable across runtimes. That reasoning was wrong in
   practice. emdash ships `node-pty` pinned at exactly 1.1.0 **and** `@electron/rebuild`
   4.0.1 — a team running this precise combination in production did not get away without
   it. So `@electron/rebuild` is in the budget from Phase 2, wired into `postinstall`.
   `node-pty` also compiles at install time and needs the Xcode command line tools.
   Expect this to bite again on every Electron upgrade.
2. **Many warm workspaces in one renderer.** Steward keeps a dozen workspaces running.
   Twelve workspaces means twenty-four ptys and twenty-four xterm instances. Keep the
   ptys, dispose the xterm views of workspaces you are not looking at, and restore them
   from the pty's own scrollback.
3. **Monaco's keyboard map against the app's.** Monaco claims many key combinations.
   Steward's own shortcuts (⌘1..9, the command palette) must win where they conflict.
4. **The hand-written DOM becoming spaghetti.** No framework means no imposed structure.
   The `View` interface and one rule — a component owns its element and disposes what it
   made — are what stand between us and a mess. Hold to them.
5. **End-to-end tests open a real window.** Playwright's Electron driver gives no
   headless mode on macOS. Agents must not run `npm run test:e2e` unprompted, for the
   reason `StewardUITests` is a separate scheme: it takes over the screen.
6. **The rewrite outlives the appetite for it.** This is why every phase ships something
   usable and why Steward keeps working until the last one.

## Rules that hold for every phase

- `main` always builds and runs **both** apps. The Swift tree is deleted in one commit,
  at the end, and not before.
- Every push to `main` leaves StewardX launchable and no worse than the push before.
- Ported logic keeps its tests. The 24k lines of `StewardTests` are the specification
  for the 11k lines of portable logic; translate the tests with the code, in the same
  commit.
- A new **shipped** dependency needs an argument in the phase plan that proposes it,
  measured against Budget 1. A dev or test dependency needs only to be useful.
- A phase merges with its unit tests. A phase whose acceptance is a behaviour owes an
  end-to-end test for it.
