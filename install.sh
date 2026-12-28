#!/bin/bash
# Installs Earpiece from a clone or an unpacked release zip: checks the
# requirements, builds Earpiece.app and links the `earpiece` command into a
# PATH folder. It never edits your shell profile.
#
#   ./install.sh               build the app, link ~/.local/bin/earpiece
#   ./install.sh --no-build    link only (the app is already built, or you only want the demo)
#   ./install.sh --force       replace an existing `earpiece` that is not ours
#   PREFIX=/usr/local ./install.sh    link $PREFIX/bin/earpiece instead
set -euo pipefail

ROOT="$(cd "$(dirname "$0")" && pwd)"
PREFIX="${PREFIX:-$HOME/.local}"
BIN_DIR="$PREFIX/bin"
LINK="$BIN_DIR/earpiece"
TARGET="$ROOT/bin/earpiece"
APP="$ROOT/app/build/Earpiece.app"

BUILD=1
FORCE=0
for arg in "$@"; do
  case "$arg" in
    --no-build) BUILD=0 ;;
    --force) FORCE=1 ;;
    -h|--help) sed -n '2,9p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "install.sh: unknown option $arg (try --help)" >&2; exit 2 ;;
  esac
done

ok()   { printf '  \342\234\223 %s\n' "$1"; }
warn() { printf '  ! %s\n' "$1"; }
die()  { printf '  \342\234\227 %s\n' "$1" >&2; exit 1; }
# major.minor comparison: ver_ge 6.3.1 6.1
ver_ge() {
  local a b
  IFS=. read -r -a a <<< "$1"; IFS=. read -r -a b <<< "$2"
  (( ${a[0]:-0} > ${b[0]:-0} )) && return 0
  (( ${a[0]:-0} < ${b[0]:-0} )) && return 1
  (( ${a[1]:-0} >= ${b[1]:-0} ))
}

# A release zip ships the built app and no Swift sources: nothing to build.
if [[ $BUILD == 1 && ! -f "$ROOT/app/Package.swift" ]]; then
  [[ -d "$APP" ]] || die "No app sources and no built app in $ROOT/app. Use a full clone or the release zip."
  BUILD=0
fi

echo "Checking requirements"

[[ "$(uname -s)" == Darwin ]] || die "Earpiece runs on macOS only."
MACOS="$(sw_vers -productVersion)"
ver_ge "$MACOS" 26.0 && ok "macOS $MACOS" || die "macOS $MACOS: Earpiece needs macOS 26 or later (on-device speech APIs)."

command -v node >/dev/null 2>&1 || die "Node not found: install Node 22.7 or later."
NODE="$(node -p 'process.versions.node')"
# 22.7 is the first Node 22 that runs ES modules without a package.json "type" field.
ver_ge "$NODE" 22.7 && ok "Node $NODE" || die "Node $NODE: Earpiece needs Node 22.7 or later."

CLAUDE="$(command -v claude 2>/dev/null || true)"
for c in /opt/homebrew/bin/claude /usr/local/bin/claude "$HOME/.local/bin/claude" "$HOME/.claude/local/claude"; do
  [[ -n "$CLAUDE" ]] && break
  [[ -x "$c" ]] && CLAUDE="$c"
done
if [[ -n "$CLAUDE" ]]; then
  ok "Claude Code $("$CLAUDE" --version 2>/dev/null | grep -Eo '[0-9]+\.[0-9]+\.[0-9]+' | head -1) ($CLAUDE)"
else
  warn "Claude Code not found. Install it and run \`claude auth login\`: the AI answers need it."
fi

if [[ $BUILD == 1 ]]; then
  command -v swift >/dev/null 2>&1 || die "Swift not found: install Xcode 26 (or its Command Line Tools)."
  SWIFT="$(swift --version 2>&1 | grep -Eo 'Swift version [0-9]+(\.[0-9]+)*' | head -1 | awk '{print $3}')"
  [[ -n "$SWIFT" ]] && ver_ge "$SWIFT" 6.1 && ok "Swift $SWIFT" || die "Swift ${SWIFT:-unknown}: Earpiece needs Swift 6.1 or later (Xcode 26)."
  SDK="$(xcrun --sdk macosx --show-sdk-version 2>/dev/null || true)"
  [[ -n "$SDK" ]] && ver_ge "$SDK" 26.0 && ok "macOS SDK $SDK" || die "macOS SDK ${SDK:-not found}: the app needs the macOS 26 SDK (Xcode 26). Check \`xcode-select -p\`."
fi

if [[ $BUILD == 1 ]]; then
  echo
  echo "Building Earpiece.app (the first build downloads one Swift package and takes a few minutes)"
  "$ROOT/app/build.sh"
elif [[ -d "$APP" ]]; then
  ok "Earpiece.app found"
else
  warn "Earpiece.app not built (skipped). \`earpiece demo\` works without it; run ./install.sh again to build it."
fi

echo
echo "Linking the command"
chmod +x "$TARGET"
mkdir -p "$BIN_DIR"
if [[ -e "$LINK" || -L "$LINK" ]]; then
  current="$(readlink "$LINK" 2>/dev/null || true)"
  if [[ "$current" != "$TARGET" && $FORCE == 0 ]]; then
    die "$LINK already exists and is not this checkout's earpiece. Remove it or run ./install.sh --force."
  fi
fi
ln -sfn "$TARGET" "$LINK"
ok "$LINK -> $TARGET"

case ":$PATH:" in
  *":$BIN_DIR:"*) ;;
  *) warn "$BIN_DIR is not on your PATH. Add this line to your shell profile (~/.zshrc), then open a new terminal:"
     echo "      export PATH=\"$BIN_DIR:\$PATH\"" ;;
esac

echo
echo "Done. Next:"
echo "  earpiece setup    your name and role for the AI, plus a requirements check"
if [[ -x "$APP/Contents/Helpers/EarpieceMenu" ]]; then
  echo "  earpiece menu     optional headphones menu, now and at login"
fi
echo "  earpiece demo     a sample meeting in your browser, no permissions needed"
