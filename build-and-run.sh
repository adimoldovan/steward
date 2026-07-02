#!/usr/bin/env bash
#
# build-and-run.sh — build the Debug ("Steward Dev") app and launch it.
#
# Rebuilds from the current working tree, relaunches a fresh instance (killing any
# running Debug build first), and resolves the built .app from xcodebuild's own build
# settings rather than a hardcoded DerivedData path — so it keeps working across clean
# builds and machines.
#
# Usage:
#   ./build-and-run.sh            # regenerate project (if needed), build, relaunch
#   ./build-and-run.sh --no-gen   # skip `xcodegen generate`
#   ./build-and-run.sh --no-open  # build only, don't launch
#
# Note: this builds/runs the Debug configuration, which is the separate "Steward Dev"
# app (violet icon, its own bundle id) so it never collides with an installed release.

set -euo pipefail

cd "$(dirname "$0")"

SCHEME="Steward"
CONFIG="Debug"
DESTINATION="platform=macOS"

run_gen=1
do_open=1
for arg in "$@"; do
  case "$arg" in
    --no-gen)  run_gen=0 ;;
    --no-open) do_open=0 ;;
    -h|--help) sed -n '2,20p' "$0"; exit 0 ;;
    *) echo "Unknown option: $arg" >&2; exit 2 ;;
  esac
done

# Keep the generated project in sync with project.yml (the repo's source of truth). Skipped
# with --no-gen, or silently if xcodegen isn't installed.
if [[ "$run_gen" == 1 ]] && command -v xcodegen >/dev/null 2>&1; then
  echo "==> xcodegen generate"
  xcodegen generate
fi

# -skipPackagePluginValidation: CodeEditSourceEditor bundles a SwiftLint build plugin that
# otherwise blocks a CLI build (its lint step "fails" but the app build itself succeeds).
echo "==> Building $SCHEME ($CONFIG)"
xcodebuild build \
  -scheme "$SCHEME" \
  -configuration "$CONFIG" \
  -destination "$DESTINATION" \
  -skipPackagePluginValidation

# Ask xcodebuild where it put the product instead of hardcoding the DerivedData hash.
echo "==> Resolving built app path"
settings=$(xcodebuild -showBuildSettings \
  -scheme "$SCHEME" \
  -configuration "$CONFIG" \
  -destination "$DESTINATION" \
  -skipPackagePluginValidation 2>/dev/null)
products_dir=$(awk -F' = ' '/ BUILT_PRODUCTS_DIR = /{print $2; exit}' <<<"$settings")
product_name=$(awk -F' = ' '/ FULL_PRODUCT_NAME = /{print $2; exit}' <<<"$settings")
app_path="$products_dir/$product_name"

if [[ ! -d "$app_path" ]]; then
  echo "Could not find built app at: $app_path" >&2
  exit 1
fi
echo "    $app_path"

if [[ "$do_open" == 0 ]]; then
  echo "==> Build complete (--no-open, not launching)"
  exit 0
fi

# Relaunch a clean instance: quit any running Debug build so `open` starts the freshly
# built binary rather than reactivating the old one.
echo "==> Relaunching"
pkill -f "$app_path/Contents/MacOS/" 2>/dev/null || true
sleep 1
open "$app_path"
echo "    Launched $product_name"
