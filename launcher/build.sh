#!/bin/bash
# Build MacRemote.app (native menu bar + fused Orbit agent) and external RemoteTerm.app helper.
#   bash launcher/build.sh            build, sign and install (stops MacRemote: terminal sessions end)
#   bash launcher/build.sh --check    build and sign in a temporary folder only
set -euo pipefail
cd "$(dirname "$0")/.."

REMOTE_TERM_DIR="${REMOTE_TERM_DIR:-$PWD/remote-term}"
[ -f "$REMOTE_TERM_DIR/launcher/build-helper.sh" ] || { echo "missing $REMOTE_TERM_DIR/launcher/build-helper.sh" >&2; exit 1; }

WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT
APP="$WORK/MacRemote.app"
SUPPORT="$HOME/Library/Application Support/MacRemote"

mkdir -p "$APP/Contents/MacOS" "$APP/Contents/Resources"
swiftc -O -swift-version 5 -parse-as-library launcher/MacRemote.swift launcher/OrbitCore.swift -o "$APP/Contents/MacOS/MacRemote"
cp launcher/Info.plist "$APP/Contents/Info.plist"

IDENTITY="${CODESIGN_IDENTITY:-$(security find-identity -v -p codesigning | awk -F'"' '/Apple Development/ {print $2; exit}')}"
IDENTITY="${IDENTITY:--}"
CODESIGN_IDENTITY="$IDENTITY" bash "$REMOTE_TERM_DIR/launcher/build-helper.sh" "$WORK/helpers"
HELPER="$WORK/helpers/RemoteTerm.app"

codesign --force --sign "$IDENTITY" "$APP"
codesign --verify --strict --deep "$APP"

if [ "${1:-}" = "--check" ]; then
  echo "built and verified $APP and $HELPER (not installed)"
  exit 0
fi

mkdir -p "$SUPPORT"
NODE="$(command -v node)"
printf '{\n  "node": "%s"\n}\n' "$NODE" > "$SUPPORT/launcher.json"

pkill -x MacRemote 2>/dev/null || true
pkill -f "MacRemote.app/Contents/Resources/agent/index.js" 2>/dev/null || true
pkill -x RemoteTerm 2>/dev/null || true
pkill -f "RemoteTerm.app/Contents/Resources/agent/index.js" 2>/dev/null || true
rm -rf build
mkdir -p "$HOME/Applications"
rm -rf "$HOME/Applications/MacRemote.app" && ditto "$APP" "$HOME/Applications/MacRemote.app"
rm -rf "$SUPPORT/RemoteTerm.app" && ditto "$HELPER" "$SUPPORT/RemoteTerm.app"

echo "installed ~/Applications/MacRemote.app and $SUPPORT/RemoteTerm.app (node: $NODE)"
