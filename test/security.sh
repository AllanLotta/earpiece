#!/bin/bash
# Probes the server for local-server abuse: what a web page open in your
# browser, or another local process, could try against 127.0.0.1. Prints
# PASS/FAIL per probe and exits non-zero on any FAIL.
#
#   test/security.sh     starts its own throwaway server (temp dirs, fake Claude)
#   TARGET_HTTP=4518 TARGET_INGEST=4517 test/security.sh
#                        probes a server you started yourself (use a test one)
#
# Some probes would start a replay or open a meeting if the server were
# vulnerable, which would leave junk calls behind. So probing a server that
# writes into your real folders is refused unless ALLOW_LIVE=1.
set -u
. "$(dirname "$0")/lib.sh"

if [ -n "${TARGET_HTTP:-}" ]; then
  HTTP_PORT=$TARGET_HTTP; INGEST=${TARGET_INGEST:-$((TARGET_HTTP - 1))}
  H=127.0.0.1:$HTTP_PORT
  livepid=$(cat "${EARPIECE_STATE_DIR:-$HOME/.earpiece}/server.pid" 2>/dev/null)
  if [ -z "${ALLOW_LIVE:-}" ] && [ -n "$livepid" ] && kill -0 "$livepid" 2>/dev/null \
     && lsof -nP -a -p "$livepid" -iTCP:"$HTTP_PORT" -sTCP:LISTEN >/dev/null 2>&1; then
    echo "Refused: your real Earpiece server (pid $livepid) listens on $HTTP_PORT and writes into your calls folder."
    echo "Run test/security.sh without TARGET_HTTP (it starts a throwaway server), or set ALLOW_LIVE=1."
    exit 2
  fi
  TMP="$(mktemp -d "${TMPDIR:-/tmp}/earpiece-sec.XXXXXX")"; trap 'rm -rf "$TMP"' EXIT
  SPID=$(lsof -nP -t -iTCP:"$HTTP_PORT" -sTCP:LISTEN 2>/dev/null | head -1)
else
  test_env
  HTTP_PORT=$EARPIECE_HTTP_PORT; INGEST=$EARPIECE_INGEST_PORT
  start_server || exit 1
fi
BODY="$TMP/body"
code() { curl -s -o "$BODY" -w '%{http_code}' "$@"; }
stop_meeting() { curl -s -m 30 -X POST -H 'Content-Type: application/json' -d '{"recap":false}' "http://$H/api/meeting/stop" >/dev/null; }
long=$(head -c 200 /dev/zero | tr '\0' x)

echo "== listening sockets (server pid ${SPID:-?})"
if [ -n "${SPID:-}" ]; then
  socks=$(lsof -nP -a -p "$SPID" -iTCP -sTCP:LISTEN 2>/dev/null | awk 'NR>1{print $9}')
  echo "$socks" | sed 's/^/   /'
  if echo "$socks" | grep -vq '^127\.0\.0\.1:'; then bad "a port listens beyond 127.0.0.1"; else ok "all ports bound to 127.0.0.1"; fi
else
  echo "INFO  server pid unknown: socket check skipped"
fi

echo "== DNS rebinding (Host header)"
c=$(code -H "Host: evil.example:$HTTP_PORT" "http://$H/api/state"); [ "$c" = 403 ] && ok "foreign Host -> $c" || bad "foreign Host -> $c"
c=$(code -H "Host: evil.example:$HTTP_PORT" "http://$H/"); [ "$c" = 403 ] && ok "foreign Host on / -> $c" || bad "foreign Host on / -> $c"

echo "== cross-site POST (simple requests a web page can send without a preflight)"
for ct in 'text/plain' 'text/plain;charset=application/json' 'application/x-www-form-urlencoded; x=application/json'; do
  c=$(code -X POST -H "Origin: https://evil.example" -H "Content-Type: $ct" -d '{"mode":"off"}' "http://$H/api/auto")
  [ "$c" -ge 400 ] && ok "Origin evil + CT '$ct' -> $c" || bad "Origin evil + CT '$ct' -> $c (state changed)"
done
c=$(code -X POST -H "Origin: https://evil.example" -H "Content-Type: application/json" -d '{"mode":"questions"}' "http://$H/api/auto")
[ "$c" -ge 400 ] && ok "Origin evil + application/json -> $c" || bad "Origin evil + application/json -> $c"
c=$(code -X POST -H "Sec-Fetch-Site: cross-site" -H "Content-Type: text/plain;charset=application/json" -d '{"mode":"questions"}' "http://$H/api/auto")
[ "$c" -ge 400 ] && ok "Sec-Fetch-Site cross-site, no Origin -> $c" || bad "Sec-Fetch-Site cross-site, no Origin -> $c"
c=$(code -X POST -H "Origin: http://127.0.0.1:$HTTP_PORT" -H "Content-Type: application/json" -d '{"mode":"questions"}' "http://$H/api/auto")
[ "$c" = 200 ] && ok "same-origin panel POST still works -> $c" || bad "same-origin panel POST -> $c"
c=$(code -X POST -H "Content-Type: application/json" -d '{"mode":"questions"}' "http://$H/api/auto")
[ "$c" = 200 ] && ok "CLI/curl POST without Origin still works -> $c" || bad "no-Origin POST -> $c"
c=$(code -X OPTIONS -H "Origin: https://evil.example" -H "Access-Control-Request-Method: POST" "http://$H/api/ask")
curl -s -D - -o /dev/null -X OPTIONS -H "Origin: https://evil.example" "http://$H/api/ask" | grep -qi 'access-control-allow-origin' \
  && bad "CORS preflight allowed" || ok "no CORS headers on preflight ($c)"

echo "== reading the event stream cross-origin"
curl -s -m 2 -D - -o /dev/null -H "Origin: https://evil.example" "http://$H/api/events" | grep -qi 'access-control-allow-origin' \
  && bad "SSE sends a CORS allow header" || ok "SSE has no CORS allow header (a browser blocks the cross-origin read)"
c=$(curl -s -m 2 -o /dev/null -w '%{http_code}' -H "Origin: https://evil.example" "http://$H/api/events")
[ "$c" = 403 ] && ok "SSE with foreign Origin -> 403" || echo "INFO  SSE with foreign Origin -> $c (not readable cross-origin without CORS)"

echo "== /api/replay with arbitrary files"
c=$(code -X POST -H "Content-Type: application/json" -d '{"path":"/etc/hosts","speed":0}' "http://$H/api/replay")
[ "$c" -ge 400 ] && ok "replay /etc/hosts refused -> $c ($(head -c 120 "$BODY"))" || bad "replay /etc/hosts accepted -> $c"
c=$(code -X POST -H "Content-Type: application/json" -d '{"path":"../../../../etc/hosts","speed":0}' "http://$H/api/replay")
[ "$c" -ge 400 ] && ok "replay relative traversal refused -> $c" || bad "replay relative traversal accepted -> $c"
ln -sf /etc/hosts "$TMP/hosts.jsonl"
c=$(code -X POST -H "Content-Type: application/json" -d '{"path":"'"$TMP"'/hosts.jsonl","speed":0}' "http://$H/api/replay")
[ "$c" = 400 ] && ok "replay of a .jsonl symlink to another file refused -> $c" || bad "replay of a symlink to /etc/hosts -> $c"
c=$(code -X POST -H "Content-Type: application/json" -d '{"path":"demo.jsonl","speed":"fast"}' "http://$H/api/replay")
[ "$c" = 400 ] && ok "replay with a non-number speed -> $c" || bad "replay with a non-number speed -> $c"
for b in 'null' '[]' '"demo.jsonl"' '42'; do
  c=$(code -X POST -H "Content-Type: application/json" -d "$b" "http://$H/api/replay")
  [ "$c" = 400 ] && ok "replay body $b -> $c" || bad "replay body $b -> $c (want 400)"
done
c=$(code -X POST -H "Content-Type: application/json" -d 'null' "http://$H/api/auto")
[ "$c" = 400 ] && ok "any POST with a null body -> $c" || bad "POST /api/auto null body -> $c (want 400)"
sleep 1; stop_meeting
if [ -z "${TARGET_HTTP:-}" ]; then
  # outputDir in the body is ignored: a replay only ever writes to the replays folder.
  printf '%s\n' '{"type":"hello","v":2,"mode":"file","locale":"en-US","streams":["them"]}' \
    '{"type":"final","speaker":"them","seg":1,"t0":0.5,"t1":1.5,"text":"Quick status check."}' > "$TMP/mini.jsonl"
  c=$(code -X POST -H "Content-Type: application/json" -d '{"path":"'"$TMP"'/mini.jsonl","speed":0,"outputDir":"'"$TMP"'/elsewhere"}' "http://$H/api/replay")
  for _ in $(seq 1 50); do curl -s "http://$H/api/state" | grep -q '"meeting":{"open":false' && break; sleep 0.2; done
  [ "$c" = 200 ] && [ ! -e "$TMP/elsewhere" ] && ls "$EARPIECE_REPLAY_OUTPUT_DIR"/*.md >/dev/null 2>&1 \
    && ok "replay outputDir ignored: transcript in the replays folder only" || bad "replay outputDir -> $c (elsewhere: $(ls "$TMP/elsewhere" 2>&1 | head -1))"
  stop_meeting
fi

echo "== vocabulary endpoints (/api/vocab/fix writes the vocabulary file)"
vfile=${EARPIECE_VOCAB:-}
sum() { [ -n "$vfile" ] && [ -f "$vfile" ] && shasum "$vfile" | cut -d' ' -f1 || echo none; }
before=$(sum)
c=$(code -H "Host: evil.example:$HTTP_PORT" "http://$H/api/vocab"); [ "$c" = 403 ] && ok "GET /api/vocab foreign Host -> $c" || bad "GET /api/vocab foreign Host -> $c"
for ct in 'text/plain' 'application/x-www-form-urlencoded; x=application/json'; do
  c=$(code -X POST -H "Origin: https://evil.example" -H "Content-Type: $ct" -d '{"heard":"Evil","term":"Jordan"}' "http://$H/api/vocab/fix")
  [ "$c" -ge 400 ] && ok "vocab/fix Origin evil + CT '$ct' -> $c" || bad "vocab/fix Origin evil + CT '$ct' -> $c (vocabulary changed)"
done
c=$(code -X POST -H "Origin: https://evil.example" -H "Content-Type: application/json" -d '{"heard":"Evil","term":"Jordan"}' "http://$H/api/vocab/fix")
[ "$c" -ge 400 ] && ok "vocab/fix Origin evil + application/json -> $c" || bad "vocab/fix Origin evil + application/json -> $c"
c=$(code -X POST -H "Sec-Fetch-Site: cross-site" -H "Content-Type: text/plain;charset=application/json" -d '{}' "http://$H/api/vocab/reload")
[ "$c" -ge 400 ] && ok "vocab/reload cross-site -> $c" || bad "vocab/reload cross-site -> $c"
c=$(code -X POST -H "Content-Type: application/json" -d '{"heard":"'"$long"'","term":"Jordan"}' "http://$H/api/vocab/fix")
[ "$c" = 400 ] && ok "vocab/fix oversized input -> $c" || bad "vocab/fix oversized input -> $c"
if [ -n "$vfile" ]; then
  after=$(sum); [ "$before" = "$after" ] && ok "vocabulary file unchanged by the probes" || bad "vocabulary file changed"
fi

echo "== speakers and voice bank (/api/speaker/name and /api/voices/forget write the voice bank)"
c=$(code -H "Host: evil.example:$HTTP_PORT" "http://$H/api/speakers"); [ "$c" = 403 ] && ok "GET /api/speakers foreign Host -> $c" || bad "GET /api/speakers foreign Host -> $c"
for ep in speaker/name voices/forget; do
  for ct in 'text/plain' 'application/x-www-form-urlencoded; x=application/json'; do
    c=$(code -X POST -H "Origin: https://evil.example" -H "Content-Type: $ct" -d '{"spk":"S1","who":"Evil"}' "http://$H/api/$ep")
    [ "$c" -ge 400 ] && ok "$ep Origin evil + CT '$ct' -> $c" || bad "$ep Origin evil + CT '$ct' -> $c"
  done
  c=$(code -X POST -H "Origin: https://evil.example" -H "Content-Type: application/json" -d '{"spk":"S1","who":"Evil"}' "http://$H/api/$ep")
  [ "$c" -ge 400 ] && ok "$ep Origin evil + application/json -> $c" || bad "$ep Origin evil + application/json -> $c"
  c=$(code -X POST -H "Sec-Fetch-Site: cross-site" -H "Content-Type: text/plain;charset=application/json" -d '{"who":"x"}' "http://$H/api/$ep")
  [ "$c" -ge 400 ] && ok "$ep cross-site -> $c" || bad "$ep cross-site -> $c"
done
c=$(code -X POST -H "Content-Type: application/json" -d '{"spk":"S1","who":"'"$long"'"}' "http://$H/api/speaker/name")
[ "$c" -ge 400 ] && ok "speaker/name oversized or unknown -> $c" || bad "speaker/name oversized -> $c"
c=$(code -X POST -H "Content-Type: application/json" -d '{"who":"'"$long"'"}' "http://$H/api/voices/forget")
[ "$c" = 400 ] && ok "voices/forget oversized -> $c" || bad "voices/forget oversized -> $c"
curl -s "http://$H/api/speakers" | grep -q 'centroid\|"emb"' && bad "GET /api/speakers leaks voice vectors" || ok "GET /api/speakers has no voice vectors"
printf '{"type":"hello","v":2,"mode":"file","locale":"en-US","streams":["them"]}\n{"type":"voice","speaker":"them","spk":"S1","dur":"x","emb":[1,2]}\n{"type":"spk","speaker":"them","t0":5,"t1":1,"spk":"S1"}\n{"type":"final","speaker":"them","seg":1,"t0":1,"t1":2,"text":"ok","words":"bad"}\n' \
  | nc -w 1 127.0.0.1 "$INGEST" >/dev/null 2>&1
sleep 0.5; c=$(code "http://$H/api/state"); [ "$c" = 200 ] && ok "server alive after bad spk/voice/words lines -> $c" || bad "server dead after bad spk/voice lines"
stop_meeting

echo "== static file traversal"
for p in '/../config.json' '/..%2fconfig.json' '/%2e%2e/config.json' '/%2e%2e%2f%2e%2e%2fconfig.json' '/..%5cconfig.json' '/%2e%2e/%2e%2e/%2e%2e/%2e%2e/etc/hosts' '/public/../../server/config.json'; do
  c=$(code --path-as-is "http://$H$p")
  if [ "$c" = 200 ] && ! grep -qi '<html\|<!doctype' "$BODY"; then bad "GET $p -> 200 (leaked $(head -c 60 "$BODY" | tr '\n' ' '))"; else ok "GET $p -> $c"; fi
done
c=$(code "http://$H/%E0%A4%A"); [ "$c" -lt 500 ] && ok "malformed %-escape -> $c" || bad "malformed %-escape -> $c"

echo "== external requests from the panel"
grep -nE 'https?://' "$ROOT/server/public/"* | grep -v 'www.w3.org/2000/svg' && bad "panel files reference external URLs" || ok "panel files reference no external URL"
curl -s -D - -o /dev/null "http://$H/" | grep -i content-security-policy | sed 's/^/   /'

echo "== garbage on the ingest port"
head -c 3000 /dev/urandom | nc -w 1 127.0.0.1 "$INGEST" >/dev/null 2>&1
printf '{"type":"final","speaker":"x"}\nnot json\n{"type":"level","speaker":"them","rms":"NaN"}\n' | nc -w 1 127.0.0.1 "$INGEST" >/dev/null 2>&1
sleep 0.5; c=$(code "http://$H/api/state"); [ "$c" = 200 ] && ok "server alive after garbage -> $c" || bad "server dead after garbage"
# What a web page can send with fetch(no-cors) to the ingest port: an HTTP request with a JSONL body.
printf 'POST / HTTP/1.1\r\nHost: 127.0.0.1:%s\r\nContent-Type: text/plain\r\n\r\n\n{"type":"hello","v":1,"mode":"live","locale":"en-US","streams":["them"]}\n{"type":"final","speaker":"them","seg":901,"t0":1,"t1":2,"text":"Jordan, injected?"}\n' "$INGEST" \
  | nc -w 1 127.0.0.1 "$INGEST" >/dev/null 2>&1
sleep 0.5
if curl -s "http://$H/api/state" | grep -q 'injected?'; then bad "HTTP-wrapped JSONL injected into the transcript"; stop_meeting
else ok "HTTP-wrapped JSONL on the ingest port is refused"; fi

summary
