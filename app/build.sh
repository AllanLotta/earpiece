#!/bin/bash
# Builds the release binary and assembles build/Earpiece.app.
#
# Usage: ./build.sh [--clean]
#
# Signing: ad-hoc by default (no keychain identity needed). Set EARPIECE_SIGN_ID to a
# Developer ID identity (e.g. "Developer ID Application: Jordan Lee (TEAMID)") to sign
# with the hardened runtime instead, ready for notarization.
#
# Version: read from the repo-root VERSION file when it exists (CFBundleShortVersionString);
# otherwise the value in Info.plist stays.
set -euo pipefail
cd "$(dirname "$0")"

BUNDLE_ID=io.github.allanlotta.earpiece

case "${1:-}" in
  "") ;;
  --clean) rm -rf .build build ;;
  -h|--help) sed -n '2,11p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
  *) echo "build.sh: unknown argument: $1" >&2; exit 2 ;;
esac

swift build -c release --product Earpiece
BIN="$(swift build -c release --show-bin-path)/Earpiece"

APP=build/Earpiece.app
rm -rf "$APP"
mkdir -p "$APP/Contents/MacOS" "$APP/Contents/Resources"
cp "$BIN" "$APP/Contents/MacOS/Earpiece"
cp Info.plist "$APP/Contents/Info.plist"
# Word list for the vocabulary check's precision guard, with its attribution
# (derived from wordfreq data, CC BY-SA 4.0; see Resources/README.md).
cp Resources/common-en.txt "$APP/Contents/Resources/common-en.txt"
cp Resources/README.md "$APP/Contents/Resources/common-en.README.md"
printf 'APPL????' > "$APP/Contents/PkgInfo"

if [[ -f ../VERSION ]]; then
  VERSION="$(tr -d '[:space:]' < ../VERSION)"
  if [[ -n "$VERSION" ]]; then
    plutil -replace CFBundleShortVersionString -string "$VERSION" "$APP/Contents/Info.plist"
  fi
fi
plutil -lint -s "$APP/Contents/Info.plist"

# A separate executable keeps the menu available while capture is stopped.
MENU="$APP/Contents/Helpers/EarpieceMenu.app"
mkdir -p "$MENU/Contents/MacOS"
cp Menu/Info.plist "$MENU/Contents/Info.plist"
swiftc -swift-version 6 -O Menu/*.swift -o "$MENU/Contents/MacOS/EarpieceMenu"
if [[ -n "${EARPIECE_SIGN_ID:-}" ]]; then
  codesign --force --options runtime --timestamp --sign "$EARPIECE_SIGN_ID" --identifier "$BUNDLE_ID.menu" "$MENU"
  # Developer ID + hardened runtime. The hardened runtime blocks the microphone
  # unless the audio-input entitlement is present (Earpiece.entitlements).
  codesign --force --options runtime --timestamp --sign "$EARPIECE_SIGN_ID" \
    --entitlements Earpiece.entitlements --identifier "$BUNDLE_ID" "$APP"
else
  codesign --force --sign - --identifier "$BUNDLE_ID.menu" "$MENU"
  # Ad-hoc signature. The code hash changes on every rebuild, so macOS may ask for
  # the Microphone / System Audio permissions again.
  codesign --force --sign - --identifier "$BUNDLE_ID" "$APP"
fi
codesign --verify --strict "$APP"

echo "built $(pwd)/$APP ($(plutil -extract CFBundleShortVersionString raw "$APP/Contents/Info.plist"))"
