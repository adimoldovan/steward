#!/usr/bin/env bash
#
# run.sh — build and launch Steward Dev.
#
# Runs unpackaged, so it is "Steward Dev": its own name and dock icon, and a different
# bundle id from the installed /Applications/Steward.app, which `npm run install:app` builds.
# Both can run at once.
set -euo pipefail
cd "$(dirname "$0")"
[[ -d node_modules ]] || npm ci
npm run build
exec npx electron .
