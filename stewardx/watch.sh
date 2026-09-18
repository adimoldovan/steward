#!/usr/bin/env bash
#
# watch.sh — launch StewardX Dev and keep rebuilding as the sources change.
#
# The window reloads itself on a renderer change, and the app restarts itself on a main-process
# one (src/main/devReload.ts). A reload throws the terminals' scrollback away, so use run.sh for
# anything but UI work.
#
# Known limit: a main-process restart ends this script. `app.relaunch()` spawns the replacement and
# then this process exits, which returns the foreground `npx electron .` below and fires the trap —
# so esbuild is killed while the relaunched app runs on, watching an out/ nothing rebuilds any more.
# The app looks alive and picks up no further edits. Re-run watch.sh after a main-process change.
set -euo pipefail
cd "$(dirname "$0")"
[[ -d node_modules ]] || npm ci

# The watcher builds everything once when it starts. The app launches after that build, so those
# first writes are not read as a change and do not restart it. Run directly rather than through
# `npm run dev`, so the trap below kills esbuild itself and not just an npm wrapper that would
# leave the watcher — and its open fs watches — behind.
node esbuild.mjs --watch &
builder=$!
trap 'kill "$builder" 2>/dev/null || true' EXIT

until [[ -f out/main/main.cjs && -f out/renderer/main.js && -f out/renderer/editor.worker.js ]]; do
  sleep 0.2
done
# ponytail: a fixed pause for the last bundle to land, rather than parsing esbuild's log. Raise it
# if the app ever restarts by itself right after it opens.
sleep 2

STEWARDX_WATCH=1 npx electron .
