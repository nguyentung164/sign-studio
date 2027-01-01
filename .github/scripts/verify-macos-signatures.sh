#!/usr/bin/env bash
# Checks that the app inside the updater archive and the DMG has a complete, valid signature.
# Usage: verify-macos-signatures.sh <bundle directory>
set -euo pipefail

bundle_dir=$1
work=$(mktemp -d)
mount_point="$work/dmg"
cleanup() {
  hdiutil detach -quiet "$mount_point" 2>/dev/null || true
  rm -rf "$work/archive"
}
trap cleanup EXIT

shopt -s nullglob
archives=("$bundle_dir"/macos/*.app.tar.gz)
images=("$bundle_dir"/dmg/*.dmg)
if [[ ${#archives[@]} != 1 || ${#images[@]} != 1 ]]; then
  echo "Expected one updater archive and one DMG in $bundle_dir" >&2
  exit 1
fi

mkdir "$work/archive" "$mount_point"
tar -xzf "${archives[0]}" -C "$work/archive"
codesign --verify --deep --strict --verbose=2 "$work/archive/SignStudio.app"

hdiutil attach -quiet -readonly -nobrowse -noautoopen -mountpoint "$mount_point" "${images[0]}"
codesign --verify --deep --strict --verbose=2 "$mount_point/SignStudio.app"
echo "macOS app signatures are valid"
