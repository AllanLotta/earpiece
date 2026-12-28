#!/bin/bash
# Removes what install.sh set up: stops Earpiece, removes the `earpiece` link
# and the app build. Your call transcripts (~/Documents/Earpiece by default)
# are never touched.
#
#   ./uninstall.sh            link + app build
#   ./uninstall.sh --purge    also delete the state folder (~/.earpiece: config,
#                             vocabulary, voice bank, call audio, logs); asks first
#   ./uninstall.sh --purge --yes    same, without asking (scripts)
#   PREFIX=/usr/local ./uninstall.sh    the link was made with that PREFIX
set -euo pipefail

ROOT="$(cd "$(dirname "$0")" && pwd)"
PREFIX="${PREFIX:-$HOME/.local}"
LINK="$PREFIX/bin/earpiece"
TARGET="$ROOT/bin/earpiece"
STATE="${EARPIECE_STATE_DIR:-$HOME/.earpiece}"

PURGE=0
YES=0
for arg in "$@"; do
  case "$arg" in
    --purge) PURGE=1 ;;
    --yes|-y) YES=1 ;;
    -h|--help) sed -n '2,10p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "uninstall.sh: unknown option $arg (try --help)" >&2; exit 2 ;;
  esac
done

if [[ $PURGE == 1 && $YES == 0 && ! -t 0 ]]; then
  echo "uninstall.sh: --purge asks before deleting; not a terminal, so add --yes." >&2; exit 2
fi

# Stop the server and the app first (closes and saves an open meeting).
if command -v node >/dev/null 2>&1 && [[ -f "$TARGET" ]]; then
  if [[ -f "$HOME/Library/LaunchAgents/io.github.allanlotta.earpiece.menu.plist" ]]; then
    node "$TARGET" menu --remove
  fi
  node "$TARGET" stop || true
fi

if [[ -L "$LINK" ]]; then
  if [[ "$(readlink "$LINK")" == "$TARGET" ]]; then
    rm "$LINK"; echo "Removed $LINK"
  else
    echo "Left $LINK alone: it points to $(readlink "$LINK"), not to this checkout."
  fi
elif [[ -e "$LINK" ]]; then
  echo "Left $LINK alone: it is not a link made by install.sh."
else
  echo "No link at $LINK"
fi

for d in "$ROOT/app/build" "$ROOT/app/.build"; do
  if [[ -d "$d" ]]; then rm -rf "$d"; echo "Removed $d"; fi
done

if [[ $PURGE == 1 ]]; then
  case "$STATE" in
    ""|/|"$HOME"|"$HOME/") echo "Refusing to delete \"$STATE\"." >&2; exit 1 ;;
  esac
  if [[ ! -d "$STATE" ]]; then
    echo "No state folder at $STATE"
  else
    echo
    echo "$STATE holds your config, vocabulary, voice bank (voices of people you named), call audio and logs:"
    du -sh "$STATE" 2>/dev/null | awk '{print "  " $1 " in total"}'
    if [[ $YES == 0 ]]; then
      read -r -p "Delete $STATE for good? [y/N] " answer
      [[ "$answer" == y || "$answer" == Y || "$answer" == yes ]] || { echo "Kept $STATE"; exit 0; }
    fi
    rm -rf "$STATE"
    echo "Deleted $STATE"
  fi
fi

echo
echo "Earpiece is uninstalled. Your transcripts stay where they are (~/Documents/Earpiece by default)."
echo "To revoke the app's permissions: System Settings › Privacy & Security › Microphone, and"
echo "Screen & System Audio Recording, then remove Earpiece."
