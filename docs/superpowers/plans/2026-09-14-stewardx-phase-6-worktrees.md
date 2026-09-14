# StewardX Phase 6: Worktrees

**Goal:** you no longer need Steward to create, rename, archive or dispose of a worktree — git-backed
or plain — and a plain worktree's Claude pane resumes its own conversation, not its parent's.

**Spec:** `docs/superpowers/specs/2026-09-08-stewardx-rewrite-design.md`.
**Milestone:** `docs/superpowers/plans/2026-09-08-stewardx-rewrite.md`, "Phase 6: Worktrees".
**Surveys:** `.superpowers/sdd/2026-09-14-stewardx-phase-6-worktrees/survey-*.md` — four of them, and
they carry the exact rules. This plan argues; the surveys are the reference.

**Replaces:** `GitWorktreeService`, `WorktreeCoordinator`, `WorktreeBranchDetector`,
`WorktreeBranchWatcher`, `AutoPullCoordinator`, `GitPullService`, `Models/WorktreeName.swift`,
`WorktreeNameGenerator.swift`, `NewWorktreeSource.swift`, `Views/NewWorktreeSheet.swift`,
`ArchivedWorktreesView.swift`, `RenameBranchSheet.swift` — 3,165 lines of Swift, plus the worktree
call sites in `WorkspaceListView.swift`.

**Adds:** nothing. The shipped-dependency budget stays at **five**.

---

## What is already built

Phase 6 is the first phase whose acceptance criterion is *half already true*. Phase 2 shipped the
whole Claude session-pinning mechanism — `src/main/claudeSpaces.ts`, `src/shared/claudeCommand.ts`,
`src/shared/claudeHook.ts`, and the `sessions.ts` wiring that registers a space for a plain worktree
and for the parent that shares its folder. Phase 4 shipped `pullBranch` with Steward's exact
preflight and non-interactive environment. Phase 1 shipped worktree rows that already call
`worktreeLabels({ branch: null, … })` — a placeholder waiting for exactly the data this phase
produces. Phase 5 shipped `archive` / `unarchive` and an archive modal.

So the phase is smaller than its Swift line count suggests, and its shape is: **the creation path
that was never written, the branch data the rows are already asking for, and the disposal half that
P5-R20 deliberately deferred.**

---

## Global Constraints

1. **The Swift tree is not touched.** Zero `.swift` files change, as in Phase 5.
2. **Five shipped dependencies.** No sixth. No UI framework.
3. **`~/.config/steward/` stays read-only.** Every write goes to `~/.config/stewardx/`.
4. **The config stays mutually readable.** A `workspaces.json` this phase writes must still open in
   Steward, and vice versa. Every field this phase adds follows P5-R1's unknown-key round-trip.
5. **`npm test` stays safe to run unattended** — no window, no dialog, and **no real `git`** in the
   unit suite. Worktree creation is a real `git worktree add`; it is tested against throwaway repos
   in a temp dir from the main-process suite, never against the user's own repos.
6. **The full e2e suite runs after every task** and again before the phase closes.
7. **No literal control characters** in any file — `test/controlCharacters.test.ts` enforces it.
8. **Every guard is pinned by a test that reddens when the guard is removed**, verified by removing
   it, not by inspection.

---

## The constraint that decides the phase

**A plain worktree and its parent share one directory, and Claude Code keys conversations by
directory.** Everything about plain worktrees follows from that single fact:

- the default `claude --continue` would cross-load conversations between panes, so each space is
  pinned to its own session id;
- a symlink does not help — Claude resolves symlinks via `process.cwd()` and collapses back to the
  real path — and macOS has no bind mount;
- so the parent must be registered as a space **before** it starts sharing its folder, adopting the
  conversation `--continue` resolves to *right now*, or its own chat is abandoned the first time a
  child runs;
- and a remote workspace cannot have plain worktrees at all, because a remote pane's command starts
  with the prefix rather than `claude`, so `resolveClaudeCommand` returns it verbatim and the
  pinning silently does nothing.

The mechanism exists. What this phase adds is the *creation* path that registers the spaces in the
right order — see survey 2 §3, which is the single most order-sensitive piece of code in the phase.

---

## Rulings

### Ruling P6-R1 — the sheet ships Blank, Existing and Prompt; Issue, Pull Request and Linear go to Phase 7

The milestone's Phase 6 line says "the New Worktree sheet with all its sources (blank, card, Linear
issue, prompt)". That contradicts its own phase order: `Issue`, `GitHubPullRequest`,
`IssuesView.Source`, `LinearKeychain` and the Linear API are **Phase 7's** — "Integrations — GitHub,
Fizzy, Linear" — and three of the six tabs are nothing but a picker over data Phase 7 fetches.

Shipping them here would mean pulling `gh`, the Fizzy CLI, the Linear API client and a Keychain
equivalent forward into this phase, which is most of Phase 7 arriving early and untested, inside a
phase whose own subject is git worktrees.

**Rule:** the sheet ships with the Folder row and three tabs — **Blank**, **Existing**, **Prompt**.
The tab strip is built from a list so Phase 7 adds three entries and their panes without touching the
sheet's create path. `NewWorktreeSource` ships all five cases from the start (the coordinator's
dispatch is written once) with `issue` and `pullRequest` unreachable until Phase 7 supplies them.

**Cost if wrong:** a user who wants to start a worktree from a card keeps doing it in Steward for one
more phase. The alternative cost — Phase 7's whole surface landing inside Phase 6 — is much worse.

### Ruling P6-R2 — `addPullRequestWorktree` goes with Phase 7 too

It is `git worktree add --detach` **plus `gh pr checkout`**. The `gh` half needs the workspace's
`ghCommand` — one of P5-R25's deferred settings — and the remote routing f-243 put every `gh` call
through. The `--detach` half is three lines. Splitting them so the git half lands now buys nothing
and leaves a function no caller can reach.

**Rule:** the PR creation path ships in Phase 7 with the PR tab. This phase ships `worktree add -b`,
`worktree add <path> <branch>` (the attach form, which the issue path will need), and
`worktree remove`.

### Ruling P6-R3 — the disk delete and the one-week purge come back

P5-R20 ruled that the archived list "unarchives and removes; it does not delete from disk", because
Phase 5 had no `git worktree remove` and no worktree creation to balance it. Phase 6 has both. An
archive that can never dispose of what it holds is not an archive; and the *dirty* archive
confirmation — the one genuinely destructive-feeling moment in the flow — is only meaningful because
a clock is running.

**Rule:** restore `archiveRetention` (7 days), `expiredArchivedIDs`, the retention caption, the
`Delete…` button running non-force `git worktree remove`, and the purge on launch and on every
foreground return.

**Cost if wrong:** a worktree is force-removed a week after archiving. That is Steward's own
behaviour, the modal states the deadline per row, and the interactive Delete is non-force so it
refuses a dirty tree — only the *purge* forces, and only after seven days.

### Ruling P6-R4 — `autoPullOnActivate` lands in this phase, alone

P5-R25 deferred eight settings. Auto-pull needs exactly one of them. Bringing the other seven along
would drag Phase 7's and Phase 9's surface into this phase for no gain.

**Rule:** `autoPullOnActivate` (a `Bool?`, **defaulting to true** when absent) joins the workspace
model and the settings sheet. The remaining seven stay deferred and are re-listed at this phase's
close so they are not lost twice.

### Ruling P6-R5 — `pullBranch` gains a third outcome

Steward's `GitPullService.Outcome` is `pulled` / `skipped` / `failed`, and **`skipped` is not an
error**: a branch with no upstream or a detached HEAD clears the status glyph rather than lighting a
warning. StewardX's `pullBranch` collapses that case into `{ ok: false, message: 'Nothing to pull: …' }`,
which is correct for the **manual** Pull's alert — the user asked, so they get told why not — and
wrong for auto-pull, which would warn on every activation of a workspace on an untracked branch.

**Rule:** the no-upstream refusal becomes distinguishable, and the auto-pull path treats it as
"nothing to show". The manual Pull's message and behaviour do not change.

**Cost if wrong:** a genuinely failing pull is mistaken for a skip and shows no glyph. Mitigated by
the fact that only the *preflight* produces a skip — every failure from `pull` itself stays a
failure.

### Ruling P6-R6 — the remote bridge probe ships now, not in Phase 10

Phase 10 owns remote workspaces. But the bridge probe is not a remote *feature* — it is the guard
that stops this phase creating a worktree that looks fine on the Mac and is dead in every VM pane,
with absolute paths already written into two git files. `remoteCommand` is already in StewardX's
model, `remoteShell.ts` already has `script` and `vmWorkspaceRoot`, and the probe is one script and a
three-way classifier.

**Rule:** the probe ships here, with `bridgeRoot` added to `remoteShell.ts`. Its four design rules
(survey 1 §5) are copied verbatim — the answer comes on **stdout** not the exit status, it probes for
`.git` not for a directory, tokens match **whole lines**, and the refusing token is checked first.
Each gets its own test.

### Ruling P6-R7 — P5-R79's structural duplication is one task, early

Four copies of the overlay machine, four of the dialog shim, a keyed row-reconcile duplicated between
`fileTree` and `sidebar`, `onEnterOrSpace` three times, the `resolveCommand`/decode twin, two
collators. This phase adds **two more modals** (the New Worktree sheet, the rename sheet) and touches
the archive modal. Adding a fifth and sixth copy of the overlay machine and then deduplicating seven
would be the wrong order.

**Rule:** the dedup is **Task 1**, before any new UI. The two behavioural items P5-R79 parked
alongside it — `realpathSync` on the main thread per git run, and the activity ring flooding with
`git status` — are a separate task, because they are performance work with a different review shape,
and they land at the end where they can be measured against a phase that adds git calls.

### Ruling P6-R8 — P5-R64's `FileOperations.move` and the drag gesture ship at the end

They belong to Phase 5's subject, not this one, and they are independent of everything here. Putting
them last keeps them from blocking the phase's own acceptance, and keeps them from being quietly
dropped a second time.

### Ruling P6-R9 — the coordinator is a pure policy module plus injected effects

Steward extracted `WorktreeCoordinator` out of the view (f-186) precisely because the flows were
untestable behind SwiftUI. StewardX must not re-make that mistake by putting the creation ladder in
`sidebar.ts`.

**Rule:** the flows live in a module with no DOM import, taking its git calls as an injected record
(Steward's `WorktreeGitOperations`) and its session/space effects as named callbacks. The renderer
observes state and renders; it decides nothing. The in-flight sets, the dirty-archive queue, the
error list and the dedup ladders are all exercised without a browser.

### Ruling P6-R10 — worktree creation is tested against real throwaway repos, in the main-process suite

A stubbed `git worktree add` proves nothing about the thing most likely to break — the container
path, the `-b` versus attach form, the rollback of an empty container. Constraint 5 forbids real
`git` in the *renderer/shared* suites and forbids touching the user's repos; it does not forbid a
`git init` in a temp directory.

**Rule:** `src/main/gitWorktree.ts` is tested against repos created and destroyed in a temp dir. The
policy module is tested with stubs. If the real-git tests prove slow enough to bother the default
run, they get their own describe block with an explicit timeout — never a skip (13b's rule).

---

## Architecture

### Four new modules, one boundary each

| Module | Kind | Owns |
|---|---|---|
| `src/shared/worktreeName.ts` | pure | `isValid`, the slug, both `suggestedName`s, the generator |
| `src/main/gitWorktree.ts` | git | add / remove / dirty check / rename / list branches / list worktrees / read branch, and the bridge probe |
| `src/shared/worktreeFlows.ts` | pure policy | the creation ladder, gates, dirty-archive queue, delete and purge routing |
| `src/main/worktreeBranches.ts` | main | the branch cache, its merge, and the `.git` watchers |

`parseWorktreeList` and `bridgeProbeResult` are **pure** and live beside the git module so the
porcelain parser and the probe classifier are testable without a repo or a VM — the same split
Steward made, and for the same reason.

### Where the branch data joins the UI

`sidebarRows.ts:116` already builds its labels with `branch: null`. The branch map arrives over the
existing config-changed style push, and the row rebuilds. Nothing about the row's shape changes; the
placeholder was written for this.

### What gets written to the config

A git worktree: a child workspace at `<repo>-worktrees/<name>`, `parentID` set, path stored
tilde-abbreviated, inheriting `commands` and `remoteCommand` from the parent. A plain worktree: the
same, plus `plainWorktree: true`, rooted at the parent's folder or a subfolder of it. Both go through
Phase 5's existing `add` mutation and its P5-R17 duplicate-id refusal.

**Insertion position matters:** Steward inserts a worktree immediately after its parent's existing
block, so worktrees stay under their parent and inside their parent's group. Phase 5's `add` appends.
That gap is Task 3's.

---

## Facts the port must copy verbatim

These are the ones a reimplementation gets wrong. Each is in a survey with its reason.

1. The worktree container is a **sibling** — `<repo>/../<repo-basename>-worktrees/<name>` — and the
   name is the branch *and* the folder.
2. `readBranch` is **three-valued**, and `merge` keeps a `failed` read's last-known branch while
   clearing a definitive `absent`. Stale beats gone.
3. `parseWorktreeList` discards records with no `worktree ` line **before** dropping the first
   record, and compares paths **symlink-resolved**.
4. The bridge probe answers on **stdout**, probes for `.git`, matches **whole lines**, and checks the
   refusing token first.
5. `ensureSpace(parent)` runs **only when the child shares the folder**, and **before** the
   name-reuse branch.
6. `seedSpace(child)` runs **before** the add, and `removeSpace(child)` on a lost race.
7. The Existing tab's lookup-then-add must not `await` between the lookup and the write.
8. Permanent delete **confirms before evicting anything**.
9. A worktree whose directory is already gone gets its entry dropped anyway, so a stale archive
   cannot wedge the purge forever.
10. `prune` assigns the status map **only on a real change**.
11. The `.git` path filter keeps only `HEAD`, `packed-refs`, and `/refs/heads/`.
12. The prompt name is auto **only while the field still equals the last auto value**.
13. A used name for a repo is the union of children, **local branches**, and **entries in the
    container directory**.
14. Auto-pull stamps the throttle clock **before** the pull starts.

---

## Tasks

### Task 1 — P5-R79's structural dedup

The overlay machine, the dialog shim, the keyed row-reconcile, `onEnterOrSpace`, the
`resolveCommand`/decode twin, the collators. No behaviour changes; the existing suites are the
guard. Before any new modal is written (P6-R7).

### Task 2 — `src/shared/worktreeName.ts`

`isValid` with its exact rule set, the slug with its cap-then-trim order, both `suggestedName`
derivations, the generic-prompt-marker rule, and the generator with its injectable pool and its
exhaustion fallback. Pure, no I/O. Table-driven tests over the forbidden characters and the
prefix/suffix rules, each verified by a mutation.

### Task 3 — the config side: model, constructors, insertion

`autoPullOnActivate` (P6-R4), the `forWorktree` / `forPlainWorktree` equivalents, the
`isGitBackedWorktree` / `isLiveGitWorktree` derivations, `pathKey`, and worktree insertion *after
the parent's block* rather than appended. Round-trip against Steward's encoder.

### Task 4 — `src/main/gitWorktree.ts`

Add (both forms), remove (both forms), the dirty check, `branch -m` with its three pre-flight
refusals, `for-each-ref`, `symbolic-ref` as the three-way read, `worktree list --porcelain` with the
pure parser, the container create-and-clean-up-if-empty rule. Real throwaway repos (P6-R10).

### Task 5 — the bridge probe

`bridgeRoot` in `remoteShell.ts`, the probe command, the three-way classifier, and the refusal
messages with their pre-filled `sudo ln -sfn` lines. One test per rule in P6-R6.

### Task 6 — `src/shared/worktreeFlows.ts`

The whole policy layer: the four in-flight gates, the creation dispatch, the plain-worktree ordering
(fact 5, 6), the Existing-tab staleness checks (fact 7), `subpath` containment, the error list, the
dirty-archive queue, `commitArchive`, permanent delete with its four routes, and the purge. Pure and
injected; no DOM, no git.

### Task 7 — the branch cache and the `.git` watchers

`scanTargets`, the three-way `merge`, the no-op-publish skip, one recursive watcher per top-level
repo's `.git` with the path filter, and the `sync` that rebuilds a watcher whose `.git` moved. The
watcher tests live under the block-level timeout rule task 13b established.

### Task 8 — the New Worktree sheet

The Folder row with its picker and its inline containment error, the Blank tab with validation and
the suggest button, the Existing tab with its re-read-on-visit and its filter, the Prompt tab with
the textarea, the file load, and the name take-over rule. The tab strip is a list (P6-R1). The
validation label and the create gate are pure statics tested without the DOM.

### Task 9 — the "+" button, the rename sheet, and the row wiring

Plain click opens the sheet, ⇧-click quick-creates (branched for a repo, plain otherwise), the row
spinner, the rename sheet with its cache-derived collision hint and its pure `canRename`, and the
P5-R19 absent-not-disabled rule for the sidebar control.

### Task 10 — archive, delete, and the purge

The retention caption, `Delete…` with its confirmation and non-force remove, the caveat line about
terminal history, the purge on launch and on foreground return, and the selection recovery when the
selected worktree is archived. Restores what P5-R20 deferred (P6-R3).

### Task 11 — auto-pull

The third outcome (P6-R5), then the policy layer: eligibility, the 60s throttle stamped before the
pull, the in-flight guard, the status map with its passive glyph, and `prune` on every list change.

### Task 12 — the acceptance criterion, end to end

A Playwright spec that creates a git worktree and a plain worktree and proves the plain one's Claude
pane resolves a **different** session id from its parent's. The pinning is Phase 2's; what this
proves is that creation registers the spaces correctly.

### Task 13 — the two perf items and P5-R64

`realpathSync` off the main thread per git run, the activity ring's `git status` flooding, then
`FileOperations.move` and the file-tree drag gesture (P6-R8).

### Task 14 — close-out

The parked-debt sweep, the full gate table, and the carry-forward list for Phase 7.

---

## Acceptance

**Create a git worktree and a plain worktree in StewardX. The plain one's Claude pane resumes its own
conversation and not its parent's** — proved by an e2e spec, not by inspection.

Plus, at the phase gate: `npm test`, `npm run test:e2e`, `npm run typecheck`, `npm run build`,
`verify:pty` and `verify:monaco` all clean; five shipped dependencies; zero `.swift` files changed;
a `workspaces.json` this phase wrote still opens in Steward.

---

## What this phase does not do

- The Issue, Pull Request and Linear tabs, and PR worktree checkout (P6-R1, P6-R2) — Phase 7.
- The other seven P5-R25 settings — re-listed at close.
- Worktree CI status, PR detection, and the PR-derived `WorktreeLabels` fields — Phase 7.
- Remote workspace support beyond the bridge probe (P6-R6) — Phase 10.
