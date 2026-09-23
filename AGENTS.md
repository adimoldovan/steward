Always work in the main branch when on the primary worktree, or in the current branch when on a linked worktree. I'll let you know if I want you to create a branch.

@README.md

StewardX is an Electron + TypeScript app, and this repo holds nothing else. Build and run it with
`./run.sh`, or `./watch.sh` for UI work — that one rebuilds and reloads on every edit, and a reload
throws the terminals' scrollback away, so use `run.sh` for anything else. `npm run install:app`
builds a signed bundle and installs it to `/Applications`.

The Swift app this replaced is tagged `steward-native-final`, on branch `steward-native`. Comments
in the source cite `Steward/…swift` paths; they resolve there.

## The shipped dependency budget: eight, and it stays eight

| Package | Why nothing else will do |
|---|---|
| `monaco-editor` | The editor. One of the two reasons the rewrite happened |
| `@xterm/xterm` | The terminal. The other reason |
| `@xterm/addon-fit` | 2 KB. Measures the cell box for `cols`/`rows`. Hand-rolling it is twenty lines that are wrong on fractional pixels |
| `@xterm/addon-webgl` | The renderer VS Code uses. xterm's DOM renderer rebuilds row elements on every redraw, and a Claude Code status line redraws many times a second, so each redraw cost a style, layout and paint pass. e2e runs set `STEWARDX_TERMINAL_RENDERER=dom`, because `paneText` reads the DOM rows |
| `node-pty` | The pty. There is no other option on npm |
| `@vscode/codicons` | A font and a stylesheet, no code. It **is** the VS Code icon set |
| `markdown-it` | The parser VS Code uses. A hand-rolled CommonMark and GFM parser is a security surface for untrusted READMEs |
| `markdown-it-footnote` | Footnotes need block and inline rules plus a tail pass. Task lists and heading ids were small enough to write in-tree; this was not |

**A shipped dependency must earn its place against the standard library, the platform, and thirty
lines of our own code — in that order.** What that rule has already refused, and what stands in
each one's place: a UI framework (hand-written DOM and a `View` interface, `src/renderer/dom.ts`);
a widget or CSS library (VS Code's CSS tokens and codicons); a file watcher (`fs.watch` with
`recursive: true` — on macOS that **is** FSEvents — plus our own debounce); a settings store
(`writeFile` to a temp file, then `rename`); a database (`workspaces.json`: we store a list of
folders); `pdf.js` (Chromium has a viewer); `@octokit/rest` and `@linear/sdk` (shell out to `gh`
and `fizzy` through one runner).

**Build and test tooling is not rationed.** `electron`, `typescript`, `esbuild`, `vitest`,
`happy-dom`, `@playwright/test`, `@electron/rebuild`, `electron-builder`. A test tool that saves an
hour of writing a test has paid for itself.

## Tests

`npm test` (Vitest, `test/unit/`) is safe to run any time. `npm run test:live` (Vitest,
`test/integration/`) is not: it watches real directories through real FSEvents, and macOS Seatbelt
denies that lookup, so under an agent sandbox every `fs.watch` in it fails `EMFILE` and six of its
seven specs redden. It is the only place the batch shape `fileSystem.ts` filters against is checked
against the one the kernel actually sends — mocking it would only assert our own belief about
FSEvents — so it runs from `npm run ci`, and so from the pre-push hook. `npm run test:e2e` (Playwright,
`test/e2e/`) launches the real app window, so run it only when asked — with one standing exception.
**Run the full e2e suite after every task, and again before anything is called done**, then fix what
it catches.

Seatbelt costs the e2e suite too, and worse: Chromium cannot initialize its own sandbox inside an
agent's, so every helper dies `Operation not permitted`, the GPU process is restarted six times and
the browser aborts with `GPU process isn't usable. Goodbye.` The renderer never paints, and all 59
specs fail identically waiting for a navigation that cannot finish — a wall, not a bug in anything
they cover. `STEWARDX_E2E_NO_SANDBOX=1` drops `--no-sandbox` in and the suite runs. **CI must never
set it**: a run without the sandbox is not the configuration the app ships in, and the flag now also
skips an assertion. `launchApp.ts` throws when it and `CI` are both set, so that rule is enforced
rather than merely written down.

It skips exactly one thing, named here — everything else is a real red. Two specs used to redden for
the agent's environment rather than the app, and both are now handled at the assertion rather than
the spec, so the rest of each still runs. `browser.spec.ts` read `6,0,255` where it wanted pure
blue, the software GPU path's colour shift; it asks `isPageBlue` which layer is drawn at a point
instead of comparing the colour exactly, which also makes its negative pixel check real — under
software GPU `not.toBe('0,0,255')` had passed for free. `terminals.spec.ts` saw the repo root
instead of the workspace, because a `-l -i` shell here has a profile that `cd`s on startup whatever
directory it was spawned in. Nothing can be written around that, so its two `pwd` lines are what
`UNSANDBOXED` (`launchApp.ts`) skips. What goes unchecked under the flag is the first half of that
spec's title — the shell pane's cwd. Its sidebar half still runs, and the claude pane's cwd is
asserted nowhere in any run: the spec only checks that `/bin/cat` appears. Neither failure
reproduced on a developer's own Mac, where both assertions run at full strength.

The suite runs **one worker per spec file**, six at a time on any machine with the cores to spare,
and fewer on one that has not. That is safe because a `launchApp` shares
nothing: it builds its own fixture root, its own config directory and its own Chromium profile, and
`browser.spec.ts` binds port 0. The one thing two files genuinely share is the **system pasteboard**,
so the four tests that touch it — one each in `copy.spec.ts` and `mouse.spec.ts`, two in
`markdownPreview.spec.ts` — wrap their bodies in `withClipboard` (`launchApp.ts`), whose lock is an
atomic `mkdir`. A test that skips it does not only redden its neighbour: through an interleaved save
and restore it can leave its own junk on the developer's real clipboard. A killed worker must not
wedge every later run, so a lock goes stale and is broken open — which is why a holder touches its
mtime while it works, why the break-open takes the directory away by `rename` first, and why the
release checks that the lock is still the one this worker made. Each of the three is a way two
workers would otherwise come to hold it at once. A new spec that reaches
for anything else global — a fixed port, a path under `$HOME`, the pasteboard — has to take a lock
too or it will fail only when the scheduler happens to overlap it with its neighbour.

`markdownPreview.spec.ts` is the one file that opts out, with `test.describe.configure({ mode: 'parallel' })`
at its top: it is far the longest spec, and run in order it was the whole suite's critical path. It can
afford to because everything above a test in it is a `const` or a pure function and each test builds its
own app on its own fixture root. A file whose tests hand state to each other must not copy that line.
Nor may a file whose tests write one shared path between them: `saveNavigationLog` writes into the
project's output directory, and it is safe there only because each call site passes its own name.

A regular macOS app's AppKit startup makes a **synchronous XPC call to the ViewBridge auxiliary
service**, and launching the same bundle dozens of times in a row wedges it: every launch after the
first blocked ~9.3s in `mach_msg`, which was almost the whole of the suite's old 11-minute runtime.
`main.ts` therefore calls `app.setActivationPolicy('accessory')` when `STEWARDX_HIDE_WINDOW` is set —
an accessory app never registers as a foreground app, so it never makes the call, and a launch costs
~130ms. If the suite's per-test times ever climb back to ~10s, `sample` a stalled launch and look for
`_ensureAuxServiceAwareOfHostApp` before suspecting anything of our own.

One wait the suite would otherwise sit through is shortened by the harness rather than by the
assertion: `STEWARDX_IDLE_SWEEP_MS` (`sweepIntervalMs`) cuts the idle sweep's shipped 30 s cadence to
a second, because `idle.spec.ts` has to watch a real sweep land and that single wait was most of what
was left of the suite's runtime once the launches were fixed. What the spec proves is `isIdle`'s
policy and the stop that follows, neither of which the cadence enters, and the shipped 30 s stays
pinned by `idleSweep.test.ts` rather than by that wait. Lowering it cannot sweep the workspace the
spec is about to watch either: `isIdle` exempts whichever workspace is in the foreground. The
override is ignored unless it names a positive whole number of milliseconds that fits a signed
32-bit count. What that guard is for is the set of values `setInterval` takes as 1 ms — `NaN`,
anything below 1, and anything past that count — which would sweep on every tick of the loop.

A spec nobody has watched run is not evidence. Phase 4 of the rewrite closed on an acceptance
criterion that was false for two phases, because its test had never run and the production method
its commit message described was never committed (`c4dfc25`). The per-task run then caught Phase 5's
own acceptance test proving something narrower than its name (`f92d31e`), before it went into the
record as proven. A passing test is not evidence either until a mutation reddens it.

`until` in `test/unit/helpers/wait.ts` **throws** when its condition never comes true, and every
test that waits for a thing and then asserts the thing did not happen needs a positive control
after it. Both rules come from one bug: `until` used to give up quietly, so the live-watch churn
test's `warm()` returned having seen nothing and `expect(signals).toEqual([])` then read green off
a watcher that had never started.

`npm run ci` runs the whole suite — install, typecheck, build, unit tests, live-watch, e2e. `githooks/pre-push`
runs it before every push. Git does not version the hook *path*, so each clone needs
`git config core.hooksPath githooks` once. Skip a run with `git push --no-verify` or `SKIP_CI=1`.

## Rules that do not bend

- **No literal colour outside `src/renderer/theme.css`**, and no radius, shadow or body type size
  either. Every one is a token there, and a stylesheet that needs a new shade adds a token rather
  than a hex code. The three consumers that cannot use `var()` — xterm, Monaco and the markdown
  preview's frame — read the same tokens back through `themeValue`. `cssBundle.test.ts` enforces the
  colour rule in both directions: a `var()` on a token nothing defines, and a literal colour in any
  stylesheet but that one. The rest is convention, and the one standing exception is a glyph size on
  an icon — a CI dot or a resize grip is sized to the box it sits in, not to the type scale.
- **All config lives in `~/.config/steward/`, or `STEWARDX_CONFIG_DIR`.** One directory, one
  `workspaces.json`. There is no second copy and no import step.
- The Claude hook env var is `STEWARDX_SPACE_ID`, never `STEWARD_SPACE_ID`.
- `contextIsolation: true`, `nodeIntegration: false`, a typed preload bridge. Not optional: this app
  renders markdown from repositories you clone. No `node:*` import may reach the renderer.
- No framework means no imposed structure. A component owns its element and disposes what it made.
  That rule and the `View` interface are what stand between the renderer and a mess.
- No destructive command text anywhere, in any payload, comment or example.
  `test/unit/noDestructivePayloads.test.ts` enforces it: a mutation once broke the quoting on a
  test's `rm -rf ~` payload and a real shell ran it.

## Three things that will bite again

- **`node-pty` needs rebuilding against Electron's ABI** on every Electron upgrade. It is wired into
  `postinstall`, and `electron-builder` runs it again at package time. It also compiles at install
  time and needs the Xcode command line tools.
- **Monaco claims many key combinations.** The app's own shortcuts — ⌘1..9, the command palette —
  must win where they conflict.
- **A `<webview>` dies the moment anything above it is re-parented**, and takes its page, its
  history and its guest process with it — the element survives and renders nothing, so the pane
  just goes blank. The file viewer holds two of them, so every splitter around it is built once and
  never taken apart: showing and hiding the tree or the remote-list row is `setEndCollapsed`, and the
  tree is rebuilt inside a host element of its own (`workspaceColumns.ts`). The file-tree toggle in
  `test/e2e/browser.spec.ts` holds it — a unit test cannot, since a dead guest looks like a live one
  from the DOM. The remote-list row killed guests the same way and is covered only by construction:
  it hides through the same `setEndCollapsed`.

## The icon is built by hand

`assets/icon.png` and `assets/icon.icns` are checked in, and `npm run build:icons` regenerates both
from `assets/icon.svg` and `assets/icon-small.svg`. It needs `rsvg-convert` (`brew install librsvg`),
which is why it is not in `build`, `package` or `ci`. It writes the `.icns` container itself rather
than calling `iconutil`, because `iconutil -c icns` and every `sips` write fail under the agent
sandbox. `sips` names the real `/var/folders` temp directory in its error; `iconutil` only reports
"Failed to generate ICNS", so the shared cause is a guess. `iconutil -c iconset` does run, and
round-tripping the result is the check worth making after touching that script — as is
`iconSources.test.ts`, which parses the container the same way.

Which slot takes which drawing, why the border is inset, and what `icons.lock` is for are in the
README. `test/unit/iconSources.test.ts` holds the source rules — the inset, the clip, the palette and
the 1.15 scale — and `icons.lock` ties the binaries to the SVGs, since no test can render a PNG
without an image library the dependency budget will not buy.
