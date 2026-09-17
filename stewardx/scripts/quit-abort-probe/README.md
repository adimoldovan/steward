# Quit abort probe

Not shipped. It measures ruling P9-R5 of the Phase 9 plan: does StewardX abort on quit when ptys are
still alive, and does killing them and waiting for every exit first stop it?

`probe.mjs` is a small Electron script with no window. It starts 12 ptys, waits until each prints, and
quits. It never starts StewardX itself. There are four configurations:

- `leave/idle`: interactive login shells, quit with no quit handler (what StewardX does today).
- `drain/idle`: the same shells, but `before-quit` kills every pty and waits for each exit (at most 3 s)
  before the quit continues.
- `leave/busy` and `drain/busy`: the same, with shells that print every 10 ms, so output is still arriving
  at quit.

The shells get an empty temporary `HOME` and `ZDOTDIR`, so your dotfiles do not run. The runner deletes
each temporary folder after its run.

## Run it

```sh
cd stewardx && node scripts/quit-abort-probe/run.mjs
```

It runs each configuration 10 times (set `PROBE_RUNS` to change it, `PROBE_PTYS` for the pty count) and
prints a table: configuration, runs, aborts, runs with no result, and the median quit time in ms. An abort
is an exit by `SIGABRT` or with a non-zero code.

macOS may show a crash alert for each abort. You can dismiss them. The probe does not change your crash
reporter settings.
