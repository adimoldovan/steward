#!/usr/bin/env bash
#
# run.sh — build and launch StewardX Dev.
#
# The counterpart of the repo's ./build-and-run.sh, which builds the frozen Swift app.
# Both apps can run at once: different bundle ids, names, and config directories.
set -euo pipefail
cd "$(dirname "$0")"
[[ -d node_modules ]] || npm ci
npm run build
exec npx electron .
