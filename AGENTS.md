Always work in the main branch when on the primary worktree, or in the current branch when on a linked worktree. I'll let you know if I want you to create a branch.

@README.md

Steward is an Electron + TypeScript app, and this repo holds nothing else. Build and run it with
`./run.sh`. `./watch.sh` rebuilds and reloads on every edit, for UI work only: a reload throws the
terminals' scrollback away.

The Swift app this replaced is on branch `steward-native`. Source
comments that cite `Steward/…swift` paths resolve there.

`docs/implementation-notes.md` explains the designs that span many files: the markdown preview's
security limits, Claude session pinning, remote workspaces, and the owner logo. Read it before you
change one of them, and update it when its behaviour changes.

## The shipped dependency budget: nine, and it stays nine

| Package | Why nothing else will do |
|---|---|
| `monaco-editor` | The editor |
| `@xterm/xterm` | The terminal |
| `@xterm/addon-fit` | Measures the cell box for `cols`/`rows`; a hand-rolled one is wrong on fractional pixels |
| `@xterm/addon-webgl` | The DOM renderer repaints every row on each status-line redraw |
| `node-pty` | The pty. There is no other option |
| `@vscode/codicons` | The VS Code icon set: a font and a stylesheet |
| `markdown-it` | A hand-rolled parser is a security surface for untrusted READMEs |
| `markdown-it-footnote` | Footnotes need block and inline rules plus a tail pass |
| `mermaid` | Diagrams in markdown. It more than doubles `main.js` and makes the window's `script-src 'self'` load-bearing |

**A shipped dependency must beat the standard library, the platform, and thirty lines of our own
code — in that order.** Build and test tooling is not rationed.

## Tests

- `npm test` (Vitest, `test/unit/`) is safe to run any time.
- `npm run test:live` (`test/integration/`) watches real directories through FSEvents. Under an
  agent sandbox every `fs.watch` fails `EMFILE`, so it reddens there. Do not mock it: it is the only
  check of the batch shape the kernel really sends.
- `npm run test:e2e` (Playwright, `test/e2e/`) launches the real app on its Linux build, in a
  Docker container that it starts, and stops when the run ends. Arguments go to `playwright test`.
  **Agents always use this one. Run the full e2e suite after every task, and again before you call
  anything done**, then fix what it catches.
- `npm run test:e2e:host` runs the same suite outside Docker, on the machine you run it on. It
  does not work in an agent sandbox on macOS: the window never opens.
- `npm run verify:pty` proves node-pty was rebuilt for Electron's ABI. `npm run verify:monaco` proves
  Monaco works under the app's renderer sandbox and CSP. Run `verify:monaco` after a Monaco or Electron
  upgrade.
- `npm run ci` runs everything except `verify:monaco`. `githooks/pre-push` runs it before each
  push; each clone needs `git config core.hooksPath githooks` once. Skip with
  `git push --no-verify` or `SKIP_CI=1`.

`STEWARD_E2E_NO_SANDBOX=1` is for `test:e2e:host` only. Without it Chromium cannot start
its own sandbox, and all specs fail waiting for a navigation. **CI must never set it**;
`launchApp.ts` throws if `CI` is also set. The flag skips one thing: the two `pwd` lines in
`terminals.spec.ts` (`UNSANDBOXED`), because the sandbox shell's profile `cd`s on startup. Every
other red under the flag is real.

e2e runs one worker per spec file, at most six at a time (`playwright.config.ts`). e2e runs set
`STEWARD_TERMINAL_RENDERER=dom`, because `paneText` reads the DOM rows. Each `launchApp` has its
own fixture root, config directory and Chromium profile. The system pasteboard is shared, so a test
that touches it wraps its body in `withClipboard` (`launchApp.ts`). A new spec that uses anything else global — a fixed port, a
path under `$HOME` — needs a lock too. `markdownPreview.spec.ts` runs its own tests in parallel
(`mode: 'parallel'`); do not copy that into a file whose tests share state or write one shared path.

If e2e per-test times climb to ~10s, `sample` a stalled launch and look for
`_ensureAuxServiceAwareOfHostApp`: the ViewBridge stall that `app.setActivationPolicy('accessory')`
under `STEWARD_HIDE_WINDOW` (`main.ts`) avoids.

A test proves nothing until you have watched it fail. `until` in `test/unit/helpers/wait.ts` throws
when its condition never comes true. A test that waits and then asserts that something did **not**
happen needs a positive control after it.

The Linux run is `test/e2e/linux/` (a Dockerfile and `run.sh`). It needs Docker; in sandvault
that is Colima. `launchApp` gives each worker its own Xvfb display: windows that share
one take focus from each other. Keys that Monaco binds differently on Linux use `ControlOrMeta`, or
pick the key by platform. A spec must pass on both platforms; do not add one for macOS-only behaviour.

`.github/workflows/ci.yml` runs lint, typecheck, build, unit tests and the Linux e2e suite.
`test:live` and `verify:pty` need a Mac and run only from the pre-push hook. **A green CI is not a
green suite**, and CI cannot block a merge: the hook is the gate. Unit tests must pass on Linux
too, so do not hard-code macOS paths or Apple git defaults. The CI install is
`npm ci --ignore-scripts`, so nothing on the runner may load Electron or node-pty.

Lint is `oxlint --deny-warnings`. `.oxlintrc.json` turns three rules off and says why. Do not
"fix" a `for (const x of [...collection])`: the spread is a snapshot, because the loop mutates
what it walks.

## Rules that do not bend

- **No literal colour, radius, shadow or body type size outside `src/renderer/theme.css`.** Add a
  token instead. xterm, Monaco and the preview frame read tokens through `themeValue`.
  `cssBundle.test.ts` enforces the colour rule. The one exception is a glyph size on an icon.
- **All config lives in `~/.config/steward/`, or `STEWARD_CONFIG_DIR`.** The one exception is the
  tasks folder, when the user sets one (`docs/implementation-notes.md`, *Tasks*).
- `contextIsolation: true`, `nodeIntegration: false`, a typed preload bridge. This app renders
  markdown from cloned repositories. No `node:*` import may reach the renderer.
- No UI framework. A component owns its element and disposes what it made, through the `View`
  interface (`src/renderer/dom.ts`).
- No destructive command text anywhere, in any payload, comment or example.
  `test/unit/noDestructivePayloads.test.ts` enforces it.

## Three things that will bite again

- **`node-pty` needs a rebuild against Electron's ABI** on every Electron upgrade. `postinstall`
  does it.
- **Monaco claims many key combinations.** The app's shortcuts (⌘2, ⌘3, ⌘K) must win.
- **A `<webview>` goes blank the moment anything above it is re-parented.** Never take apart a
  splitter around the file viewer; hide panes with `setEndCollapsed`. Only the file-tree toggle in
  `test/e2e/browser.spec.ts` catches this.

## The icon

`npm run build:icons` regenerates `assets/icon.png`, `icon.icns` and `icons.lock` from the two SVGs.
It needs `rsvg-convert` (`brew install librsvg`), so it is not in `build`, `package` or `ci`. It
writes the `.icns` itself because `iconutil` and `sips` fail under the agent sandbox.
`test/unit/iconSources.test.ts` holds the source rules and checks `icons.lock`.
