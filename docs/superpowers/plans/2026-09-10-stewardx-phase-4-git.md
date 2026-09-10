# StewardX Phase 4: Git — changed files and diff

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development to
> implement this plan task-by-task.

**Spec:** `docs/superpowers/specs/2026-09-08-stewardx-rewrite-design.md`
**Parent plan:** `docs/superpowers/plans/2026-09-08-stewardx-rewrite.md` (Phase 4)
**Behaviour authority:** `.superpowers/sdd/2026-09-10-stewardx-phase-4-git/survey-status.md`,
`survey-diff.md`, `survey-branch.md` — three surveys of the frozen Swift app. When this plan and a
survey disagree about what Steward does, the survey is right about Steward and this plan is right
about what StewardX should do; say so in the ledger rather than picking silently.

**Goal:** see and stage your changes, and read a diff, without leaving StewardX. The left column
gains a changed-files pane below the file tree, the viewer gains a diff tab, and the third of
Steward's editor workarounds dies: **the diff view folds.** Steward's `DiffPane` had to disable
folding because its fold calculator traps when the buffer grows mid-walk, and a diff pane rebuilds
its whole text on every git write. Monaco has no such fault.

## Global Constraints

These bind every task. A reviewer reads them as the attention lens.

- **The shipped dependency budget is closed.** Five are spent (`@vscode/codicons`, `node-pty`,
  `@xterm/xterm`, `@xterm/addon-fit`, `monaco-editor`). **This phase adds none.** `child_process`
  runs git; Monaco's diff editor is already installed. A task that reaches for a git library, a diff
  library, or a patch parser is wrong: record it in the ledger and write the code.
- **Git runs in the main process only, always as an argv array.** Never a shell string, never a
  template literal, never `exec`. The renderer never spawns a process. Every path the renderer sends
  is hostile input and is resolved against the workspace root in main, exactly as Phase 3's file
  channels do.
- **`npm test` (Vitest) stays safe to run unattended.** A test may run real `git` **only** against a
  repository it created itself under `os.tmpdir()` and removes afterwards. No test runs git against
  this repository, the user's home, or any path it did not create. `npm run test:e2e` launches the
  real app window: only Task 9 may run it, and only when asked.
- **No UI framework.** Hand-written DOM through `h()` and `View` in `src/renderer/dom.ts`. Monaco is
  an editor, not a framework.
- TypeScript `strict: true`, `noUncheckedIndexedAccess: true`. No `any` that survives review.
- Renderer keeps `contextIsolation: true`, `nodeIntegration: false`, `sandbox: true`.
- **Never write to `~/.config/steward/`.** StewardX's own state goes under `~/.config/stewardx/`.
- **This phase writes to the repository, not to the config.** Stage, unstage, discard, fetch, pull
  and push change the user's working tree and remote. Every destructive action needs its
  confirmation, and every git write is serialised — see Task 5.
- Ported logic arrives with its translated tests in the same commit.
- Both apps stay buildable and launchable at every commit. The Swift tree is not touched.
- Code comments explain non-obvious rationale only. No comment narrates the change or the diff.

## Architecture

### The left column becomes a vertical split

Steward's left column is the file tree above the changed-files pane, split vertically with a
per-workspace divider, and **the changes pane is absent entirely for a non-git workspace**
(`WorkspaceView.swift:673-692`): tree 120 px minimum at weight 2, changes 100 px minimum at weight 1.

`WorkspaceColumnsView` already nests `SplitterView`, and `SplitterView` already supports
`axis: 'rows'` (Phase 2's claude-over-shell). So the left column becomes
`split(tree, changes, axis: 'rows')` when the workspace is a git repository, and the bare tree when
it is not. Whether it is a repository is already known: Phase 1 ported `GitRepositoryDetector` as
`workspaces:gitRepos` (`configStore.readGitRepoIDs`). Nothing new is needed for that question.

The new divider's ratio persists per workspace beside the two that already do. `ColumnRatios` gains
an **optional** third field, `changes`; a stored record written by Phase 3 has only `tree` and
`viewer` and must still load, with `changes` falling back to its default.

### Two texts, not a patch — the one place this phase is deliberately unfaithful

`survey-diff.md` §2 is the load-bearing finding of the whole phase. **Steward renders git's unified
diff text verbatim** in one read-only buffer, and everything around it exists to make that readable:
`DiffLineNumbers` recomputes both files' line numbers by scanning the patch, `DiffGutterView` draws
them in a floating view because the editor's own gutter would number the patch, `WordDiff` pairs a
removed line with an added line by position and highlights the changed words, and
`DiffHighlightProvider` (371 lines) merges syntax colour with the `+`/`-` line backgrounds.

Monaco's diff editor takes **two full texts** and does all of that itself, correctly, including
folding. The parent plan's acceptance criterion says so outright: "the diff view is Monaco's — with
folding". So StewardX does not port the patch renderer.

**Ruling P4-R1 — build the two texts from git's object store; do not parse the patch.** For each
side, ask git for the blob rather than reconstruct one:

| case | original (left) | modified (right) |
|---|---|---|
| unstaged, tracked | `git show :./<path>` (index) | the worktree file |
| unstaged, deleted in worktree | `git show :./<path>` | empty |
| staged, modified | `git show HEAD:./<path>` | `git show :./<path>` |
| staged, added | empty | `git show :./<path>` |
| staged, deleted | `git show HEAD:./<path>` | empty |
| staged, renamed | `git show HEAD:./<originalPath>` | `git show :./<path>` |
| untracked | empty | the worktree file |

Measured on this machine, not assumed: `git show 'HEAD:./<path>'` resolves relative to the process's
working directory, so every one of these runs in the **repository root**. A path missing on that side
exits 128, which is how "empty" is detected rather than guessed.

**Correction (Task 6's review).** This ruling first claimed the `./` prefix is what makes a path
beginning with `-` safe. That is false, and measured false: `git show HEAD:-dash.txt` and
`git show :-dash.txt` both exit 0 on git 2.55. The `HEAD:`/`:` prefix already means the argument is
never parsed as an option, so `rev:path` needs no dash guard and never did. The prefix stays for the
reason above and only that one — `HEAD:./path` resolves from the process cwd, `HEAD:path` from the
repository root, and running in the repository root is what makes the two agree.

What this costs: `WordDiff`, `DiffHighlightProvider`, `DiffLineNumbers`, `DiffGutterView` and
`NoLineFoldProvider` are **not ported at all** — about 900 lines of Swift replaced by two strings and
an editor option. What it buys beyond folding: real syntax highlighting on both sides, correct line
numbers in a real gutter, inline word highlighting, and side-by-side or inline at the reader's
choice. If it turns out wrong, the fallback is Steward's own design — render the patch text in a
read-only single Monaco model with line decorations — and it costs one task, not the phase.

Two consequences to hold on to:

- **Binary files.** Steward has no binary state at all; git prints `Binary files … differ` and the
  pane shows it as an ordinary context line. Two-text mode cannot do that, so this phase adds the
  state Steward lacks. Detect it with `git diff --numstat`, which prints `-\t-` for a binary path
  (measured), and show a one-line notice.
- **Size.** Steward caps a diff at nothing. Reuse `MAX_EDITABLE_BYTES` (100 MB, `shared/fileTree.ts`)
  per side and show the too-large notice the viewer already has, rather than handing Monaco a blob
  that will freeze the renderer.

### A diff is a tab, and a tab is a string

Steward's `FileTabs.Content` is an enum — `.file(URL)` or `.diff(DiffSource)` — and a file's staged
diff, its unstaged diff, and the file itself are three distinct tabs. StewardX's `Tab` is
`{ url: string; isPreview: boolean }`, and Phase 3 deferred widening it to exactly this phase
(ruling T3-R14).

**Ruling P4-R2 — encode the diff's identity in the tab URL; leave the `Tab` shape alone.** A diff tab
is `stewardx-diff://<staged|unstaged>/<absolute path>`, built and read by one pair of pure functions
in `src/shared/diffTab.ts`. Everything the tab list already does — dedup by URL, preview
replacement, close, activate — keeps working untouched, and `displayTitle` gains one branch. The
alternative, a `kind` field on `Tab`, changes every function in `fileTabs.ts` and the persisted
shape for a distinction only two call sites care about.

**Diff tabs are never persisted.** Steward is explicit: "Diff tabs are transient git views and aren't
persisted" (`FileTabs.swift:51,278`). So `snapshot()` filters them out, and the snapshot a restore
reads back can never contain one. A phase that forgets this will restore a diff of a file that was
committed an hour ago.

**A diff tab holds no buffer.** ⌘S on it is a no-op, it is never dirty, and it must not reach
`DocumentStore` — resolving it to a document would lazily create a buffer for a path no tab tracks.
The viewer's `route()` therefore answers `diff` **before** it consults `pathKind` or the store.

### Where the git code lives

- `src/main/git.ts` — the runner. `/usr/bin/git`, argv arrays, cwd, environment, exit codes.
- `src/main/gitStatus.ts` — status reading, repo-root discovery and its per-workspace cache.
- `src/main/gitDiff.ts` — the two texts, and the binary and size decisions.
- `src/main/gitWrite.ts` — stage, unstage, discard, fetch, pull, push, and the serial queue.
- `src/shared/gitStatus.ts` — the porcelain parser and the status model. Pure, unit-tested.
- `src/shared/diffTab.ts` — the diff tab URL. Pure, unit-tested.
- `src/renderer/changedFiles.ts`, `changedFiles.css` — the pane.
- `src/renderer/diffEditor.ts` — the Monaco diff view.
- `window.stewardx.git` — the bridge surface, typed in `src/preload/preload.ts`.

Every new stylesheet needs its entry in the CSS bundle test (`test/renderer/cssBundle.test.ts`), as
Phase 3's did.

### What refreshes the pane

Nothing new. The Phase 3 watcher already carries `.git/index` and `.git/HEAD` through to the
renderer: `isHighChurnGitInternal` drops only `.git/objects` and `.git/subtree-cache`, and
`affectsTree` merely keeps `.git` writes from re-listing the tree. So `files:changed` fires on every
stage, commit or checkout — including one made in a terminal pane — which is exactly the signal
Steward's `watcher.changeCount` gives `ChangedFilesView`.

Two rules come with it, both from `survey-status.md` §6:

- **`--no-optional-locks` is not optional.** A plain `git status` opportunistically rewrites
  `.git/index`, the watcher sees the write, and the read triggers itself forever.
- **150 ms debounce on every read except the first.** The first paint is deliberately not debounced.

### Deliberately not in this phase

Named here so nobody quietly adds them, and so nobody thinks they were forgotten.

- **Rename Branch** (`Steward/Views/RenameBranchSheet.swift`). The parent plan lists it under Phase
  4, but `survey-branch.md` §2b shows it is not part of any branch menu: it lives on the **sidebar
  worktree row's** context menu, appears only when `WorktreeBranchDetector` has already resolved a
  branch for that worktree, and is gated on a writable config. The detector, the watcher and the
  worktree row are all Phase 6's; the writable config is Phase 5's. **Ruling P4-R3: move Rename
  Branch to Phase 6**, and record it in the parent plan rather than let it fall off. Building a
  worktree context menu and a per-worktree branch detector here, to host one sheet, is Phase 6's work
  done early and done twice.
- **Auto-pull** (`AutoPullCoordinator`, `GitPullService`). Already Phase 6's in the parent plan, and
  it stays there. Phase 4 ports the **manual** pull that `GitSyncService.pull` performs — the
  `@{u}` preflight and `pull --ff-only` — because the menu item needs it. The timer, the interval and
  the remote-workspace guard go with the coordinator.
- **Commit, stash, branch switching, history, blame.** Steward has none of them, and neither does
  this phase.
- **Stage All / Unstage All.** Confirmed absent from Steward (`survey-status.md` §5). Do not invent
  it.

## Facts the port must copy verbatim

Both from the surveys, repeated here because a task brief must not have to go looking.

**Git is `/usr/bin/git`,** never a PATH lookup and never a login shell (`GitProcess.swift:48`).
Environment is inherited; only fetch, pull and push layer anything on top. **No timeout** is set on
any git process in Steward; `survey-branch.md` §1 flags that a slow network call can therefore hang
forever and block the writes queued behind it. That is a defect, not a behaviour to copy — see
Task 8.

**Remote (OrbStack) workspaces are not special here.** Verified in both surveys by grep: no git call
in this subsystem is prefixed with `RemoteShell`. Every one runs Mac-side against the bridge path.
Do not add a prefix.

**The working directories differ, and it matters.** `git status` runs in the **workspace** root;
every write and every diff runs in the **repository** root, because status reports paths relative to
the repository root. A workspace that is a subdirectory of a larger repository breaks otherwise.

## Tasks

### Task 1 — `src/main/git.ts`: the git runner

Build the one function every later task calls. Nothing else in this phase spawns a process.

`runGit(args: readonly string[], cwd: string, options?)` returns `{ status, stdout: Buffer, stderr }`.

- `/usr/bin/git` as an absolute path, `spawn` with an argv array, `shell: false`. Never `exec`.
- `stdout` is a `Buffer`, not a string. The porcelain parser needs bytes to flag a path that is not
  valid UTF-8, and a blob may be binary.
- Environment is `process.env` plus an optional overlay, never a replacement.
- `options.timeoutMs` kills the process with `SIGTERM` and reports the timeout distinctly. Steward
  has no timeout; this phase adds one because a hung `git push` blocks the write queue behind it.
  Reads get a generous one; the network commands get theirs in Task 8.
- Error mapping, from `GitActionError.swift:19-26`: a process that cannot launch reads
  `"<context>: could not launch git."`; a non-zero exit reads `"<context>:\n<git's own output>"`,
  falling back to `"git exited with status N."` when git said nothing. Git's message is what makes a
  failure diagnosable — never replace it with your own.
- `repositoryRoot(cwd)` runs `rev-parse --show-toplevel` and returns `null` on a non-zero exit,
  which is how "not a repository" is detected.

**Tests:** a helper that builds a throwaway repository under `os.tmpdir()` and removes it. Prove: a
path beginning with `-` is not read as an option; a non-zero exit carries git's stderr; a missing
repository returns `null`; the timeout fires and reports as a timeout.

### Task 2 — `src/shared/gitStatus.ts`: the porcelain parser

Pure, byte-oriented, no I/O. Port `GitStatusParser.swift` (219 lines) and `GitFileStatus.swift`.

Input is the raw stdout of
`git --no-optional-locks status --porcelain=v1 -z --branch --untracked-files=all`.

The brief carries `survey-status.md` §3 in full. Everything below is load-bearing:

- Split on NUL **bytes**, dropping empty records. Decode each path strictly as UTF-8; on failure fall
  back to a lossy decode and mark `pathIsValid: false`.
- The `## …` record is the branch header. A file record needs at least 4 bytes; a shorter one is
  dropped silently.
- `X` is the staged half, `Y` the unstaged half. The path starts at byte 3.
- `R` or `C` in either half: the record's path is the **destination**, and the **next** record is the
  source. Consume it whether or not it decodes.
- Unmerged is `X == 'U' || Y == 'U' || (X == 'D' && Y == 'D') || (X == 'A' && Y == 'A')`. It yields
  **one** entry, `conflicted`, in the **unstaged** group only.
- Otherwise: `X` not space and not `?` appends to staged; `Y` not space appends to unstaged. A file
  can appear in both — that is `MM`, and it is two rows.
- Code to kind: `M` modified, `A` added, `D` deleted, `R` renamed, `C` copied, `T` typeChanged,
  `?` untracked, anything else falls back to modified.
- Branch header: `HEAD (no branch)` is detached; strip a `No commits yet on ` prefix; split on the
  first `...` to drop the upstream. Ahead is the digits after the literal `[ahead `; behind is
  `behind ` **searched inside the bracketed group**, so `[ahead 2, behind 3]` reads both.
- **No client-side sort.** Git's own order is preserved.

**Tests:** port `GitStatusReaderTests` where they are parser tests, and add the byte-level cases the
Swift tests cannot reach — an invalid UTF-8 path, a rename whose source is invalid, a truncated
record.

### Task 3 — status reading and the bridge

`src/main/gitStatus.ts` plus the IPC channel.

- Resolve the workspace root as Phase 3 does (`workspaceRoot()` in `ipc.ts`) — the renderer names a
  workspace id, never a path.
- Discover the repository root with `rev-parse --show-toplevel`, run **in the workspace root**, and
  cache it per workspace. Pass the cache on later reads to skip the spawn.
- Run the status command **in the workspace root**, with `--no-optional-locks`.
- If status fails under a **cached** root, re-discover the root before believing it: a repository
  that was deleted must report "not a repository" rather than pin forever
  (`GitStatusReader.swift:123-134`).
- The result distinguishes four states, and `statusUnreadable` is checked **before** `isEmpty` so a
  failed read never shows as a clean tree: not a repository / unreadable / empty / populated.
- `window.stewardx.git.status(workspaceID)`.

**Tests:** real temp repositories. A clean repo, a dirty one, a subdirectory workspace inside a
larger repo, a repo deleted between two reads, a `git init` after a non-repo read.

### Task 4 — the changed-files pane

The renderer view and the left column's vertical split.

- `WorkspaceColumnsView` mounts `split(tree, changes, axis: 'rows')` when the workspace's id is in
  the `workspaces:gitRepos` set, and the bare tree otherwise. Minimums 120 and 100.
- `ColumnRatios` gains optional `changes`. A record without it still loads.
- The pane: an optional branch header (Task 8 fills it; leave the slot), then Staged and Unstaged
  sections, each shown only when non-empty, each independently collapsible with the count **in the
  header text**. Steward's reason is a SwiftUI bug and does not apply, but the layout is the one to
  match.
- A row is a fixed-width status letter, the file name, and a dimmed second line: `← <originalPath>`
  for a rename, otherwise the containing directory. Letters and colours from `survey-status.md` §7.
  A row whose path is not valid UTF-8 renders at half opacity and gets no actions.
- Single click opens the diff (Task 7 supplies the call; wire it to a callback here).
- Four states: loading (blank, not a spinner), not a repository, status unavailable, no changes.
- Refresh on `files:changed`, debounced 150 ms — **except the first read for a workspace**. A
  generation counter drops a slow read that lands after a newer one, the idiom
  `WorkspaceColumnsView` already uses.

**Tests:** component tests under happy-dom, as Phase 3's file tree has. Each state renders; the
debounce coalesces a burst; a stale read is dropped.

### Task 5 — staging, unstaging and discard

`src/main/gitWrite.ts` and the pane's context menu.

Argv verbatim from `survey-status.md` §1, and every one of them ends with `--` before the path:

- stage: `add -- <path>`
- unstage: `restore --staged -- <path>`
- discard, staged + added: `rm -f -- <path>`
- discard, staged + anything else: `restore --source=HEAD --staged --worktree -- <path>`, with
  `<originalPath>` appended for a rename or copy
- discard, unstaged + untracked: `clean -f -d -- <path>`
- discard, unstaged + conflicted: `restore --source=HEAD --staged --worktree -- <path>`
- discard, unstaged + anything else: `restore -- <path>`

All of them run in the **repository** root.

- **Serialise every write.** Two at once contend for `.git/index.lock` and the loser fails
  (`ChangedFilesView.swift:60-63`). One queue for the whole app, not one per workspace: two
  workspaces can be two worktrees of one repository.
- Stage and unstage run on click; they are reversible. **Discard confirms**, with Steward's four
  messages (`survey-status.md` §5) — including the one that says a staged discard also drops the
  unstaged half, because `restore --source=HEAD --staged --worktree` reverts the whole file.
- A failure shows git's own message in the viewer's alert layer (Phase 3's `viewerAlerts.ts`).
- After a write succeeds, refresh the pane explicitly. The watcher usually fires, but not when the
  repository root sits above the watched workspace root.

**Tests:** real temp repositories, one per action, asserting the resulting `git status`. Include the
`MM` discard and the staged-rename discard — both are pinned by Swift tests and both are easy to get
wrong.

### Task 6 — the two texts

`src/main/gitDiff.ts`. Input is a diff source resolved in main from the workspace id, the path, and
the staged flag; output is what the renderer draws.

- Build each side per the table in **Ruling P4-R1**, running in the repository root.
- Missing on a side (exit 128) is the empty string, not an error.
- Ask `git diff --numstat` for the pair first: `-\t-` means binary, and neither side is read.
- Either side over `MAX_EDITABLE_BYTES` yields the too-large result.
- Both sides identical yields `empty` — Steward's "No Changes on this side" state
  (`DiffPane.swift:119-124`).
- A git failure carries git's own message.
- Titles for the two sides so the editor can label them: `HEAD`/index/worktree, and the original path
  for a rename.

**Tests:** real temp repositories covering every row of the table plus binary, both-sides-equal, and
a rename. This is the task most likely to be wrong in a way a test can catch, so the brief asks for
the table to be walked case by case.

### Task 7 — the Monaco diff editor and the diff tab

- `src/shared/diffTab.ts`: build and parse the diff tab URL, and answer `isDiffTab`. Pure, tested.
- `fileTabs.ts`: `displayTitle` labels a diff tab (`a.txt (staged)`), and `snapshot()` drops diff
  tabs so none is ever persisted.
- `fileViewer.ts`: `route()` gains a `diff` branch **before** the `pathKind` and document lookups. A
  diff tab never reaches `DocumentStore`, is never dirty, and ⌘S on it does nothing.
- `src/renderer/diffEditor.ts`: `monaco.editor.createDiffEditor`, read-only on both sides, folding
  **on**, word wrap from the persisted app-wide setting, models keyed per workspace exactly as
  Phase 3's `bufferURI` is (`monaco.Uri.file(path).with({ query: workspaceID })`) — with the side
  and the staged flag in the query too, so a file's two diffs never share a model.
- Reload on `files:changed` **without** resetting to the loading state: Steward keeps the previous
  diff on screen while the new read runs, because git rewrites `.git/` constantly and a reset would
  blink the pane on every write (`DiffPane.swift:91-94`). A change of source **does** reset.
- Dispose the models. A diff tab closed must not leak two Monaco models.

**Tests:** component tests for routing, the tab URL, the title, and the snapshot filter. The editor
itself is covered by Task 9.

### Task 8 — the branch header and fetch, pull, push

- The header sits above the changed-files list and is drawn only when the branch is known: the branch
  name, or `detached HEAD`. Nothing at all when the status is unreadable, so a failure never
  masquerades as a branch (`ChangedFilesView.swift:83-86`).
- Badges: ahead count with an up arrow, behind count with a down arrow, each only when above zero,
  both replaced by a progress indicator while an action runs. The tooltip is Steward's
  `Current branch: main — 2 un-pushed commits, 3 to pull`.
- The counts come from the status read that already ran. **They do not trigger a fetch**, so the
  behind count is only as fresh as the last fetch — Steward says so twice in comments, and a reader
  who expects live counts will file a bug against correct behaviour.
- Right-click the header for Fetch, Pull, Push, in that order. The menu is **not attached at all**
  for a detached HEAD; all three items disable together while any one is in flight.
- Argv verbatim (`survey-branch.md` §1):
  - fetch: `-c http.lowSpeedLimit=1 -c http.lowSpeedTime=15 fetch`
  - pull preflight: `rev-parse --abbrev-ref --symbolic-full-name @{u}`; a non-zero exit skips the
    pull and shows the app's own text,
    `Nothing to pull: the current branch has no upstream configured.`
  - pull: `-c http.lowSpeedLimit=1 -c http.lowSpeedTime=15 pull --ff-only`
  - push: `-c http.lowSpeedLimit=1 -c http.lowSpeedTime=15 push` — no `-u`, so a branch with no
    upstream fails with git's own message.
- All three run with `GIT_TERMINAL_PROMPT=0` and
  `GIT_SSH_COMMAND="<inherited or 'ssh'> -o BatchMode=yes -o ConnectTimeout=10"`, layered onto the
  inherited environment. This turns a credential prompt into an immediate failure instead of a hang.
- **Give them a process timeout.** Steward has none, and `survey-branch.md` §1 flags it: git's
  `http.lowSpeed*` catches a stalled transfer but not a slow one, and a hung push blocks every write
  queued behind it. Two minutes, reported as a timeout, is the ruling.
- No test may reach the network. Test the argv, the environment overlay, the preflight skip and the
  error mapping; a temp repository with a second local repository as its `origin` covers push and
  pull without leaving the machine.

### Task 9 — end-to-end, and the acceptance criterion

The one thing only the real window can prove. **This task may run `npm run test:e2e`.**

Extend the e2e fixture to build a real git repository workspace with a staged change, an unstaged
change and an untracked file. Then:

1. The changed-files pane lists them under the right sections, with the right letters.
2. Clicking a row opens a diff tab, and the tab is **not** the file tab for that path.
3. The diff editor shows **two** sides with the expected text on each.
4. **Folding works** — the fold control appears in the gutter of a foldable region and collapses it.
   This is the phase's acceptance criterion and the third of Steward's editor workarounds proven
   gone. It cannot be tested any other way: a fold control is Monaco's own rendering, in a real
   window.
5. Staging a file from the context menu moves its row from Unstaged to Staged.

Then close the phase: run `npm test`, `npm run typecheck`, `npm run build`, `npm run verify:monaco`
and `npm run verify:pty`, confirm the Swift tree is unchanged, and confirm the dependency list still
has exactly five entries.

## Open questions this plan settles

- **Does the diff render a patch or two texts?** Two texts (P4-R1). The acceptance criterion demands
  folding, and folding a patch is meaningless.
- **How does a diff tab differ from a file tab?** By a URL scheme, not a new field (P4-R2).
- **Where does Rename Branch go?** Phase 6, with the worktree row and branch detector it needs
  (P4-R3). Update the parent plan when this phase is marked complete.
- **Is auto-pull in scope?** No. The parent plan already puts it in Phase 6; only the manual pull is
  here.
