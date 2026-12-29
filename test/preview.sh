#!/bin/bash
# Build a separate accessory with synthetic data, no audio sources or server.
set -euo pipefail
cd "$(dirname "$0")/.."
app="${1:?Choose a new path ending in .app}"
[[ "$app" == *.app && ! -e "$app" ]] || { echo "Choose an unused .app path" >&2; exit 1; }
src=app/Sources/Earpiece
mkdir -p "$app/Contents/MacOS"
swiftc -swift-version 6 -D DISPLAY_PREVIEW "$src"/{Panel,MeetingDisplay,GlassViews,DisplayWindows,Island}.swift test/DisplayTests.swift -o "$app/Contents/MacOS/Preview"
cat > "$app/Contents/Info.plist" <<'PLIST'
<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
<key>CFBundleIdentifier</key><string>local.earpiece.glass-preview</string>
<key>CFBundleName</key><string>Earpiece Preview</string>
<key>CFBundleExecutable</key><string>Preview</string>
<key>CFBundlePackageType</key><string>APPL</string>
<key>CFBundleVersion</key><string>1</string>
<key>LSMinimumSystemVersion</key><string>26.0</string>
<key>LSUIElement</key><true/>
</dict></plist>
PLIST
codesign --force --sign - "$app"
codesign --verify --strict "$app"
