# Shared by the test scripts (source it). A throwaway Earpiece: every path in
# a temp dir, free ports, the fake Claude (no subscription use), and a cleanup
# that stops the server and fails the run if any process is left behind.
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
CLI="$ROOT/bin/earpiece"

pass=0; fail=0
ok()  { echo "PASS  $1"; pass=$((pass+1)); }
bad() { echo "FAIL  $1"; fail=$((fail+1)); }
summary() { echo "== $pass pass, $fail fail"; [ "$fail" = 0 ]; }

free_port() { node -e "const s=require('net').createServer();s.listen(0,'127.0.0.1',()=>{console.log(s.address().port);s.close()})"; }

# Exports the EARPIECE_* vars so nothing touches ~/.earpiece or the real calls folder.
test_env() {
  local base="${TMPDIR:-/tmp}"
  TMP="$(mktemp -d "${base%/}/earpiece-test.XXXXXX")"
  export EARPIECE_STATE_DIR="$TMP/state" \
    EARPIECE_CONFIG="$TMP/state/config.json" \
    EARPIECE_OUTPUT_DIR="$TMP/calls" \
    EARPIECE_REPLAY_OUTPUT_DIR="$TMP/replays" \
    EARPIECE_VOCAB="$TMP/vocab.json" \
    EARPIECE_VOICES="$TMP/voices.json" \
    EARPIECE_RECORD_DIR="$TMP/audio" \
    EARPIECE_CLAUDE_BIN="$ROOT/server/tools/fake-claude.mjs"
  EARPIECE_HTTP_PORT="$(free_port)"; EARPIECE_INGEST_PORT="$(free_port)"
  while [ "$EARPIECE_INGEST_PORT" = "$EARPIECE_HTTP_PORT" ]; do EARPIECE_INGEST_PORT="$(free_port)"; done
  export EARPIECE_HTTP_PORT EARPIECE_INGEST_PORT
  H="127.0.0.1:$EARPIECE_HTTP_PORT"
  mkdir -p "$EARPIECE_STATE_DIR"
  echo '{}' > "$EARPIECE_CONFIG"
  for v in "$ROOT/server/vocab.example.json" "$ROOT/server/vocab.json"; do
    [ -f "$v" ] && { cp "$v" "$EARPIECE_VOCAB"; break; }
  done
  trap cleanup EXIT
}

# Starts the server directly (no CLI), for scripts that only need the API.
start_server() {
  node "$ROOT/server/index.js" > "$TMP/server.log" 2>&1 &
  SPID=$!
  for _ in $(seq 1 50); do curl -sf "http://$H/api/state" >/dev/null && return 0; sleep 0.2; done
  echo "server did not start:"; tail -20 "$TMP/server.log"; return 1
}

post() { curl -s -m "${3:-10}" -X POST -H 'Content-Type: application/json' -d "${2:-{\}}" "http://$H$1"; }

cleanup() {
  local code=$?
  [ -n "${TMP:-}" ] || return
  node "$CLI" stop >/dev/null 2>&1
  if [ -n "${SPID:-}" ] && kill -0 "$SPID" 2>/dev/null; then
    post /api/shutdown >/dev/null 2>&1
    for _ in $(seq 1 50); do kill -0 "$SPID" 2>/dev/null || break; sleep 0.2; done
    kill -9 "$SPID" 2>/dev/null
  fi
  sleep 0.3
  # Workers run with their system prompt under $TMP: anything left matching it is a leak.
  local left; left="$(pgrep -f "$TMP" || true)"
  if [ -n "$left" ]; then
    echo "FAIL  processes left behind: $left"; kill -9 $left 2>/dev/null; code=1
  fi
  if [ "${KEEP:-0}" = 1 ]; then echo "kept $TMP"; else rm -rf "$TMP"; fi
  exit $code
}
