#!/usr/bin/env bash
#
# run.sh — build and launch StewardX Dev.
#
# Runs unpackaged, so it is "StewardX Dev": its own name and dock icon, and a different
# bundle id from the installed /Applications/StewardX.app, which `npm run install:app` builds.
# Both can run at once.
set -euo pipefail
cd "$(dirname "$0")"
[[ -d node_modules ]] || npm ci
npm run build
exec npx electron .
