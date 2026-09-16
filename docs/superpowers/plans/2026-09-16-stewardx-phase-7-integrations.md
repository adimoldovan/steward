# StewardX Phase 7 — Integrations: GitHub, Fizzy, Linear

**Spec:** `docs/superpowers/specs/2026-09-08-stewardx-rewrite-design.md`
**Parent plan:** `docs/superpowers/plans/2026-09-08-stewardx-rewrite.md`, §"Phase 7".
**Surveys:** `.superpowers/sdd/2026-09-16-stewardx-phase-7-integrations/survey-*.md` — 5,204 lines
over the 4,653 lines of Swift this phase replaces. Cited below as `cli §3`, `ci §4.4`, `seams §7`
and so on. **Every exact value lives in a survey, not here.** This plan argues; the surveys specify.

---

## What is already built

Phases 0 to 6 are complete and on `main`. StewardX today: the sidebar with workspaces, groups and
worktrees; terminals; the file tree, Monaco and tabs; git changed-files and diff; workspace
management with its own config; worktrees with the New Worktree sheet, archive, purge and auto-pull.

Phase 7 is the **largest phase of the rewrite** — 4,653 lines of Swift, against roughly two thirds
of that in Phase 6. Of those, **1,284 lines are the per-worktree PR and CI detectors**: six files,
two state machines, polling, caching, and two different staleness guards.

---

## Global Constraints

1. **Shipped dependencies stay at five.** `@vscode/codicons`, `@xterm/addon-fit`, `@xterm/xterm`,
   `monaco-editor`, `node-pty`. **This phase adds none.** `gh` and `fizzy` are subprocesses; Linear
   is one `fetch`, which is in Node; the browser is Electron's own `<webview>`. If a task appears to
   need a sixth, that is a defect in the task, not a case for the budget.
2. **No UI framework.** Hand-written DOM, VS Code design tokens, codicons. A component is a function
   returning a `View` (`{ el, dispose }`).
3. **Both apps stay buildable and launchable** on every commit. The Swift tree is not touched.
4. **`~/.config/steward/` is read-only.** StewardX writes only `~/.config/stewardx/`.
5. **The hook env var is `STEWARDX_SPACE_ID`**, never `STEWARD_SPACE_ID`.
6. **No `node:*` import reaches the renderer.**
7. **Run the full e2e suite after every task, and again before the phase closes.** The suite is
   preceded by the orphan sweep (`npm run test:e2e` already does this). A uniform assertion-free
   `firstWindow` timeout across many specs is never a result until a single-spec run at the same
   commit has been tried — see the Phase 6 ledger on the e2e death spiral.
8. **Every list parser drops a bad element and keeps the list.** This is deliberate, tested product
   behaviour in all three Swift parsers (`panes §8`), and the natural TypeScript shape gets it
   backwards: one bad row would empty the pane. Every list parser in this phase owes a test with a
   poisoned element. **But see ruling P7-R9 for the all-elements-fail case, which is different.**

---

## The constraint that decides the phase

**Every `gh` and `fizzy` call goes through one runner.**

This is the README's rule and the reason remote workspaces do not mix accounts. Its value is not
tidiness: `gh` discovers the repo from the git remote in the working directory, so an unprefixed
call from a remote workspace queries the *personal* repo's API with the *work* token. The rule
exists so that the remote decision is made **once**, in one place, rather than remembered by every
caller of every tool.

Two facts from the surveys make the rule cheap to hold and cheap to prove:

- **There is always exactly one spawned process** — the Mac-side login shell (`cli §2`). "Remote" is
  not a second spawn path; it only changes the `-c` string handed to that shell. So the rule is not
  "remember to prefix"; it is "there is one spawn site, and prefixing is a string transform above
  it".
- **Phase 6 already left the seam open.** `stewardx/src/main/gitWorktree.ts:357-371` carries a
  private `runLoginShell` whose own doc comment says it exists only because "the shared login-shell
  runner, with its concurrency limiter, is Phase 7's".

Therefore the rule is enforced **by construction, on day one**, not by hope across sixteen tasks —
see ruling P7-R1.

---

## Rulings

### P7-R1 — the runner lands first, and the one-spawn-site check lands with it

Task 1 builds the shared runner, deletes `gitWorktree.ts`'s private `runLoginShell`, routes the
bridge probe through the runner, and adds a **static check over the source**: no module outside the
runner may spawn `gh` or `fizzy`.

Doing this first is not a preference. Written later, the check would be written against a codebase
that already violates it, and the natural resolution of that is to weaken the check. Written first,
it passes by construction and fails the moment a later task adds a second spawn site — which is
precisely the failure the one-runner rule exists to prevent.

The check is a unit test, not a lint config, so it runs in `npm test` with everything else.

*Cost if wrong:* one test to relax and a `runLoginShell` to restore.

### P7-R2 — the runner offers `script` and `rooted`, and never auto-wraps

Swift's `LoginShellCLI` wrapped remote commands automatically, and `remoteBridgeProbe` had to opt
out by passing `remote: nil` and building the line itself — because the automatic `rooted` form
prepends `cd … && exec`, and `exec` before a shell `if` is a syntax error (`cli §2`).

StewardX has no such default to opt out of. `src/shared/remoteShell.ts:38-49` already exports both
forms, and Phase 6's probe already calls the plain `script(...)`. **The exception does not survive
the port — there is nothing left for it to except.** The runner takes a built command line; callers
choose `script` or `rooted`.

*Cost if wrong:* callers repeat a two-line choice that a default would have made for them.

### P7-R3 — the runner returns a process result; each tool decides what failure means

`fizzy` reports failure **inside its JSON envelope** (`success: false`) on stdout, usually with exit
code 0 (`fizzy §1`). `gh` uses exit status. So "non-zero exit means failure" is true for one tool
and false for the other.

The runner therefore returns `{ status, stdout, stderr, timedOut }` and **nothing more opinionated**.
Each reader interprets it. A runner that tried to return `ok`/`failed` would have to know about
envelopes, and the cards pane would render an error envelope as an empty board and call it success.

*Cost if wrong:* a little duplication across three readers, in exchange for no tool's error model
being imposed on another's.

### P7-R4 — `gh`/`fizzy` get a sibling of `runGit`, not a generalized `runGit`

`runGit` is not a generic subprocess runner: `/usr/bin/git` is a hardcoded constant and the
activity-log formatter hardcodes the `git ` prefix (`seams §7`, `activityLog.ts:178-181`).
Generalizing it would touch every Phase 4 and Phase 6 git path for no gain. The new runner is a
sibling of the same shape, and the activity-log formatter learns a second and third prefix.

### P7-R5 — the activity log records `gh` and `fizzy` command lines in full

I verified this rather than assume it: grepping `Steward/GitHub/`, `Steward/Fizzy/`,
`LoginShellCLI.swift` and `ProcessRunner.swift` for `GH_TOKEN`, `GITHUB_TOKEN`, `--token` and
`token` returns only generation counters in the detectors and `gh`'s own uppercase review verdicts.
**No credential ever reaches either CLI's argv or environment**; both authenticate from their own
stores. So full command lines are safe to record, and **Linear is the only secret in this phase.**

### P7-R6 — Linear's key is protected by two structural gates, not by care

The Swift key's safety is an **absence**: it only ever leaves through `URLSession`, is never an
argument to a spawned process, and so cannot reach the activity log, a log line or an error string.
There is no redaction filter — there is simply no code path that could leak it (`fizzy §9`).

The port makes that more fragile, because StewardX *does* log every spawned command and this phase
adds a runner feeding it. So the absence gets two gates:

1. a **structural check** that the Linear module never imports the CLI runner — same shape as
   P7-R1's, and it fails the moment someone wires them together "for consistency";
2. a **test** that drives a real request with a known key and asserts the key appears in no recorded
   activity entry, no log call, and no thrown error's message.

An absence with a test beside it is a property. An absence without one is a coincidence that has
held so far.

The key is stored with Electron `safeStorage`, as the spec's technology table requires.

### P7-R7 — M-8 is fixed in this phase, before anything network-shaped is attached

Phase 6 parked M-8, the global unserialized refresh fan-out, and parked it correctly: the fan-out is
deliberately repo-agnostic, so **any** `.git` change **anywhere** re-scans **every** worktree across
**every** repo (`seams §8`, `ipc.ts:224-235`, `worktreeBranchWatcher.ts`). For a phase that only
spawned local `git`, that was a cost in milliseconds.

Hang a `gh` poller off the same trigger and the same fan-out goes **over the network**, against a
rate-limited API, driven by exactly the event — git activity — that fires most when the user is
working hardest. That is no longer a perf nit; it is a correctness and quota problem.

**Scope the fan-out per repo and serialize it**, as its own task, *before* the detectors land.

*Cost if wrong:* a refresh that is scoped too tightly misses a cross-repo change, which the
foreground refresh then catches on the next window focus.

### P7-R8 — do not add a second `browser-window-focus` listener

`ipc.ts:264-269` shares one `foregroundRefresh` on purpose, after Phase 6 merged two duplicates
(`seams §8`). Phase 7's refresh joins that instance. A task that adds its own listener is
reintroducing a defect Phase 6 already removed.

### P7-R9 — per-element leniency ports; the all-elements-fail case is fixed

Dropping one malformed element and keeping the list is deliberate and tested (`panes §8`) and ports
as it stands. But if **every** element of a `gh pr list` array fails to decode, Swift returns
`.absent` and the row clears (`ci §7.2`, trap 14) — so a GitHub schema change would look exactly
like every PR having been closed.

That is the same leniency taken one step too far. Dropping a bad element among good ones is sound;
"every element is bad" is evidence of a broken contract, not of an empty list. **The port returns
`failed` for the all-fail case**, and this divergence is recorded in the code with its reason.

Note that `failed` and `absent` must already be distinguishable — see P7-R11.

### P7-R10 — the two generation guards stay two guards

Discovery uses **wholesale equality**; the poll uses **per-worktree `>`** against
`appliedGeneration[worktree.id]` (`ci §4.4`). They are not interchangeable: using the wholesale
guard for the poll makes a one-item running tick **discard a thirty-item sweep every five minutes**.

This is the single most likely thing for an implementer to collapse into one mechanism, and Phase 4
shipped `GenerationalRefresh` for the single-value case, which makes the collapse look like reuse.
It is not — this is the **keyed** case and it is a different thing. Both guards are named
explicitly in their task, with this cost written beside them.

### P7-R11 — "no PR" and "could not find out" stay different states

A failed `gh` call must not render as "this worktree has no pull request". The detectors carry
`absent` and `failed` as distinct states and the row renders them differently. This is what makes
P7-R9 meaningful.

### P7-R12 — three deliberate Swift behaviours port verbatim, and the plan says they are deliberate

Otherwise a reviewer reads them as bugs and an implementer "fixes" them:

- **The `statusCheckRollup` dedup key is knowingly broader than `gh pr checks`' own**, because the
  JSON carries no triggering event, so two concurrently-valid runs on one SHA collapse (`ci §5.3`).
- **Unrecognised values default in opposite directions**: an unknown *conclusion* passes, an unknown
  *status* runs (`ci §5.4`).
- **`gh` returns Go's zero time `"0001-01-01T00:00:00Z"` for unstarted check runs, not null**
  (`ci §5.5`). Untreated, a queued re-run sorts before every real attempt and **the dot shows green
  while a run is pending indefinitely**. Ports lose this because the field is present, non-null, and
  parses fine. Handle it; test it.

### P7-R13 — the detectors get new tests, written from the survey

**Not one Swift test drives a detector instance** (`ci §9.7`): the timer, `refresh`, `prune`, both
`recheck`s and the login cache are all untested. Only pure statics and value types are covered.

This inverts the porting economics that held for Phases 1 to 6, where porting the tests carried the
behaviour across. Here there is nothing to carry. The detector tasks are sized as **new test
authorship**, not as transcription, and they are the phase's largest tasks. A task brief that says
"port `WorktreeCIStatusDetector`" and expects its tests to arrive with it is wrong by the largest
margin in the phase.

### P7-R14 — the browser pane is a `<webview>`, not a `WebContentsView`

Proven, not argued. Two probes against this checkout's own Electron 44.3.0, hidden window, no GUI:

1. `<webview>` still attaches and loads and honours a `partition` — deprecated-but-typed is not the
   same as functional, so this was measured.
2. A `position:fixed; z-index:1000` div over a full-pane `<webview>`, read back through
   `capturePage()` pixel by pixel: `rgb(255,0,0)` where the div is, `rgb(0,0,255)` where it is not.

`WebContentsView` is Electron's supported path but is a **native overlay**: it would paint over the
file-tree context menu and the New Worktree sheet, and the fix — hide it whenever a modal opens — is
a rule that regresses silently. Probe 2 shows `<webview>` does not merely make that rule easier; it
removes the rule. Ordinary CSS stacking already puts DOM on top.

The sharpest objection to `<webview>` — that its `preload` runs with node integration — does not
apply: this pane needs no `preload`. It ships with `nodeintegration` off (the default), no
`preload`, `webSecurity` on, and its own `partition`.

*Cost if wrong:* Electron removes `<webview>` in a future major. The blast radius is one pane with
no tab model behind it (P7-R15); the positioning code we did not write is the code we would then
have to write; nothing else in the app touches it. A contained, visible, one-file migration —
against a silent layering bug shippable today.

### P7-R15 — there are no browser tabs to port

Browser and Pull Request are not entries in a tab array. They are a `FileTabs.specialTab` enum mode
backed by **two fully independent, permanently co-resident web views**, never reorderable, never
closable, never persisted (`browser §1`). The port needs two fixed views and a mode switch. A task
that builds a tab model here is building something the Swift never had.

### P7-R16 — the browser gets its own session, diverging from the Swift

Swift constructs `WKWebView()` with the default configuration: JavaScript on, and — because
`websiteDataStore` is never set — the Browser view, the PR view **and the unrelated Markdown preview
web view all share one persistent, app-wide cookie and localStorage store** (`browser §6`).

That is a defect, not a decision. Per the Phase 6 practice, a refactored security-relevant rule is
compared against the implementation it replaces — and here the comparison's verdict is that the
implementation is wrong. The browser gets its own named persistent partition.

**Phase 8's markdown preview must not be able to reach it.** That constraint is written down here,
in this phase, while the reason is in front of us; Phase 8 will not rediscover it.

### P7-R17 — `file:` URLs are rejected, deliberately

`file:///path` currently fails `normalizedURL`'s host check while `file://host/path` passes, and no
test covers either (`browser §2`). An accident is not a specification, so the port has no source of
truth to match. Rule it: **`file:` is rejected entirely** — the safer reading, and the one the
current behaviour almost implements.

### P7-R18 — the two list caps are made consistent at 100 with an indicator

Issues fetch at 200 with no indicator; PRs at 100 with a `100+` indicator (`panes §9`). Same
pattern, two treatments, and neither is documented as intentional. Port the PR treatment to both:
a cap with an honest "there are more" indicator beats a silently truncated list. Decided here so an
implementer does not "tidy" it and a reviewer does not discover it fresh fourteen tasks later.

### P7-R19 — the panes and the sheet stay two separate mechanisms

There is **no drag and drop anywhere in this subsystem** (`panes §1`). The pane's right-click "Open
in New Worktree" calls the worktree coordinator directly; the sheet's Issue/PR tabs fetch
independently. Two unconnected mechanisms, and the port ships both.

I record this because my own survey brief asserted the opposite — it asked where a row could be
*dragged* to. The surveyor checked and found none. **Any dispatch or review comment that speaks of
dragging an issue onto the sheet is repeating my error, not describing the app.**

### P7-R20 — `GitHubRemoteURL`'s 3-segment behaviour is ruled, not inherited

A `group/subgroup/repo` remote is silently truncated to its first two segments rather than rejected,
and no test pins it either way (`github §1`). This parser decides which repository every `gh` call
touches, so leaving it to an implementer's inference is not acceptable. **Rule: reject a path with
more than two segments.** A truncated owner/repo is a wrong repository, not a lenient one, and this
phase's whole point is that calls land on the right account.

### P7-R21 — one quoting rule, proven against the Swift

The two `@me` PR searches are double-quoted in the command string while the free-text search is
single-quoted with POSIX escaping (`github §2`). Copying that asymmetry verbatim copies a difference
in injection safety. The port reaches **one** quoting rule — `shellQuoting.ts`'s `singleQuoted`,
already in the tree — and proves it against the Swift's behaviour by differential comparison over a
generated input corpus, per the Phase 6 practice: compare a refactored security rule against the
implementation it replaces, not against the tests that ship with the replacement.

### P7-R22 — Phase 7 does not invent the worktree source types

`pullRequest` and `issue`, and their `WorktreeFlows` handlers, already half-ship
(`worktreeFlows.ts:67-72, 411-453`; `seams §5`). This phase adds a tab and a checkout ladder on top.
The unreachable message at `worktreeFlows.ts:449-452` is **deleted**, not kept — as the Phase 6
ledger already ruled.

### P7-R23 — `pullRequestAuthor` is two gaps, and one task fixes both

It is never rendered (`sidebarRows.ts` reads only `.primary` and `.secondary`) **and** never fed
real data (`worktreeRow()` calls `worktreeLabels()` with no PR fields, `sidebarRows.ts:175`)
(`seams §4`). A task that fixes one and stops leaves a caption that is still blank.

---

## Architecture

### One spawn site, three tools

```
                    ┌──────────────────────────────┐
  gh readers ──────▶│                              │
  fizzy readers ───▶│  src/main/cli.ts             │──▶ login shell ──▶ gh / fizzy
  bridge probe ────▶│  (the only spawn site)       │
                    └──────────────────────────────┘
                                 │
                                 └──▶ activity log (full command lines — P7-R5)

  Linear ──────────▶ fetch()   ── never touches the runner (P7-R6)
```

The Linear arrow bypassing the box is the phase's security architecture, and P7-R6's structural
check is what keeps it bypassing.

### Where the remote decision lives

Above the runner, as a string transform, and nowhere else. `src/shared/remoteShell.ts` already has
`script`, `rooted`, `vmWorkspaceRoot` and `bridgeRoot` from Phase 6. A caller picks the form
(P7-R2); the runner spawns what it is given.

### The detectors

Two state machines, each with its own staleness guard (P7-R10), both fed by the **scoped,
serialized** refresh from P7-R7 — which is why P7-R7 lands before them.

### The browser

Two permanently co-resident `<webview>` elements and a mode switch (P7-R15), each on its own
partition (P7-R16), living in the DOM like every other pane and needing no positioning code
(P7-R14).

---

## Facts the port must copy verbatim

Not restated here — they are in the surveys, which is where an implementer reads them:

- every `gh` and `fizzy` argv, with `--json` field lists copied character for character
  (`github §2`, `ci §2`, `fizzy §1`)
- every user-visible string, including curly quotes (`panes §6`, `github §7`, `fizzy §10`,
  `browser §4`)
- every interval, timeout and cap, as named constants with their values (`ci §3`)
- the UA and viewport presets (`browser §3`)
- the CI precedence rule and the full set of handled conclusion values (`ci §5`)
- Linear's GraphQL body, and `errors[]` taking precedence over `data.issue` even when both are
  present (`fizzy §5`, §12)

---

## Tasks

Seventeen tasks. Order is load-bearing in three places: Task 1 before everything (P7-R1), Task 8
before Tasks 9 and 10 (P7-R7), and Task 2 before every `gh` reader.

### Task 1 — the shared CLI runner, and the check that keeps it the only one
`src/main/cli.ts`. Login shell, concurrency limiter, timeout, activity-log integration (P7-R4,
P7-R5). Delete `gitWorktree.ts`'s private `runLoginShell` and route the bridge probe through it
(P7-R2). Add the one-spawn-site static check (P7-R1).

### Task 2 — `src/shared/githubRemoteURL.ts`
The repo-identity parser, with the full input/output table from `github §1` and the 3-segment
rejection from P7-R20.

### Task 3 — the quoting rule, proven
One quoting rule for every constructed command line, with the differential comparison against the
Swift required by P7-R21.

### Task 4 — `gh` readers: viewer, issues, pull requests
With per-element leniency (constraint 8) and the all-fail fix (P7-R9). Poisoned-element tests
required.

### Task 5 — Fizzy: envelope, card, board URL, cards reader
The envelope's `success: false` is the authority, not the exit code (P7-R3).

### Task 6 — Linear: id grammar, worktree name, request, parser
Plus the `errors[]` precedence of `fizzy §12`.

### Task 7 — Linear's key in `safeStorage`, with both gates
P7-R6's structural check and leak test.

### Task 8 — scope and serialize the refresh fan-out
P7-R7. Lands before any network poller. Joins the shared `foregroundRefresh` (P7-R8).

### Task 9 — `WorktreePullRequestDetector`
New tests written from `ci §4` and §9.7 (P7-R13). `absent` and `failed` stay distinct (P7-R11).

### Task 10 — `WorktreeCIStatusReader` and `WorktreeCIStatusDetector`
The phase's largest task. Both generation guards (P7-R10), the zero-time handling, the dedup key and
the opposite-facing defaults (P7-R12). New tests throughout (P7-R13).

### Task 11 — the sidebar: PR badge, CI glyph, and both halves of `pullRequestAuthor`
P7-R23.

### Task 12 — `RemoteListPane` shell and the Issues pane
Both sources behind one pane (`panes §2`), with the cap and indicator from P7-R18.

### Task 13 — the PRs pane and the cards pane
Including the `merge()` dedup, settled once against the asymmetry Phase 6 parked.

### Task 14 — the New Worktree sheet's Issue, Linear and Pull Request tabs
P7-R22: build on the existing source types; delete the unreachable message. Two mechanisms, not one
(P7-R19).

### Task 15 — PR worktree checkout, and the `ghCommand` setting
`git worktree add --detach` plus `gh pr checkout`; the setting P5-R25 deferred (`seams §6`).

### Task 16 — the browser pane and the Pull Request view
Two co-resident `<webview>`s (P7-R14, P7-R15), own partition (P7-R16), address normalisation with
`file:` rejected (P7-R17), UA and viewport presets, both load failures.

### Task 17 — close-out
The e2e acceptance test, the mutation sweep (Phase 6 practice 1), residual adjudication, and the
comment-staleness pass (Phase 6 practice 5).

---

## Acceptance

The parent plan's criterion is *"every pane shows what Steward's shows, and a token from the wrong
account never appears."* The second half is a behaviour, so the spec says it owes an end-to-end
test — but taken literally it needs an OrbStack VM and two GitHub accounts, and a test that needs a
second real account is not a test, it is a ceremony.

The criterion's real content is the one-runner rule. That is provable by construction, and the proof
is three things together:

1. **The static one-spawn-site check** (P7-R1). It cannot be satisfied by a mock, and it fails the
   moment a later task adds a second spawn site.
2. **A unit test that the runner prefixes a remote workspace's command**, covering the decision the
   rule centralises.
3. **An end-to-end test of a real pane against the real `gh`** — installed on this machine at
   2.100.0, with `fizzy` at v3.0.3 — proving the panes show real data.

Plus **P7-R6's leak test** for the one real secret in the phase.

---

## What this phase does not do

- **Remote workspaces** are Phase 10. This phase builds the runner that makes them correct and
  prefixes through it, but does not ship the workspace-level remote feature.
- **The markdown preview** is Phase 8 — which inherits one constraint from P7-R16: it must not share
  the browser's session.
- **No sixth dependency.**
- **Nothing is pushed.** `origin/main` is far behind. Pushing is outward-facing and unrequested.
