#!/bin/bash
# End to end through the CLI, with no app, no permissions and no subscription
# use: setup, start --no-app, a fixture played over TCP like Earpiece.app,
# a button, stop (files and recap), then the demo. Everything lives in a temp
# dir with the fake Claude; nothing is left running.
#   test/e2e.sh          KEEP=1 keeps the temp dir for a look
set -u
. "$(dirname "$0")/lib.sh"
test_env
echo "temp dir $TMP · panel http://$H"

# --- setup
node "$CLI" setup --name "Jordan Lee" --about "Engineering manager for the mobile team" --assist-language Portuguese --yes \
  < /dev/null > "$TMP/setup.out" 2>&1
node -e '
  const c = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
  process.exit(c.profile?.name === "Jordan Lee" && c.profile?.assistLanguage === "Portuguese" ? 0 : 1);
' "$EARPIECE_CONFIG" && ok "setup writes the profile" || { bad "setup writes the profile"; cat "$TMP/setup.out"; }
mode=$(stat -f '%Lp' "$EARPIECE_CONFIG" 2>/dev/null || stat -c '%a' "$EARPIECE_CONFIG")
[ "$mode" = 600 ] && ok "config file is mode 600" || bad "config file mode is $mode"
grep -q 'Checks' "$TMP/setup.out" && ok "setup prints the checklist" || bad "setup prints no checklist"

# --- argument errors
node "$CLI" start --tipo x > /dev/null 2>&1; [ $? = 2 ] && ok "unknown option exits 2" || bad "unknown option does not exit 2"
node "$CLI" start --type party > /dev/null 2>&1; [ $? = 2 ] && ok "bad --type exits 2" || bad "bad --type does not exit 2"
node "$CLI" start --locale klingon --no-app --no-open > "$TMP/locale.out" 2>&1; rc=$?
if [ $rc = 2 ] && [ ! -e "$EARPIECE_STATE_DIR/server.log" ] && ! curl -sf "http://$H/api/state" > /dev/null; then ok "bad --locale exits 2 before starting anything"
else bad "bad --locale: exit $rc, server log $( [ -e "$EARPIECE_STATE_DIR/server.log" ] && echo present || echo absent)"; cat "$TMP/locale.out"; fi
# The config's locale applies to live calls, normalized ("pt-br" -> "pt-BR").
node -e '
  const fs = require("fs"); const f = process.argv[1];
  const c = JSON.parse(fs.readFileSync(f, "utf8")); c.locale = "pt-br"; fs.writeFileSync(f, JSON.stringify(c));
' "$EARPIECE_CONFIG"

# --- start, capture, button, stop
node "$CLI" status | grep -q '^Server: stopped' && ok "status: stopped" || bad "status before start"
out=$(node "$CLI" start --title "Weekly sync" --with "Maya, Diego" --type standup --record --no-app --no-open 2>&1)
echo "$out" | grep -q 'Meeting started: Weekly sync' && ok "start opens the meeting" || { bad "start opens the meeting"; echo "$out"; }
st=$(curl -s "http://$H/api/state")
echo "$st" | grep -q '"locale":"pt-BR"' && ok "config locale used and normalized (pt-BR)" || bad "config locale not applied: $(echo "$st" | grep -o '"locale":"[^"]*"' | head -1)"
echo "$st" | grep -q '"recordAudio":true' && echo "$out" | grep -q 'will be recorded' && ok "--record turns recording on for this meeting" || bad "--record not applied"

node "$ROOT/server/tools/fake-capture.mjs" "$ROOT/server/fixtures/smoke.jsonl" --speed 4 --port "$EARPIECE_INGEST_PORT" > /dev/null 2>&1 \
  && ok "fixture played over TCP" || bad "fake capture failed"
sleep 2
st=$(node "$CLI" status)
turns=$(echo "$st" | sed -n 's/^Meeting: .* \([0-9][0-9]*\) turns .*/\1/p')
[ "${turns:-0}" -gt 0 ] && ok "status shows $turns turns" || { bad "no turns in status"; echo "$st"; }
c=$(curl -s -o /dev/null -w '%{http_code}' -X POST -H 'Content-Type: application/json' -d '{"button":"recap"}' "http://$H/api/action")
[ "$c" = 200 ] && ok "button request -> $c" || bad "button request -> $c"
sleep 2

menu_id=$(curl -sf "http://$H/api/menu" | node -pe 'JSON.parse(require("fs").readFileSync(0, "utf8")).id')
node "$CLI" stop --if-meeting stale > /dev/null 2>&1
[ $? = 1 ] && ok "stale menu action refused" || bad "stale stop was not rejected"
out=$(node "$CLI" stop --if-meeting "$menu_id" 2>&1)
md=$(echo "$out" | sed -n 's/^Saved: //p')
[ -f "$md" ] && ok "stop saves the transcript" || { bad "stop saves the transcript"; echo "$out"; }
case "$md" in "$EARPIECE_OUTPUT_DIR"/*) ok "transcript is in the calls folder" ;; *) bad "transcript outside the calls folder: $md" ;; esac
[ -f "${md%.md}.jsonl" ] && ok "raw .jsonl next to it" || bad "no .jsonl next to the .md"
grep -q 'Weekly sync' "$md" && ok ".md has the title" || bad ".md has no title"
grep -q 'Maya' "$md" && ok ".md lists the participants" || bad ".md has no participants"
n=$(grep -c '^\*\*\[[0-9][0-9]*:[0-9][0-9]\]' "$md")
[ "$n" -gt 0 ] && ok ".md has $n transcript lines" || bad ".md has no transcript lines"
echo "$out" | grep -q 'Server stopped' && ok "stop stops the server" || bad "stop output: $out"
node "$CLI" status | grep -q '^Server: stopped' && ok "status: stopped after stop" || bad "server still answers after stop"

# --- the headphones menu sends the selected invite over a pipe
export FAKE_CLAUDE_LOG="$TMP/worker-invites.jsonl"
invite='{"title":"Roadmap sync","participants":["Maya","Diego"],"context":"Choose the launch window"}'
printf '%s' "$invite" | node "$CLI" start --invite --no-app --no-open > "$TMP/invite.out" 2>&1 \
  && ok "menu starts from an invitation" || bad "invite start"
grep -q 'Choose the launch window' "$FAKE_CLAUDE_LOG" && ok "AI receives the agenda" || bad "no agenda in AI request"
if printf '%s' "$invite" | node "$CLI" start --invite --no-app --no-open >/dev/null 2>&1; then bad "started over an active call"
else ok "an active call is preserved"; fi
md=$(node "$CLI" stop | sed -n 's/^Saved: //p')
if grep -q 'Roadmap sync' "$md" && grep -q 'Maya' "$md" && ! grep -q 'Choose the launch window' "$md" "${md%.md}.jsonl"; then
  ok "title and participants saved without copying the invitation body"
else bad "wrong invite transcript"; fi
unset FAKE_CLAUDE_LOG

# --- demo goes to the replays folder, never to the calls folder
calls_before=$(ls "$EARPIECE_OUTPUT_DIR" | wc -l)
out=$(node "$CLI" demo --speed 0 --no-open 2>&1)
echo "$out" | grep -q '^Demo: ' && ok "demo starts" || { bad "demo starts"; echo "$out"; }
for _ in $(seq 1 60); do node "$CLI" status | grep -q '^Meeting: none open' && break; sleep 0.5; done
node "$CLI" stop > /dev/null 2>&1
ls "$EARPIECE_REPLAY_OUTPUT_DIR"/*.md > /dev/null 2>&1 && ok "demo transcript in the replays folder" || bad "no demo transcript in the replays folder"
[ "$(ls "$EARPIECE_OUTPUT_DIR" | wc -l)" = "$calls_before" ] && ok "calls folder untouched by the demo" || bad "the demo wrote into the calls folder"

# --- --fixture: a relative path is a file in the folder you run the command from
mkdir -p "$TMP/work"
printf '%s\n' '{"type":"hello","v":2,"mode":"file","locale":"en-US","streams":["them"]}' \
  '{"type":"final","speaker":"them","seg":1,"t0":0.5,"t1":1.5,"text":"Quick status check from a local fixture."}' > "$TMP/work/mine.jsonl"
out=$(cd "$TMP/work" && node "$CLI" demo --fixture mine.jsonl --speed 0 --no-open 2>&1)
echo "$out" | grep -q '^Demo: mine.jsonl' && ok "relative --fixture resolves against the current folder" || { bad "relative --fixture"; echo "$out"; }
for _ in $(seq 1 60); do node "$CLI" status | grep -q '^Meeting: none open' && break; sleep 0.5; done
node "$CLI" stop > /dev/null 2>&1
grep -lq 'local fixture' "$EARPIECE_REPLAY_OUTPUT_DIR"/*.md 2>/dev/null && ok "that fixture was replayed" || bad "the local fixture was not replayed"

summary
