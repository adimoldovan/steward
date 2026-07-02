#!/usr/bin/env bash
# Build Steward (Release) and install it to /Applications, then launch it.
# Overwriting an existing install requires confirmation, or pass -f/--force.
set -euo pipefail

FORCE=0
for arg in "$@"; do
  case "$arg" in
    -f|--force) FORCE=1 ;;
    -h|--help)
      echo "usage: $(basename "$0") [-f|--force]"
      echo "  -f, --force   overwrite an existing /Applications/Steward.app without prompting"
      exit 0 ;;
    *) echo "error: unknown argument: $arg" >&2; exit 2 ;;
  esac
done

cd "$(dirname "$0")"

DERIVED_DATA="$(mktemp -d)"
trap 'rm -rf "$DERIVED_DATA"' EXIT

echo "==> Regenerating Xcode project"
xcodegen generate

echo "==> Building Steward (Release)"
# DISABLE_SWIFTLINT: the CodeEdit dependencies bundle lukepistrol's SwiftLint
# build-tool plugin, which registers a prebuild command whose declared
# outputFilesDirectory ("Output") Xcode never finds, so the command is reported
# as failed ("The folder \"Output\" doesn't exist.") and can fail the build.
# These runs only lint the third-party sources, so skip them via the plugin's
# own off-switch.
DISABLE_SWIFTLINT=1 xcodebuild \
  -project Steward.xcodeproj \
  -scheme Steward \
  -configuration Release \
  -destination 'platform=macOS' \
  -skipPackagePluginValidation \
  -derivedDataPath "$DERIVED_DATA" \
  build

APP="$DERIVED_DATA/Build/Products/Release/Steward.app"
if [[ ! -d "$APP" ]]; then
  echo "error: build did not produce $APP" >&2
  exit 1
fi

if [[ -d /Applications/Steward.app && "$FORCE" -ne 1 ]]; then
  read -r -p "/Applications/Steward.app already exists. Overwrite? [y/N] " reply || reply=n
  case "$reply" in
    [yY]|[yY][eE][sS]) ;;
    *) echo "Aborted. (Use -f to overwrite without prompting.)"; exit 1 ;;
  esac
fi

echo "==> Installing to /Applications"
rm -rf /Applications/Steward.app
cp -R "$APP" /Applications/

echo "==> Launching"
open /Applications/Steward.app

echo "Done. Steward.app installed to /Applications."
