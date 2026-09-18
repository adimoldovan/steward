# StewardX Phase 11 — Cutover

> **For agentic workers:** REQUIRED SUB-SKILL: use superpowers:subagent-driven-development to implement this plan
> task by task.

**Goal:** one app in this repo. StewardX packages, signs, and installs to `/Applications`; the Swift tree is gone;
the TypeScript tree sits at the repo root; the README and AGENTS.md describe one app.

**Architecture:** no product code changes. This phase moves files, adds a packaging step, and rewrites two
documents. The one new build tool is `electron-builder`, which never ships inside the app.

**Tech stack:** Electron 44, TypeScript, esbuild, `electron-builder`. No new shipped dependency.

**Spec:** `docs/superpowers/specs/2026-09-08-stewardx-rewrite-design.md`
**Parent plan:** `docs/superpowers/plans/2026-09-08-stewardx-rewrite.md`, §"Phase 11".
**Surveys:** none. There is no Swift to port. The facts this plan needs are in "What the survey found" below,
each with the command that produced it.

---

## What the survey found

- **The only file that collides on a move is `.gitignore`.** Root and `stewardx/` both have one; every other
  name at either level is unique. `stewardx/.claude/` holds no tracked file.
- **Three files outside `docs/` name a `stewardx/` path**: `README.md`, `AGENTS.md`, `githooks/pre-push`. The ten
  plan documents and the design doc also name them, and this plan does not touch those — see P11-R4.
- **24 comments in 16 source files cite a `Steward/…swift` path** as the thing they were ported from. Deleting the
  Swift tree makes every one of them dangle — see P11-R5.
- **Steward signs with a self-signed certificate named `Steward Local Signing`**, Manual style, empty team, and
  turns the hardened runtime on for Release and off for Debug (`project.yml:72-101`). The certificate lives in the
  login keychain and runs to 2046.
- **`node-pty` is the only native module**, and esbuild marks it external, so it has to reach the bundle as a real
  file rather than as bundled JavaScript (`esbuild.mjs:8`).
- **No tag exists on `steward-native`.** The branch is at the frozen snapshot; `git tag` prints nothing.

---

## Global Constraints

1. **No new shipped dependency.** The budget stays at seven: `@vscode/codicons`, `@xterm/addon-fit`,
   `@xterm/xterm`, `markdown-it`, `markdown-it-footnote`, `monaco-editor`, `node-pty`. `electron-builder` goes in
   `devDependencies` and is packaging only.
2. **No UI framework.**
3. **`~/.config/steward/` stays untouched**, as the fallback the ledger promised. StewardX keeps writing only to
   `~/.config/stewardx/`.
4. **The app keeps its name.** See P11-R1.
5. **Run the full e2e suite after every task, and again before the phase closes.** The controller's sandbox cannot
   launch Electron, so the user runs it. A task is not complete until that run is green.
6. **Test safety.** No destructive command text anywhere (`test/noDestructivePayloads.test.ts` enforces it).

---

## Rulings

- **P11-R1 — StewardX keeps its name, its bundle id, and its config directory.** It does not become "Steward"
  at the cutover. Renaming would mean migrating `~/.config/stewardx/` onto `~/.config/steward/`, which the ledger
  promised to leave untouched, and it would put two apps with one bundle id in LaunchServices for as long as the
  old build sits in `/Applications`. The name is a four-letter cost, paid once; the migration is a data risk paid
  on the one directory that holds every workspace. Rename later, as its own change, if it still grates.

- **P11-R2 — The packaged app is signed with `Steward Local Signing`**, the same self-signed certificate, for the
  same reason `project.yml:58-71` gives: macOS keys its TCC grants to the code signature, and an ad-hoc signature
  changes hash on every build, so each build reads as a new app and re-prompts for everything. A different bundle
  id makes it a different app to TCC regardless, so the first launch still prompts once.

- **P11-R3 — Task 1 lands and is used before Task 2 deletes anything.** The tree being deleted is the app in daily
  use. Packaging first costs one commit of ordering and makes the deletion recoverable in practice rather than only
  in `git log`. If the packaged app cannot run a day's work, this phase stops at Task 1 and the Swift tree stays.

- **P11-R4 — The plan documents and the design doc are not rewritten.** They are a record of what was decided when,
  and their `stewardx/…` paths were correct at the time. Rewriting them would make the record lie about itself for
  the sake of paths nobody resolves. One line in the ledger says the code moved at Phase 11.

- **P11-R5 — The `Ported from Steward/…swift` comments stay.** They point at real files on `steward-native`, which
  this phase tags. One sentence in the new README says where those paths resolve. That beats 24 edits that would
  delete the only pointer back to the original.

- **P11-R6 — `PLAN.md` is deleted.** It is the Swift app's original plan, superseded by the design doc, and it
  describes an app that no longer exists in this tree.

---

## Tasks

Each task ends with a commit. The e2e suite runs after each one.

### Task 1 — Package and install StewardX

**Files:**
- Modify: `stewardx/package.json`
- Create: `stewardx/electron-builder.yml`
- Create: `stewardx/build/entitlements.mac.plist`
- Modify: `stewardx/.gitignore` (add `dist/` — already there; confirm)

- [ ] **Step 1: Add the tool**

```sh
cd stewardx && npm i -D electron-builder
```

`save-exact=true` is set in `.npmrc`, so the version pins itself.

- [ ] **Step 2: Write `stewardx/electron-builder.yml`**

```yaml
appId: com.adimoldovan.StewardX
productName: StewardX
directories:
  output: dist
  buildResources: build
files:
  - out/**
  - assets/icon.png
  - package.json
asarUnpack:
  - node_modules/node-pty/**
mac:
  category: public.app-category.developer-tools
  icon: assets/icon.icns
  target:
    - dir
  identity: Steward Local Signing
  timestamp: none
  hardenedRuntime: true
  entitlements: build/entitlements.mac.plist
  entitlementsInherit: build/entitlements.mac.plist
  gatekeeperAssess: false
```

`timestamp: none` is not optional. `@electron/osx-sign` passes `--timestamp` on every file unless the option
holds a value, and `codesign` then fails each one with "A timestamp was expected but was not found", because a
trusted timestamp needs Apple's timestamp server. `none` is `codesign`'s own word for "do not timestamp". The
signature loses nothing that matters here: a timestamp exists so a signature outlives its certificate's expiry,
and this certificate runs to 2046 on an app that is never distributed.

`target: dir` produces `dist/mac-arm64/StewardX.app` and no DMG. This app is never distributed, so a disk image
is a minute of build time for nothing.

`node-pty` has to leave the asar archive: `dlopen` cannot read a `.node` file from inside one.

- [ ] **Step 3: Write `stewardx/build/entitlements.mac.plist`**

Electron needs these four under the hardened runtime — V8 writes executable memory, and the helper processes
inherit the same set:

```xml
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
	<key>com.apple.security.cs.allow-jit</key>
	<true/>
	<key>com.apple.security.cs.allow-unsigned-executable-memory</key>
	<true/>
	<key>com.apple.security.cs.allow-dyld-environment-variables</key>
	<true/>
	<key>com.apple.security.cs.disable-library-validation</key>
	<true/>
</dict>
</plist>
```

`disable-library-validation` is what lets the signed app load `node-pty`'s `.node`. Without it the hardened
runtime refuses the load and every terminal pane dies at spawn.

- [ ] **Step 4: Add the two scripts to `package.json`**

```json
"package": "npm run build && electron-builder --mac --dir",
"install:app": "npm run package && rm -rf /Applications/StewardX.app && cp -R dist/mac-arm64/StewardX.app /Applications/ && open -a /Applications/StewardX.app"
```

- [ ] **Step 5: Build it**

```sh
cd stewardx && npm run package
```

Expected: `dist/mac-arm64/StewardX.app` exists.

- [ ] **Step 6: Prove the signature is the real one, not ad-hoc**

```sh
codesign -dv --verbose=2 dist/mac-arm64/StewardX.app 2>&1 | grep -E 'Authority|Signature'
```

Expected: `Authority=Steward Local Signing`. A line reading `Signature=adhoc` is a failure — the certificate is
missing from the login keychain, and the fix is Keychain Access ▸ Certificate Assistant, per `project.yml:58-71`.

- [ ] **Step 7: Install and check the four things that only break when packaged**

```sh
cd stewardx && npm run install:app
```

In the running `/Applications/StewardX.app`, by hand:

1. A workspace's two terminal panes spawn and take input. *(proves `node-pty` unpacked and loaded)*
2. A code file opens in the editor with syntax colour. *(proves the Monaco bundle and its worker are in `out/`)*
3. A markdown file renders in the preview, and an image inside the workspace loads. *(proves the
   `stewardx-markdown:` scheme handler works outside a dev launch)*
4. The window title says `StewardX`, not `StewardX Dev`. *(proves `app.isPackaged` is true, so the dev-only
   branches are off)*

- [ ] **Step 8: Run the e2e suite**

```sh
cd stewardx && npm run test:e2e
```

The suite launches from source, not from the bundle, so it is unaffected by packaging. It runs here to hold the
standing rule, not because this task is likely to break it.

- [ ] **Step 9: Commit**

```sh
git add stewardx/package.json stewardx/package-lock.json stewardx/electron-builder.yml stewardx/build
git commit -m "StewardX Phase 11: package and sign the app"
```

**GATE (P11-R3): use the installed app for real work before Task 2 runs.** Task 2 deletes the app that work
currently goes through. Nothing below is reversible in an afternoon.

---

### Task 2 — Tag the Swift snapshot, then delete the Swift tree

**Files:**
- Delete: `Steward/`, `StewardTests/`, `StewardUITests/`, `Packages/`, `Tools/`, `Steward.xcodeproj/`,
  `project.yml`, `build-and-run.sh`, `package.sh`, `PLAN.md`

- [ ] **Step 1: Tag the snapshot first**

```sh
git tag -a steward-native-final steward-native -m "The last Swift Steward, frozen at the rewrite cutover"
git push origin steward-native-final
```

Do this before the deletion, not after. A tag is the one thing that stops the snapshot depending on a branch
nobody is going to protect.

- [ ] **Step 2: Confirm the tag builds the Swift app**

```sh
git worktree add /tmp/steward-native-check steward-native-final
ls /tmp/steward-native-check/project.yml /tmp/steward-native-check/Steward
git worktree remove /tmp/steward-native-check
```

Expected: both paths exist. This is the ledger's acceptance criterion for the Swift half, checked cheaply — a
full `xcodebuild` is optional and slow, but run it if you want the stronger claim.

- [ ] **Step 3: Delete**

```sh
git rm -r --quiet Steward StewardTests StewardUITests Packages Tools Steward.xcodeproj
git rm --quiet project.yml build-and-run.sh package.sh PLAN.md
```

- [ ] **Step 4: Drop the Xcode half of the root `.gitignore`**

Remove the macOS/Xcode/SwiftPM blocks and the two `fold_crash_repro` lines; keep `.DS_Store`. The file will be
merged with `stewardx/.gitignore` in Task 3.

- [ ] **Step 5: Confirm nothing left points into the deleted tree**

```sh
grep -rn "xcodebuild\|xcodegen\|project\.yml\|build-and-run\|Packages/" --exclude-dir=node_modules \
  --exclude-dir=.git --exclude-dir=docs . | grep -v "^\./stewardx/src/"
```

Expected: matches only in `README.md` and `AGENTS.md`, which Task 4 rewrites. `docs/` is excluded by P11-R4, and
`stewardx/src/` by P11-R5.

- [ ] **Step 6: Commit**

```sh
git commit -m "Delete the Swift app, tagged at steward-native-final"
```

---

### Task 3 — Move StewardX to the repo root

**Files:** every path under `stewardx/` moves up one level.

- [ ] **Step 1: Move the tracked files with git, so rename detection sees them**

```sh
cd "$(git rev-parse --show-toplevel)"
for entry in stewardx/* stewardx/.npmrc; do
  [ -e "$entry" ] || continue
  git mv "$entry" .
done
```

The glob skips dotfiles, which is why `.npmrc` is named. `stewardx/.gitignore` is deliberately left behind — it
is the one name that collides, and Step 2 merges it by hand instead.

`node_modules/`, `out/`, `dist/` and `test-results/` are untracked, so `git mv` skips them; move them with `mv`
or delete them and reinstall. Reinstalling is safer: `node_modules` holds a `node-pty` built against a path that
no longer exists.

- [ ] **Step 2: Merge the two `.gitignore` files into one at the root**

```
.DS_Store
node_modules/
out/
dist/
test-results/
```

Then `git rm stewardx/.gitignore` and remove the leftover `stewardx/` directory.

- [ ] **Step 3: Point the pre-push hook at the root**

In `githooks/pre-push`, `cd "$(git rev-parse --show-toplevel)/stewardx"` becomes
`cd "$(git rev-parse --show-toplevel)"`.

- [ ] **Step 4: Reinstall and rebuild from the new root**

```sh
rm -rf node_modules out dist test-results
npm ci
npm run typecheck && npm run build
```

`npm ci` re-runs the `postinstall` `electron-rebuild`, which is what makes `node-pty` load from the new path.

- [ ] **Step 5: Confirm the suite and the package both still work from the root**

```sh
npm test
npm run package
codesign -dv --verbose=2 dist/mac-arm64/StewardX.app 2>&1 | grep Authority
```

Expected: the unit suite passes, and the signature is still `Steward Local Signing`. The builder config is all
relative paths, so the move should change nothing — this step is here because "should" is not evidence.

- [ ] **Step 6: Run the e2e suite**

```sh
npm run test:e2e
```

This is the run that matters in this task: the Playwright config, the fixtures and the sweep script all resolve
paths relative to the project root, which just changed.

- [ ] **Step 7: Commit**

```sh
git add -A
git commit -m "Move StewardX to the repo root"
```

---

### Task 4 — Rewrite README.md and AGENTS.md for one app

**Files:**
- Modify: `README.md`
- Modify: `AGENTS.md`

- [ ] **Step 1: Rewrite `AGENTS.md`**

Drop the two-app section entirely. What replaces it:

- Build and run with `./run.sh`, or `./watch.sh` for UI work.
- Test with `npm test`; `npm run test:e2e` only when asked, with the standing per-task exception.
- `npm run ci` is the whole suite, and `githooks/pre-push` runs it — each clone needs
  `git config core.hooksPath githooks` once.
- The seven-dependency budget and the no-UI-framework rule, unchanged.
- `STEWARDX_SPACE_ID`, never `STEWARD_SPACE_ID`.
- The Phase 4 and Phase 5 warnings about unrun specs, unchanged. They are the reason the e2e rule exists.

Delete: the `xcodebuild` lines, the `StewardUITests` warning, and the "Change it only to fix something that blocks
daily use" sentence about the frozen app.

- [ ] **Step 2: Rewrite `README.md`**

Keep every section that describes behaviour that still exists — plain worktrees, Claude session pinning, workspace
groups, restoring active workspaces, remote workspaces, terminal mouse, markdown preview. Each currently reads as
"Steward does X; **StewardX** does Y". Collapse each to one voice: what the app does now. The Swift half of each
pair moves into a short "Why it is this way" note only where the reason is still load-bearing — the SwiftTerm
mouse bug, for one, explains nothing about the current app and goes.

Delete outright:
- **Rewrite in progress** at the top. Replace it with one line: the app is Electron and TypeScript, and the Swift
  app it replaced is tagged `steward-native-final` on branch `steward-native`.
- **Known issues** — both were Swift editor bugs that Monaco does not have.
- **Vendored dependency: CodeEditTextView** — the package is deleted.
- **Tests** — the two Xcode schemes no longer exist.
- The `Tools/markdown-preview-test` reference in the markdown section; that harness is deleted.

Add one sentence, per P11-R5, where a reader will meet the dangling paths — at the end of the intro:

> Comments in the source cite `Steward/…swift` paths. Those are the Swift app this was ported from; they resolve
> on tag `steward-native-final`.

- [ ] **Step 3: Confirm no path in either document is dead**

```sh
grep -oE '`[a-zA-Z0-9_./-]+\.(ts|sh|json|yml|md)`' README.md AGENTS.md | tr -d '`' | cut -d: -f2 | sort -u |
  while read -r f; do [ -e "$f" ] || echo "MISSING: $f"; done
```

Expected: no output.

- [ ] **Step 4: Commit**

```sh
git add README.md AGENTS.md
git commit -m "Rewrite the README and AGENTS.md for one app"
```

---

### Task 5 — Close the phase

- [ ] **Step 1: Mark Phase 11 COMPLETE** in `docs/superpowers/plans/2026-09-08-stewardx-rewrite.md`, and add the
  one line P11-R4 calls for, at the top of the document:

> Paths in this document and in the phase plans are as they were written. The TypeScript tree moved from
> `stewardx/` to the repo root at Phase 11.

- [ ] **Step 2: Run the whole suite one more time, from the root**

```sh
npm run ci
```

- [ ] **Step 3: Commit, and push with the hook running**

```sh
git add docs/superpowers/plans/2026-09-08-stewardx-rewrite.md
git commit -m "StewardX Phase 11: close the rewrite"
git push
```

Let the pre-push hook run. It is the first push where the hook's new path is exercised for real.

---

## Acceptance

`main` builds one app: `npm ci && npm run ci` from the repo root is green, and `npm run install:app` puts a
signed `StewardX.app` in `/Applications` that opens a workspace with live terminals.
`git checkout steward-native-final` still holds a Swift tree with `project.yml` and `Steward/`.

## What this phase does not do

- **It does not rename the app** (P11-R1). `StewardX`, `com.adimoldovan.StewardX`, `~/.config/stewardx/`.
- **It does not migrate config.** `~/.config/steward/` is left exactly as it is, as the fallback.
- **It does not remove `/Applications/Steward.app`.** Deleting the source does not uninstall the built app; remove
  it by hand when you are sure.
- **It does not notarize.** The certificate is self-signed and the app is never distributed.
- **It does not rewrite the plan or design documents** (P11-R4), or the `Steward/…swift` comments (P11-R5).
