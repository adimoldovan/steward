Always work in the main branch when on the primary worktree, or in the current branch when on a linked worktree. I'll let you know if I want you to create a branch.

@README.md

This repo holds two apps while the rewrite runs (see
`docs/superpowers/specs/2026-09-08-stewardx-rewrite-design.md`):

- **Steward** — the frozen SwiftUI app at the repo root. Build with `./build-and-run.sh`,
  test with `xcodebuild test -scheme Steward -destination 'platform=macOS' -skipPackagePluginValidation`.
  Change it only to fix something that blocks daily use.
- **StewardX** — the Electron rewrite in `stewardx/`. Build and run with `./stewardx/run.sh`
  (or `./stewardx/watch.sh` for UI work, which rebuilds and reloads on every edit — a reload
  throws the terminals' scrollback away, so use `run.sh` for anything else),
  test with `cd stewardx && npm test`. New work goes here. It reads Steward's
  `~/.config/steward/` read-only and never writes there — Phase 5 forks its own copy under
  `~/.config/stewardx/`. Its Claude hook env var is `STEWARDX_SPACE_ID`, never `STEWARD_SPACE_ID`.

StewardX keeps a hard budget on **shipped** dependencies — seven, listed in the design doc —
and no UI framework. Build and test tooling is not rationed. Do not add a shipped
dependency without changing that doc first.

`npm test` (Vitest) is safe to run any time. `npm run test:e2e` (Playwright) launches the
real app window, so treat it like `StewardUITests`: only when asked — with one standing
exception. **Run the full e2e suite after every task of the rewrite, and again before a phase
is closed**, then fix what it catches. A spec nobody has watched run is not evidence. Phase 4
closed on an acceptance criterion that was false for two phases, because its test had never run
and the production method its commit message described was never committed (`c4dfc25`). The
per-task run then caught Phase 5's own acceptance test proving something narrower than its name
(`f92d31e`), before it went into the record as proven.

`cd stewardx && npm run ci` runs the whole check suite — install, typecheck, build, unit tests, e2e.
`githooks/pre-push` runs it before every push. Git does not version the hook *path*, so each clone
needs `git config core.hooksPath githooks` once. Skip a run with `git push --no-verify` or `SKIP_CI=1`.

Avoid running the UI tests (the `StewardUITests` scheme) — XCUITest launches the app GUI and can disturb me or other agents sharing this machine.
