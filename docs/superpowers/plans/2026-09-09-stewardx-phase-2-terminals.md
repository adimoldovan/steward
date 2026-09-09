# StewardX Phase 2: Terminals

**Spec:** `docs/superpowers/specs/2026-09-08-stewardx-rewrite-design.md`
**Master plan:** `docs/superpowers/plans/2026-09-08-stewardx-rewrite.md` (Phase 2)
**Behaviour authority:** `.superpowers/sdd/2026-09-09-stewardx-phase-2-terminals/swift-survey.md`

The survey is the authority on what Steward does. Where this plan and the survey
disagree, the survey wins and the plan is corrected. Phase 1 proved that three times.

**Goal:** StewardX becomes usable for a full working day. Select a workspace, talk to
Claude in the top pane, run `git status` in the bottom one, switch workspaces and come
back to both still live — and drive a Claude Code menu with the **mouse**, which Steward
cannot do.

**Replaces:** `Steward/Terminal/*` (six files), `Steward/Views/SplitView.swift` (the
terminals split only), `Steward/Focus/PaneFocus.swift`.

---

## Global Constraints

These bind every task. A reviewer checks against them.

- **Shipped dependency budget: five.** This phase spends three, taking the total to four:
  `node-pty` (exactly `1.1.0`), `@xterm/xterm` (exactly `6.0.0`), `@xterm/addon-fit`
  (exactly `0.11.0`). Already spent: `@vscode/codicons`. **One slot is left, reserved for
  `monaco-editor` in Phase 3.** No fourth shipped dependency in this phase, for any reason.
  `@electron/rebuild` (exactly `4.2.0`) is a **dev** dependency and is not rationed.
- **No UI framework.** Hand-written DOM through `h()` and `View` in `src/renderer/dom.ts`.
- **TypeScript `strict: true`.** No `any` that survives review.
- **`npm test` (Vitest) must stay safe to run unattended** — no window, no pty against a
  real shell, no writes outside a temp directory. `npm run test:e2e` launches a real window
  and is run **only when the controller explicitly authorises it**.
- **Never write to `~/.config/steward/`.** StewardX reads it. StewardX writes only
  `~/.config/stewardx/`.
- **`STEWARDX_SPACE_ID`, never `STEWARD_SPACE_ID`.** The hook's path is
  `$HOME/.config/stewardx/claude-sessions/`, never `steward`.
- **The Swift tree is untouched.** `git diff` against `Steward/`, `StewardTests/`,
  `StewardUITests/`, `Packages/`, `project.yml`, `Steward.xcodeproj`, `build-and-run.sh`
  must be empty at the end of the phase. Both apps stay buildable on every commit.
- **Renderer stays sandboxed:** `contextIsolation: true`, `nodeIntegration: false`,
  `sandbox: true`. The renderer never imports `node-pty`, `node:fs`, or `electron`.
- **The pty stays behind a seam.** The renderer talks to the session interface below and
  never to `node-pty`. This is what keeps an ACP-backed session cheap to add later.
- **Ported logic arrives with its translated tests in the same commit.**
- Pin every dependency exactly (`npm i -E`).
- Do not run `npm start`, `./run.sh`, `./build-and-run.sh`, or any `xcodebuild` command.

---

## Architecture

Three layers, as in Phase 1. The new layer boundary is the pty.

```
src/shared/     pure TypeScript, no electron, no document, no node:fs
                → command-line building, path encoding, the hook constant,
                  session keys, the running/attention reducer
src/main/       node + electron. Owns node-pty, the ring buffers, the fs for
                claude-sessions/. Publishes state over IPC.
src/preload/    the typed bridge. Grows one method group at a time.
src/renderer/   xterm.js, the splitter, the panes. Never touches node-pty.
```

**Why the pty lives in main and not a `utilityProcess`:** one window, and the extra
process costs complexity we do not need yet (design doc, "Process model"). The IPC surface
is the same either way, so moving it later is a main-process change only.

**Why BEL detection lives in main and not in xterm:** attention is flagged for workspaces
you are **not** looking at, and those are exactly the workspaces whose xterm view this
phase disposes. A renderer-side `terminal.onBell` would never fire for the case it exists
to serve. Main scans the claude pane's output bytes for `0x07`.

---

## Interfaces this phase produces

Later tasks code against these verbatim. If a task needs to change one, it reports it
rather than diverging.

### `src/shared/session.ts`

```ts
export type PaneKind = 'claude' | 'shell'

/** Stable identity of one pty. Workspace ids are UUIDs, so NUL cannot collide. */
export type SessionKey = string
export function sessionKey(workspaceID: string, pane: PaneKind): SessionKey
export function parseSessionKey(key: SessionKey): { workspaceID: string; pane: PaneKind } | null

export interface TerminalState {
  /** Workspace ids with at least one live child process. */
  running: string[]
  /** Workspace ids whose claude pane rang BEL while not in the foreground. */
  attention: string[]
}
```

### `src/preload/preload.ts` — the `terminals` group

```ts
terminals: {
  /** Ensures both panes of a workspace exist and are spawned. Idempotent. */
  open(workspaceID: string): Promise<void>
  /** Buffered output to replay into a freshly built xterm. */
  attach(key: SessionKey): Promise<{ buffered: string; alive: boolean }>
  write(key: SessionKey, data: string): void
  resize(key: SessionKey, cols: number, rows: number): void
  /** Kills and respawns one pane. Used by the "[process exited]" affordance. */
  restart(key: SessionKey): Promise<void>
  /** Tells main which workspace is on screen, so attention can be cleared. */
  setForeground(workspaceID: string | null): void
  onData(cb: (key: SessionKey, data: string) => void): () => void
  onExit(cb: (key: SessionKey, exitCode: number) => void): () => void
  onState(cb: (state: TerminalState) => void): () => void
}
```

`write` and `resize` are `ipcRenderer.send` (one way, no round trip) because they run on
every keystroke and every drag frame. Everything else is `invoke`.

Each `on*` returns its own unsubscribe function. A `View` that subscribes disposes it.

### `src/main/sessions.ts`

```ts
export interface PtyLike {
  readonly pid: number
  onData(cb: (data: string) => void): void
  onExit(cb: (event: { exitCode: number }) => void): void
  write(data: string): void
  resize(cols: number, rows: number): void
  kill(): void
}
export type SpawnPty = (file: string, args: string[], options: {
  cwd: string
  env: Record<string, string>
  cols: number
  rows: number
}) => PtyLike
```

**`SpawnPty` is injected.** The default is `node-pty`'s `spawn`. Tests inject a fake.
This is not decoration: `node-pty` is rebuilt against Electron's ABI, so a Vitest node
process may not be able to load it at all. Every main-process test uses the fake.

---

## Files

**Create:**
- `stewardx/src/shared/session.ts`
- `stewardx/src/shared/claudeCommand.ts`
- `stewardx/src/shared/claudeHook.ts`
- `stewardx/src/shared/remoteShell.ts`
- `stewardx/src/shared/shellQuoting.ts`
- `stewardx/src/main/pty.ts`
- `stewardx/src/main/sessions.ts`
- `stewardx/src/main/claudeSpaces.ts`
- `stewardx/src/main/menu.ts`
- `stewardx/src/renderer/terminalPane.ts`
- `stewardx/src/renderer/splitter.ts`
- `stewardx/src/renderer/workspacePanes.ts`
- `stewardx/src/renderer/terminal.css`
- `stewardx/scripts/verify-pty.mjs`
- `stewardx/test/shared/claudeCommand.test.ts`
- `stewardx/test/shared/claudeHook.test.ts`
- `stewardx/test/shared/remoteShell.test.ts`
- `stewardx/test/shared/session.test.ts`
- `stewardx/test/main/pty.test.ts`
- `stewardx/test/main/sessions.test.ts`
- `stewardx/test/main/claudeSpaces.test.ts`
- `stewardx/test/renderer/splitter.test.ts`
- `stewardx/e2e/mouse.spec.ts`
- `stewardx/e2e/terminals.spec.ts`

**Modify:**
- `stewardx/package.json`, `stewardx/esbuild.mjs`, `stewardx/src/main/main.ts`,
  `stewardx/src/main/ipc.ts`, `stewardx/src/preload/preload.ts`,
  `stewardx/src/renderer/main.ts`, `stewardx/src/renderer/sidebar.ts`,
  `stewardx/src/renderer/index.html`, `stewardx/e2e/launchApp.ts`,
  `stewardx/e2e/fixtures/workspaces.json`, `docs/superpowers/specs/…-design.md` (record
  the three shipped dependencies as spent), `AGENTS.md` if the dependency count line moves.

---

## Task 1: node-pty, the rebuild, and the pty seam

**Model:** standard. This is a build-system task with one native module and no judgement
calls, but a wrong `external` array fails silently at runtime.

Install, exactly:

```bash
cd stewardx
npm i -E node-pty@1.1.0
npm i -E -D @electron/rebuild@4.2.0
npm pkg set scripts.postinstall="electron-rebuild -f -w node-pty"
npx electron-rebuild -f -w node-pty
```

Do **not** skip the rebuild on the theory that `node-pty` is N-API and therefore
ABI-stable. The design doc argued that in an earlier draft and it was wrong: emdash ships
`node-pty` 1.1.0 **and** `@electron/rebuild` 4.0.1 in production. `node-pty` also compiles
from source and needs the Xcode command line tools. If the rebuild fails, report BLOCKED
with the full compiler output — do not work around it.

**esbuild:** add `'node-pty'` to the `external` array of **both** node-platform builds
(`src/main/main.ts` and `src/preload/preload.ts`). A bundled native module resolves to
nothing at runtime and the failure appears as a missing `.node` file, not as a build error.

**`src/main/pty.ts`** owns exactly two things:

1. `defaultSpawn: SpawnPty` — a thin wrapper over `node-pty`'s `spawn`, the only place in
   the codebase that imports `node-pty`.
2. `class OutputBuffer` — a bounded replay buffer. Append strings; keep at most the last
   **256 KB**; `read()` returns the retained tail. Trim on a character boundary, not a
   byte boundary — a split UTF-8 sequence renders as a replacement character forever after.

   Steward has no buffer at all: its scrollback lives in a retained `NSView` that is
   re-parented rather than rebuilt (survey §4, §8.1). StewardX disposes the view, so the
   buffer is what replaces it. 256 KB is roughly ten screens of dense output; the exact
   number is a ruling, not a ported fact.

**`scripts/verify-pty.mjs`** proves the rebuild worked without opening a window: an
Electron main script that calls `app.dock?.hide()`, spawns a pty running
`/bin/sh -c 'echo stewardx-pty-ok'`, asserts the output contains that string, and exits 0
(non-zero with the failure printed otherwise). Wire it as `npm run verify:pty`. Run it
once and paste the output into your report. It creates no `BrowserWindow`.

**Tests** (`test/main/pty.test.ts`, Vitest, node project): `OutputBuffer` only —
under the cap, exactly at the cap, over the cap (oldest dropped), a multi-byte character
straddling the trim point, and an empty read. `defaultSpawn` is **not** unit tested;
`verify:pty` covers it.

---

## Task 2: the shared ports — command lines, the hook, remote shells

**Model:** standard. Pure functions, but every exact string here is contractual and the
survey quotes each one.

All four modules are pure TypeScript in `src/shared/`: no `node:fs`, no `electron`, no
`document`. Filesystem questions are passed in as predicates so the modules stay testable
and importable from both Vitest projects.

### `src/shared/shellQuoting.ts`

`singleQuoted(value: string): string` — POSIX `'\''` idiom, ported from
`Steward/Services/ShellQuoting.swift:11-13`. Test the empty string, a plain word, a value
containing a single quote, and one containing a newline.

### `src/shared/claudeCommand.ts`

```ts
export interface Space {
  /** The workspace id, used as STEWARDX_SPACE_ID. */
  id: string
  /** Session id from the sidecar, or null when absent/empty/corrupt. */
  liveSessionID: string | null
  /** Path of the hook settings file, or null when installing it failed. */
  settingsPath: string | null
}

export interface Resolution {
  /** True when a transcript exists for liveSessionID under the encoded cwd. */
  hasTranscript: boolean
  /** True when any transcript exists for this cwd (the --continue test). */
  hasStoredSession: boolean
  /** Used when liveSessionID is null. Injected so tests are deterministic. */
  freshSessionID: string
}

export function resolveClaudeCommand(
  base: string, space: Space | null, resolution: Resolution,
): string

/** Claude Code's project-directory encoding. */
export function encodeProjectPath(path: string): string
```

`resolveClaudeCommand` is a direct port of
`Steward/Terminal/ClaudeSessionStore.swift:114-141` (survey §3). In order:

1. Split `base` on spaces. If the first token is not exactly `claude`, return `base`
   unchanged. (This is what makes a remote workspace's prefixed command pass through
   untouched, and what leaves a user's wrapper alone.)
2. If `base` already contains any of `--continue`, `-c`, `--resume`, `-r`, `--session-id`,
   return `base` unchanged.
3. `space === null` → `base + ' --continue'` when `hasStoredSession`, else `base`.
4. `space !== null` → `STEWARDX_SPACE_ID='<id>' <base><settings> <idFlag>` where
   `<settings>` is ` --settings '<path>'` when `settingsPath` is non-null and empty
   otherwise, and `<idFlag>` is:
   - `--resume '<liveSessionID>'` when `liveSessionID !== null && hasTranscript`
   - `--session-id '<liveSessionID>'` when `liveSessionID !== null && !hasTranscript`
   - `--session-id '<freshSessionID>'` when `liveSessionID === null`

   The `--session-id` branch is not interchangeable with `--resume`: Claude errors if
   `--session-id` names an existing session (survey §8.8).

Note the one deliberate divergence from Steward: the env-var name is `STEWARDX_SPACE_ID`.

`encodeProjectPath` replaces **every** character that is not an ASCII letter or digit with
`-`, one character at a time, with **no run collapsing**
(`Steward/Terminal/ClaudeSessionStore.swift:31-33`). `/Users/adi/.claude` becomes
`-Users-adi--claude` — two dashes, because `/` and `.` each map to one. An earlier
two-character map in Steward was a bug for paths with spaces or underscores.

**Tests** must include these exact expected strings (survey §2, from
`StewardTests/ClaudeSessionStoreTests.swift:142,158,173,189`), with `STEWARD_` replaced by
`STEWARDX_`:

| case | expected |
|---|---|
| no stored session, not a space | `claude` |
| stored session, not a space | `claude --continue` |
| space, pinned id with transcript | `STEWARDX_SPACE_ID='wt1' claude --settings '/cfg/hook.json' --resume '<uuid>'` |
| space, pinned id without transcript | `STEWARDX_SPACE_ID='wt1' claude --settings '/cfg/hook.json' --session-id '<uuid>'` |
| space, no pinned id | `STEWARDX_SPACE_ID='wt1' claude --settings '/cfg/hook.json' --session-id '<fresh>'` |
| space, hook install failed | `STEWARDX_SPACE_ID='wt1' claude --resume '<uuid>'` |
| first token not `claude` | returned verbatim |
| base already carries `--resume` | returned verbatim |

Plus `encodeProjectPath` on: the doc-comment example above, a path with a space, a path
with an underscore, and a path with consecutive separators.

### `src/shared/claudeHook.ts`

Exports `HOOK_SETTINGS: string` — the fixed JSON constant, and nothing else. It is
Steward's constant (`Steward/Terminal/ClaudeSpaceStore.swift:150`) with **two**
substitutions: `STEWARD_SPACE_ID` → `STEWARDX_SPACE_ID`, and
`.config/steward/claude-sessions` → `.config/stewardx/claude-sessions`. Nothing else
changes. The exact file content:

```json
{"hooks":{"SessionStart":[{"hooks":[{"type":"command","command":"[ -n \"$STEWARDX_SPACE_ID\" ] || exit 0; d=\"$HOME/.config/stewardx/claude-sessions/$STEWARDX_SPACE_ID\"; mkdir -p \"$d\"; sid=$(tr ',{}' '\\n\\n\\n' | grep session_id | grep -oE '[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}' | head -1); [ -n \"$sid\" ] && printf %s \"$sid\" > \"$d/live-session\"; exit 0"}]}]}}
```

The `tr ',{}' '\n\n\n'` split is load-bearing: without it, `grep -oE` matches the UUID
inside `transcript_path` and pins the wrong conversation (survey §8.7).

**Tests** port `StewardTests/ClaudeSpaceStoreTests.swift:115-181` — they run the real
pipeline, and so must ours. Parse `HOOK_SETTINGS` as JSON, pull the command string out,
and execute it with `/bin/sh -c` under `node:child_process`, with `HOME` pointed at a
temp directory. Four cases:

1. a SessionStart payload on stdin writes the `session_id` to
   `$HOME/.config/stewardx/claude-sessions/<space>/live-session`;
2. a payload whose `transcript_path` contains a *different* UUID still writes the
   `session_id` one;
3. with `STEWARDX_SPACE_ID` unset, nothing is written and the exit status is 0;
4. a payload with no `session_id` writes nothing and exits 0.

This test spawns `/bin/sh` and writes only under a `mkdtemp` directory, so it stays safe
under `npm test`. Assert `HOME` really is the temp directory before running it.

### `src/shared/remoteShell.ts`

Ported from `Steward/Services/RemoteShell.swift` (survey §7). Four functions:

```ts
export function vmWorkspaceRoot(bridgePath: string): string | null
export function bridgeRoot(bridgePath: string): string | null
export function script(body: string, remote: string): string
export function rooted(command: string, remote: string, vmRoot: string): string
```

- A path is a bridge path iff its `/`-split components satisfy `count >= 5`,
  `[0] === ''` (leading slash), `[1] === 'Users'`, `[3] === 'OrbStack'`. Components `[2]`
  (user) and `[4]` (machine) are unconstrained. The VM path is `'/' + components.slice(5).join('/')`.
- `script(body, remote)` → `` `${remote} sh -c ${singleQuoted(body)}` ``
- `rooted(command, remote, vmRoot)` → `script(`cd ${singleQuoted(vmRoot)} && exec ${command}`, remote)`

**Why this is in Phase 2 at all**, when the master plan does not list it: without it, a
workspace that carries a `remoteCommand` spawns a **local** shell in the OrbStack bridge
directory. That is not a missing feature, it is a wrong one — `claude` and `gh` would run
under the Mac's identity against the VM's repo, which is the exact account mixing the
remote-workspace feature exists to prevent (README, "Remote workspaces"). Four pure
functions is the cheapest correct answer.

**Tests** with the survey's exact cases:
`/Users/adi/OrbStack/dev-vm/srv/app` → `/srv/app`;
`/Users/x/OrbStack/dev-vm/home/x/proj` → `/home/x/proj`;
`/Users/adi/OrbStack/dev-vm` → `/`; `/Users/adi/code/thing` → `null`;
and `rooted('"${SHELL:-/bin/sh}" -l', 'orb -m dev-vm', '/home/x/proj')` →
`orb -m dev-vm sh -c 'cd '\''/home/x/proj'\'' && exec "${SHELL:-/bin/sh}" -l'`.

### `src/shared/session.ts`

`sessionKey`, `parseSessionKey`, and the `TerminalState` type from the interfaces block.
Use `'\\u0000'` (a literal NUL) as the separator; workspace ids are UUIDs, so it cannot collide. Test the round trip, a malformed key, and a key whose
pane segment is not a known `PaneKind`.

---

## Task 3: the session manager in main

**Model:** most capable. This is the phase's integration task — lifecycle, process
spawning, filesystem, and IPC in one place.

### `src/main/claudeSpaces.ts`

The filesystem half of Claude pinning (survey §3). Root is
`join(configDir(), 'claude-sessions')` — `configDir()` already exists in
`src/main/paths.ts` and already honours `STEWARDX_CONFIG_DIR`, which is what makes this
testable and what keeps the e2e suite out of the real directory.

```ts
export function hasSpace(id: string): boolean          // sidecar file exists — that is the whole predicate
export function liveSessionID(id: string): string | null // null when unreadable or not a valid UUID
export function ensureSpace(id: string, sessionID: string): void  // seeds only when !hasSpace
export function seedSpace(id: string, sessionID: string): void    // overwrites unconditionally
export function removeSpace(id: string): void          // removes <root>/<id>/ entirely
export function installHook(): string | null           // writes hook-settings.json only when different; path, or null on failure
export function hasTranscript(cwd: string, sessionID: string): boolean
export function hasStoredSession(cwd: string): boolean
```

Exact paths: sidecar `<root>/<id>/live-session` (plain UTF-8, no trailing newline);
settings `<root>/hook-settings.json`. Transcripts are Claude Code's own, at
`~/.claude/projects/<encodeProjectPath(cwd)>/`: `hasTranscript` tests
`<that dir>/<sessionID>.jsonl`; `hasStoredSession` tests whether the directory holds any
`.jsonl` at all. **Read only** — never write under `~/.claude/`.

`ensureSpace` must not clobber a live id: it seeds only when the sidecar is absent
(survey §8.21). An **empty** sidecar still makes a workspace a space, and yields
`liveSessionID === null`, which sends the launch down the fresh `--session-id` branch —
that is the intended recovery, not a bug.

`installHook` writes only when the on-disk copy differs from `HOOK_SETTINGS`.

**Tests** (`test/main/claudeSpaces.test.ts`) point `STEWARDX_CONFIG_DIR` and `HOME` at a
`mkdtemp` directory: present/absent/empty/corrupt sidecar; `ensureSpace` does not
overwrite; `seedSpace` does; `removeSpace` clears the directory; `installHook` writes once
and does not rewrite an identical file but does rewrite a differing one; `hasTranscript`
and `hasStoredSession` against a fabricated `~/.claude/projects/` tree.

### `src/main/sessions.ts`

The lifecycle. Keyed by **workspace id**, never by path — two workspaces may share a path
(plain worktrees) and must get independent sessions (survey §1).

```ts
export class SessionManager {
  constructor(spawn: SpawnPty = defaultSpawn, publish: (state: TerminalState) => void)
  open(workspace: Workspace): void        // idempotent; spawns both panes on first call
  attach(key: SessionKey): { buffered: string; alive: boolean }
  write(key: SessionKey, data: string): void
  resize(key: SessionKey, cols: number, rows: number): void
  restart(key: SessionKey): void
  evict(workspaceID: string): void        // kills both panes, drops the entry
  setForeground(workspaceID: string | null): void
  state(): TerminalState
  disposeAll(): void
}
```

**Spawn mechanics**, both panes (survey §2):

- Executable: `process.env.SHELL ?? '/bin/zsh'`. Args: exactly `['-l', '-i']`.
- `cwd`: the workspace's `expandTilde(workspace.path, homedir())` — already in
  `src/shared/workspace.ts`. For a remote workspace this stays the **Mac-side bridge
  path**; the far-side `cd` happens inside the typed command line.
- Pre-flight, before spawning: the cwd must exist and be a directory. On failure, do not
  spawn — record the error, leave the workspace out of `running`, and surface the message
  to the renderer as the pane's content. A workspace on an unmounted volume must not throw
  and must not hang the manager.
- `env`: `{ ...process.env, TERM: 'xterm-256color', COLORTERM: 'truecolor' }`, with
  `ELECTRON_RUN_AS_NODE` deleted if present. Steward passes no `PATH` on purpose and lets
  the login shell rebuild it; here `-l` does the same job, so inheriting `PATH` is
  harmless. Set no `STEWARDX_SPACE_ID` in the environment: like Steward, it is a shell
  assignment **typed into the pty** as part of the claude command line (survey §8.5).
- Initial size: **`cols: 120, rows: 30`**, never 0. Steward spawns its view at 800×480 for
  exactly this reason: a background-spawned session at a degenerate size runs `claude` at
  two columns *indefinitely*, because nothing resizes a pane nobody looks at
  (survey §4, §8.2). node-pty defaults to 80×24, which is survivable but not what a
  freshly restored workspace should inherit; state the chosen numbers in a test.

**Never write to the pty before its first output.** Steward gates the auto-run command on
the first `dataReceived` chunk because SwiftTerm has no "process launched" callback and
sending earlier races shell startup (survey §4, §8.3). node-pty has the same gap. Keep the
gate: hold the claude pane's command line until the first data arrives, then write
`command + '\n'`.

**Command lines:**

- **shell pane, local**: nothing is typed. A bare `$SHELL -l -i`.
- **shell pane, remote with a bridge path**:
  `rooted('"${SHELL:-/bin/sh}" -l', remote, vmRoot)`, typed into the local login shell
  after first output. Deliberately **not** `RemoteShell.command`'s bare fallback, which
  would let `${SHELL}` expand on the Mac (survey §8.24).
- **shell pane, remote without a bridge path**: the bare prefix only, e.g. `orb -m dev-vm`.
- **claude pane**: build `base` first —
  local: `workspace.claudeCommand ?? 'claude'`;
  remote with a bridge path: `rooted(base, remote, vmRoot)`;
  remote without one: `` `${remote} ${base}` ``.
  Then, **for a plain worktree only**, `ensureSpace(id, randomUUID())`, and finally
  `resolveClaudeCommand(base, space, resolution)` where `space` is
  `hasSpace(id) ? { id, liveSessionID: liveSessionID(id), settingsPath: installHook() } : null`.

  `Workspace.claudeCommand` and `Workspace.remoteCommand` are **not yet in the Phase 1
  `Workspace` interface**. Add both as `string | null` (absent reads as null), following
  Phase 1's precedent that a missing optional field decodes to a null/false default.
  Trim `remoteCommand` and collapse a whitespace-only value to null — Steward does, so a
  blank edit does not change behaviour (survey §7).

  The whole command-line resolution is re-evaluated **on every spawn**, never cached
  (survey §8.4). That is what lets a first-run session resume on the next restart.

**Running:** a workspace is in `running` iff at least one of its two panes has a live child
(survey §6). Set the flag directly at spawn and clear it on exit or on an explicit kill —
do not infer it from the exit callback alone, because an explicit kill may not deliver one.
A pane whose pre-flight failed never enters the set.

**Attention:** scan the **claude** pane's output for byte `0x07`. Flag the workspace unless
it is the foreground workspace or is already flagged. Clear on `setForeground` and on
`evict`, never on the pane stopping. The shell pane's BEL is **not** wired — otherwise any
`printf '\a'` lights the row (survey §8.17).

**Publish** a fresh `TerminalState` whenever either set changes, and **not** when a write
is a no-op — a redundant publish re-renders every sidebar row.

**IPC** in `src/main/ipc.ts`: `terminals:open`, `terminals:attach`, `terminals:restart`
as `handle`; `terminals:write`, `terminals:resize`, `terminals:setForeground` as `on`.
Push `terminals:data`, `terminals:exit`, `terminals:state` to the focused window's
`webContents`. Validate every renderer-supplied argument before use: a key that does not
parse, a non-string payload, or a non-finite dimension is dropped, not thrown.

On `app.will-quit`, call `disposeAll()`. Steward relies on the children dying with the
process and never stops them explicitly (survey §1, and its one UNVERIFIED item). Do it
explicitly here rather than inherit an unverified assumption; it is three lines.

**Tests** (`test/main/sessions.test.ts`) run entirely against an injected fake `SpawnPty`
that records writes, resizes and kills and lets the test push data and exits:

- `open` spawns exactly two panes; a second `open` of the same id spawns nothing more.
- The claude pane's command line is not written until the first data arrives, and then is
  written exactly once with a trailing `\n`.
- The shell pane of a **local** workspace is never written to.
- The shell and claude command lines of a **remote** workspace match the exact strings
  from Task 2's tests.
- A plain worktree gets a sidecar and a pinned command line; an ordinary workspace gets
  `claude` or `claude --continue`.
- `running` gains the id on spawn, loses it when both panes exit, and never contains a
  workspace whose cwd does not exist.
- BEL on the claude pane flags attention; BEL on the shell pane does not; BEL on the
  foreground workspace does not; `setForeground` clears it.
- `evict` kills both panes and clears both sets.
- `attach` returns the buffered output and the liveness flag.
- No `publish` call when a state write changes nothing.

---

## Task 4: the panes in the renderer

**Model:** most capable. xterm integration plus the view-disposal design.

### CSP

xterm.js creates `<style>` elements at runtime for its theme and cell dimensions. The
current policy is `style-src 'self'`, which blocks them, and the failure is a terminal
that renders with no dimensions rather than an error you can see. **Verify empirically
before changing anything** — build, open the renderer under the e2e harness, and look for
the CSP violation in the console. If and only if it is real, add `'unsafe-inline'` to
`style-src` **and nothing else**, with a comment naming xterm's dynamic style element as
the cause. Do not add `'unsafe-eval'`, and do not widen any other directive. Phase 1
removed `'unsafe-inline'` deliberately, so putting it back is a ruling that must be
recorded with its reason.

### `src/renderer/terminalPane.ts`

One `View` per pane. It owns an `xterm` `Terminal`, a `FitAddon`, and its IPC
subscriptions.

- `new Terminal({ allowProposedApi: false, scrollback: 5000, fontFamily: <the app's mono stack>, theme: <from the CSS custom properties in theme.css> })`.
- **Mouse reporting stays on.** This is one of the two reasons the rewrite exists. Do not
  set any option that disables it, and do not add a wheel or mouse handler of our own —
  xterm.js does not have SwiftTerm's hover-encoding bug, so the whole `allowMouseReporting
  = false` workaround and its shared `NSEvent` monitors (survey §4) are **not ported**.
- `onData` → `terminals.write(key, data)`. Incoming `terminals:data` for this key →
  `terminal.write(data)`.
- Resize: a `ResizeObserver` on the container calls `fitAddon.fit()`, then
  `terminals.resize(key, cols, rows)`. Debounce to one call per animation frame.
  Steward's resize gate exists to solve two AppKit-specific bugs — a detached view
  reporting a degenerate frame, and a re-parent burst garbling the alternate buffer
  (survey §8.12). Neither has a DOM analogue, so do not port the gate; do guard against
  a zero-size fit, which happens whenever the pane is hidden.
- **Exit:** on `terminals:exit`, write `\r\n[process exited — press ⏎ to restart]\r\n` into
  the terminal and arm a one-shot key handler that calls `terminals.restart(key)`.
- **Shift+Return:** attach a custom key handler that turns Shift+Return into `\x1b\r`
  (ESC then CR) and swallows the default. Steward does the same through a shared `NSEvent`
  monitor (survey §4). Without it there is no way to enter a newline in a Claude Code
  prompt, which makes the pane unusable for real work.
- `dispose()` disposes the `Terminal`, disconnects the `ResizeObserver`, and unsubscribes
  every IPC listener it added — the same function reference it registered.

### The dispose-and-replay rule

**Keep every pty. Dispose the xterm view of a workspace you are not looking at.** Twelve
warm workspaces is twenty-four ptys and twenty-four xterm instances; the ptys are cheap
and the views are not (design doc, risk 2). Do it now, not after the UI settles.

On selecting a workspace: `terminals.open(id)`, then for each pane build a fresh
`TerminalPaneView`, call `terminals.attach(key)`, and `terminal.write(buffered)` **before**
subscribing to live data — then subscribe, so nothing is lost and nothing is doubled. On
leaving a workspace: dispose both views, keep the ptys.

A replayed buffer may contain alternate-buffer sequences that leave the screen mid-repaint.
Issue one `resize` after the replay; a full-screen program repaints on SIGWINCH, which is
what makes Claude Code come back looking right.

### `src/renderer/splitter.ts`

A two-child vertical splitter: claude on top, shell below, one draggable divider. Hand
written, roughly forty lines — a CSS grid whose `grid-template-rows` is
`<ratio>fr 6px <1-ratio>fr`, a `pointerdown`/`pointermove`/`pointerup` drag on the divider
with pointer capture, and a minimum of 120 px per pane (Steward's `minThickness`,
survey §5).

The ratio persists as **one global number**, not one per workspace: it lives beside
`collapsedGroups` in `~/.config/stewardx/ui-state.json` through the existing `uiState`
bridge group, which grows one method pair. Steward stores split positions per workspace via
`NSSplitView.autosaveName` (survey §5); for two terminal panes a single remembered ratio is
what a user actually wants, and it is one number against a keyed store plus an eviction
path. Recorded as a ruling.

Do **not** port the third pane of Steward's terminals split — the 44 px custom-commands bar
belongs to a later phase.

**Tests** (`test/renderer/splitter.test.ts`, happy-dom): the ratio→`grid-template-rows`
mapping, clamping at both minimums, and that a drag past a minimum stops rather than
inverts. happy-dom does no layout, so drive the drag with synthetic pointer events and
injected container heights — do not assert on measured geometry. (Phase 1 learned this the
expensive way: a row that rendered vertically passed three reviews because every assertion
read `textContent`.)

### `src/renderer/workspacePanes.ts` and `main.ts`

Replace the Phase 1 detail-pane stub. Selecting a workspace builds the splitter with two
panes; selecting another disposes them and builds the next. Selecting nothing shows an
empty state. Call `terminals.setForeground(id)` on every selection change, including to
`null` when the window loses focus (`window.addEventListener('blur')`) — attention is
defined against the foreground workspace and stays wrong without it.

---

## Task 5: the application menu and the live sidebar

**Model:** standard.

### `src/main/menu.ts`

Phase 1 wired ⌃⌘[ / ⌃⌘] as a renderer `window` keydown listener, and ruled (P5) that
Phase 2 would revisit it once xterm started capturing keys. Revisit it now: xterm's
textarea takes every keystroke, and Steward chose ⌘-chords precisely because a terminal
program never receives them (survey §5).

Build an application menu with `Menu.setApplicationMenu`. It must include the standard
macOS **Edit** roles (`copy`, `paste`, `selectAll`, `undo`, `redo`, `cut`) — replacing the
default menu removes ⌘C and ⌘V from the whole app otherwise, which for a terminal is not
a small loss. Add:

| accelerator | sends |
|---|---|
| `Ctrl+Cmd+[` | `menu:selectPrevious` |
| `Ctrl+Cmd+]` | `menu:selectNext` |
| `Cmd+2` | `menu:focusClaude` |
| `Cmd+3` | `menu:focusShell` |

⌘1 is Steward's Focus Editor and **stays unregistered** until Phase 3 has an editor.

Each item sends its channel to the focused window. The renderer subscribes through a new
`menu.on(channel, cb)` bridge group and removes the `window` keydown listener entirely —
both the listener and its `isEditableTarget` guard go, since the menu never fires while a
text field is first responder.

Focus for ⌘2/⌘3 means `terminal.focus()` on the corresponding pane view, and a visible
focus ring on the focused pane (Steward draws a 2 pt accent border, survey §5).

### The sidebar goes live

`SidebarView` currently passes `EMPTY_SET` for both id sets (`sidebar.ts:124,138`). Wire
it: subscribe to `terminals.onState`, hold the two sets, and rebuild on change.
`nameStyle()` and `buildSidebarItems()` already take them and already resolve attention
over running — Phase 1 built this seam, so no shared logic changes.

**Replace the rebuild-everything render with a keyed reconcile.** `rebuild()` currently
disposes and recreates every row on every change; with live state it now runs on every
BEL and every process exit, and it destroys the click target under the pointer. The Phase 1
final review scoped the fix at about twenty-five lines against the existing `rowEls` id
index: diff the new item list against the old, reuse rows whose inputs are unchanged,
create and remove only the difference, and reorder by insertion rather than by rebuilding.
Do it in this commit.

**Tests** extend `test/renderer/sidebar.test.ts`: a state push moves a row from idle to
running to attention; a state push that changes nothing creates no new row elements
(assert on element identity, not on count); rows stay in the exact expected order after a
reconcile — an **ordered** assertion, not `toContain` plus a length check.

---

## Task 6: end to end

**Model:** most capable. The mouse test is the phase's acceptance criterion and it is the
easiest one to write so that it passes without proving anything.

**Run `npm run test:e2e` only when the controller authorises it.** It opens a real window.

### Fixture

`e2e/fixtures/workspaces.json` currently has no real paths — Phase 1 needed none. Phase 2
spawns shells, so `launchApp.ts` must build a fixture at run time: `mkdtemp` a directory
per run, write a `workspaces.json` into the Steward-config override that points one
workspace at it, and remove both directories on close. Keep the existing static fixture
for the sidebar spec, or regenerate an equivalent one — but no spec may spawn a shell in
a directory it did not create.

Set `claudeCommand` on the fixture workspace to a harmless stand-in (`/bin/cat`, say) so
no test ever launches the real Claude Code.

### `e2e/mouse.spec.ts` — the non-negotiable one

Assert that a full-screen, mouse-tracking program running in a StewardX terminal
**responds to a click**. This is one of the two faults the rewrite exists to fix; it does
not merge on a hand-wave, and it does not merge on an assertion that only proves xterm
emitted something.

Shape:

1. Write a mouse-probe script into the fixture directory. It enables SGR mouse reporting
   (`\x1b[?1000h\x1b[?1006h`), reads stdin in raw mode, and for each mouse report prints a
   line the test can match, e.g. `PROBE-CLICK <button> <col> <row>`.
2. Launch, select the fixture workspace, focus the shell pane, type
   `node <probe path>` and Return.
3. Wait until the terminal shows the probe's ready banner — never a fixed sleep.
4. `page.mouse.click()` at a point inside the shell pane's viewport.
5. Assert the terminal's rendered text contains `PROBE-CLICK`, and assert the reported
   column and row are inside the pane. A bare "some output appeared" assertion does not
   count: it passes when xterm echoes anything at all.

A probe written in `node` needs no dependency — Electron ships one, and the login shell
finds the system `node` if there is one. If neither is reliable on this machine, write the
probe in `/bin/sh` using `stty raw` and `dd`, and say so in the report.

### `e2e/terminals.spec.ts`

The acceptance walk, minus talking to a real Claude:

1. Select the fixture workspace; both panes appear and show a shell prompt.
2. Run `pwd` in the shell pane; it prints the fixture directory.
3. Select a second workspace, then come back; the first workspace's output is **still
   there** and the pane still accepts input. This is the dispose-and-replay path, and it
   is the one most likely to be quietly broken.
4. The sidebar row for a workspace with a live pane renders in the running style.

---

## Acceptance for the phase

- `npm test` passes with no window opened and no writes outside temp directories.
- `npm run build` and `npm run typecheck` are clean.
- `npm run verify:pty` prints the success line.
- `npm run test:e2e` passes, including the mouse assertion, when the controller runs it.
- `git diff` against the Swift tree is empty.
- `package.json` lists exactly four shipped dependencies and seven dev dependencies.
- Manually, by the user and not by an agent: pick a workspace, talk to Claude in the top
  pane, run `git status` in the bottom one, switch away and back with ⌃⌘] and ⌃⌘[, and
  drive a Claude Code menu with the mouse.

---

## Deliberately not in this phase

Each is a ruling, with what it costs if wrong.

- **Idle eviction.** Default-disabled in Steward (`IdleEvictionConfig.disabled`,
  survey §1), so porting it now buys a feature nobody has switched on. Cost: a long-lived
  StewardX holds more ptys than Steward would. Add when memory actually bites.
- **Active-workspace restore at launch.** Needs a persisted running set and a staggered
  spawn loop (survey §1). Phase 2 has no persistence layer of its own and the restore is a
  launch convenience, not a daily-driver need. Cost: you re-select your workspaces after a
  restart.
- **The custom-commands bar** (the pinned 44 px middle pane) and `runInWorkspaceRoot`.
  Belongs with workspace actions, later.
- **`seedInput` and the TUI-ready detector** (`onTUIReady`, bracketed paste). Its only
  consumer is prompt-seeded worktree creation, which does not exist until the phase that
  adds writes.
- **Copy-on-select.** Steward writes every non-empty selection to the pasteboard
  (survey §4). xterm has selection and ⌘C through the Edit menu, so this is a
  convenience. Roughly five lines when wanted.
- **Per-workspace split ratios.** One global ratio instead (Task 4). Cost: the two panes
  share one remembered proportion across workspaces.
- **A "claude is mid-turn" quit guard.** Steward has none — it guards only unsaved editor
  buffers (survey §8.32). Adding one would be new behaviour, not a port.
