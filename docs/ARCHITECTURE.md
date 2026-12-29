# Architecture

Earpiece is three local pieces that talk over loopback sockets:

```
Earpiece.app (Swift, app/)                server (Node 22, server/)                 panel (server/public/)
 system audio tap -> "them" \                                                       one HTML page, no build
 microphone       -> "me"    > on-device   JSONL over TCP     turns, speakers,      <- SSE + JSON POST ->
 (or audio files, tests)    /  speech  ->  127.0.0.1:4517 ->  question detection,      transcript, cards,
 echo gate, diarization,                                       Claude Code workers,       buttons, chips
 voice embeddings, recording                                   Markdown call files
 SwiftUI windows + WebKit tools (http://127.0.0.1:4518)
```

- `app/`: a menu bar app (no Dock icon). It captures, transcribes and
  separates voices on the Mac, then streams text and labels to the server. It
  also hosts the floating panel, which is just a web view of the server's UI.
- `server/`: plain Node, no dependencies, no build step. It owns the meeting:
  turns, speaker names, the vocabulary, question detection, the AI workers,
  the files on disk and the HTTP API.
- `bin/earpiece`: the launcher. It starts the server in the background (pid
  and log in `~/.earpiece/`), opens the app with `open` (so macOS attributes
  the permissions to the app, not to your terminal), and talks to the server
  over its HTTP API.

The optional `app/Menu/main.swift` helper runs as a per-user LaunchAgent.
It starts only the menu at login. It uses the CLI for capture and saves, and
checks the small `/api/menu` response only when the server PID file exists.
`stop --if-meeting ID` checks the ID both in the CLI and at the stop endpoint.
If the call changed or finalization failed, it leaves the processes alone.

The helper is a signed nested app with its own EventKit permission description.
It refreshes the chosen calendar when opened, after changes or wake, and
every 45 seconds. Before starting, it checks the occurrence and its current
details again. It passes one JSON object through stdin to `start --invite`.
The server accepts an optional `agenda` in `POST /api/meeting/start`.
The worker's opening user message labels invitation text as untrusted.
After a server crash, the saved title and participants survive but the agenda
is not restored. Manual calls and replays do not require calendar permission.

Nothing listens beyond `127.0.0.1`, and no audio ever leaves the Mac. See
[PRIVACY.md](PRIVACY.md) for what goes where.

## The pipeline, end to end

1. **Capture.** System audio comes from a Core Audio process tap (a global
   tap that excludes Earpiece itself), so it hears any call app without a
   bot joining the meeting. The microphone comes from `AVAudioEngine` (with
   an `AVCaptureSession` fallback when the engine delivers nothing). The two
   channels are the first speaker split: the mic is "me", the system audio is
   "them". The tap is rebuilt when the output device or format changes and
   after the Mac wakes.
2. **On-device transcription.** One `SpeechAnalyzer` / `SpeechTranscriber`
   per channel (macOS 26), with volatile and fast results. Volatile results
   become `partial` lines; each segment ends with exactly one `final`, which
   carries word timings.
3. **Echo gate.** Without headphones the speaker leaks into the mic. Each
   ~100 ms mic chunk is correlated with the system audio of the same moment
   at lags from 0 to 500 ms; a chunk that is mostly a delayed copy is sent to
   the recognizer as silence (same length, so the timeline does not move).
   Louder-than-echo speech passes as double talk. A text rule then drops a
   "me" final that repeats a "them" final heard at the same time, and the
   server runs a third check (below). With headphones nothing is dropped.
4. **Diarization and voices.** Inside "them", a streaming diarizer (NVIDIA
   Nemotron 3 via FluidAudio) labels speakers `S1`..`S8` about 0.9 s behind
   the audio. From stretches where exactly one person speaks, a speaker
   embedding model (WeSpeaker) builds one voice vector per cluster, sent
   after 10 s of solo speech and refreshed every 20 s.
5. **Vocabulary check on the audio.** For English "them" finals, a CTC model
   rescores the final's audio against the recognizer vocabulary (names and
   jargon) and respells terms the recognizer missed, behind a precision guard
   (common English words never become a name). The final keeps the
   recognizer's text in `raw` and the changes in `fixes`.
6. **JSONL over TCP** to `127.0.0.1:4517` (protocol below). While the server
   is unreachable, the app retries every second for 30 s and queues finals.
7. **Turns.** The server corrects each final with the vocabulary, assigns a
   speaker from the diarization timeline, and merges finals into turns.
8. **Question detection.** Local rules pick candidate questions or requests
   aimed at the user; a cheap AI gate confirms; the answer is already
   streaming by then (speculative answers).
9. **Workers.** Long-lived Claude Code processes (`claude -p` with
   stream-json input and output) on the user's own Claude plan answer
   automatic questions, button clicks and typed questions.
10. **Cards over SSE.** Answers stream to the panel as cards. The panel is
    plain HTML/CSS/JS served by the server.
11. **Files.** Every closed turn is appended to a Markdown file at once; at
    the end the cards and a final recap are appended.
12. **Post-call pass.** When the call was recorded (off by default), at
    stop an offline diarizer runs over the recording and the `.md` is
    rewritten with better speaker boundaries and names.

## Wire protocol: app -> server

Newline-delimited JSON, UTF-8, one object per line. Times (`t0`, `t1`, `t`)
are seconds since capture start, on one clock for both channels.

| Line | Meaning |
|---|---|
| `{"type":"hello","v":2,"mode":"live\|file","locale":"en-US","streams":["me","them"],"features":[...]}` | Sent on every (re)connection. `features` may list `spk`, `voice`, `vocabfix`, `words`, `rec`, `echo`. |
| `{"type":"partial","speaker":"me\|them","seg":12,"t0":31.2,"t1":33.0,"text":"..."}` | Live text, display only. |
| `{"type":"final","speaker":"them","seg":12,"t0":31.2,"t1":34.8,"text":"...","words":[[31.2,31.5,"So"],...],"raw":"...","fixes":[{"from":"Myah","to":"Maya","via":"ctc"}]}` | Closes segment `seg`. Never changes once sent. `raw`/`fixes` only when the vocabulary check changed the text (`from` = what the recognizer heard, `to` = the vocabulary term). `"text":""` (with `"dropped":"echo"` when the echo rule removed it) only closes a segment. |
| `{"type":"level","speaker":"them","rms":0.04,"t":33.5}` | RMS of 0.5 s windows, about 2 per second per stream. |
| `{"type":"spk","speaker":"them","t0":31.1,"t1":34.9,"spk":"S2","conf":0.93,"src":"diar\|post"}` | A closed piece of one speaker's run (at most ~0.72 s each while live). |
| `{"type":"voice","speaker":"them","spk":"S2","dur":10.4,"model":"wespeaker","emb":[...]}` | Voice vector of a cluster (256 floats). |
| `{"type":"status","level":"info\|warn\|error","code":"...","message":"..."}` | See codes below. |
| `{"type":"bye"}` | The capture is ending. |

Per channel, `seg` counts 1, 2, 3... with no gaps, partials come before
exactly one final, and a final's `t0` is never before the previous final's
`t1`. Finals use word-level times (start of the first word, end of the
last), so the pause between finals is real silence and can close a turn.

Status codes: `ready`, `asset_download` (a speech model is being
downloaded), `mic_denied`, `mic_fallback`, `them_silent` (system audio has
delivered only digital silence for 30 s while the mic hears something: almost
always the missing System Audio permission), `them_ok`, `tap_rebuilt`,
`locale`, `diar_ready`, `diar_unavailable`, `vocabfix_ready`,
`vocabfix_unavailable`, `rec_started` (`message` carries `offset=12.34`: the
recording's t = 0 on the capture clock), `rec_error`, `echo_gate`, `error`.
Everything except `error` is informational: a missing permission or model
never stops the other stream.

Server -> app, on the same socket: `{"type":"stop"}`,
`{"type":"set_locale","locale":"pt-BR"}`, `{"type":"vocab_reload"}` (re-read
the recognizer vocabulary file), `{"type":"record","base":"/abs/path/base"}`
(write `<base>.them.m4a` and `<base>.me.m4a`).

The server validates every line. A bad line is logged and skipped and the
connection stays up; bad `words` are dropped but the final is kept. A new
connection replaces the previous one. An HTTP request sent to the ingest port
(what a web page could do with `fetch`) is refused.

## The app in a little more detail

- **16 kHz side path.** Every audio buffer is also converted to 16 kHz mono
  on the stream's own queue. It feeds the diarizer, the echo gate, the
  vocabulary check and the recorder; the recognizer path is untouched.
- **Models.** The FluidAudio models (diarizer, voice embeddings, CTC, offline
  diarizer) live in `~/Library/Application Support/FluidAudio/Models/` and are
  downloaded on first use. The first launch of a new build compiles them for
  Core ML (tens of seconds); nothing waits for that.
- **Recording.** On the server's `record` command (live captures only), both
  channels are written as AAC mono 16 kHz, about 15 MB per hour each, sharing
  t = 0. Capture gaps are filled with silence, so file time = capture time
  minus the offset.
- **Native displays.** Three SwiftUI views in nonactivating panels share
  one MeetingDisplay. A single GET /api/events?snapshot=1 connection sends
  the initial state before live updates. POST /api/meeting/note requires the
  active meeting ID. User notes survive recovery and final speaker relabeling.
  Tools and history opens the WebKit UI on demand. All windows default to
  sharingType .none unless launched with `--share-panel`.
- **File mode** (`--file-them a.wav [--file-me b.wav] --stdout`) runs the same
  recognizer path on audio files with no permission at all; tests use it.
- **`--post-diar <audio>`** runs the offline diarizer on a recording, prints
  `spk` and `voice` lines with `src:"post"`, and exits. The server uses it
  for the post-call pass.

## The server in a little more detail

### Turns and speakers

- Same-speaker finals merge into a turn. A turn closes after a pause
  (`turns.pauseMs`, 1.2 s of audio time between finals, or of wall time with
  no newer partial), when the other channel speaks after it, or when a "them"
  final comes from a different diarized speaker.
- A "them" final that crosses a speaker change is split at the change using
  its word times, if each side keeps at least 1 s or 3 words. Labels that
  arrive late re-label the open turn and recently closed ones (the panel gets
  the turn again with `update: true`).
- Clusters show as a name when known, else `Them 1`, `Them 2` (order of first
  appearance). A call without diarization looks exactly like two channels:
  `Me` and `Them`.
- **Voice bank.** Each voice vector is compared (cosine) with the bank in
  `~/.earpiece/voices.json`: a match needs similarity >= 0.50 and a margin of
  0.10 over the second best. The bank learns only from a name the user
  confirmed with a click, from at least 3 s of speech; never from replays,
  and a "them" voice is never named as the user. Vocatives ("thanks, Maya")
  only suggest a name in the panel.
- **Echo by text.** A "me" final that overlaps "them" speech in time and
  shares at least half its words with what "them" said then is dropped from
  the turns, the `.md` and the AI (it stays in the `.jsonl` as `echo_text`).
  While a "them" partial is still open, the "me" final waits up to 3 s for
  the matching text. In tests with a video playing on the speakers, this
  removed most of the leaked lines and none of the user's own.

### Vocabulary

One editable source, `~/.earpiece/vocab.json` (seeded from
`server/vocab.example.json`): terms with their kind, spoken forms, known
mishearings, a context line and a rule. From it the server derives:

- a **text corrector** that runs on every final and partial before turns,
  detection, files and prompts. Whole words only; a mishearing that is a
  common English word is swapped only with evidence (a vocative or a "person
  slot" plus a work word nearby for people, the term's own neighbor words
  for other terms). Well under 1 ms per final, no AI.
- the **recognizer list** (`~/.earpiece/vocab.txt`) the app checks the audio
  against;
- the **names** question detection looks for;
- a **vocabulary block** in the AI system prompts.

The server watches the file. An edit applies within about a second: the
corrector and names swap at once, running workers get only the changed lines
in front of their next request, and a connected app gets `vocab_reload` when
its list changed. `POST /api/vocab/fix` (the panel's "fix this word") adds a
mishearing. At the end of a call, unknown proper nouns and acronyms said 2+
times go to `~/.earpiece/vocab-candidates.md` for review; nothing enters the
vocabulary on its own.

### Question detection and automatic answers

- **Rules first** (`lib/detect.js`): question marks, interrogative openings,
  requests, "you/your", the user's name. They read the end of the turn (the
  last final plus a few before it, up to 4 sentences / 30 words). Questions
  aimed at someone else by name, repeats (token overlap >= 0.6 within 10 min)
  and plain statements never reach the AI.
- **Speculative answer.** As soon as a "them" final looks like a candidate and
  the speaker is quiet (level lines past the end of the final), the fast
  worker starts the answer, hidden. In parallel the **gate** worker answers
  one question: is this aimed at the user? The card appears when the gate
  says yes (or the user was addressed by name) and the speaker has not gone
  on. If the speaker continues with a different question, the hidden answer is
  dropped and the new one starts. A gate "no" discards it unseen.
- **Stuck user.** If the user answers a candidate question only with short
  hesitations ("um", "let me think") and then goes quiet for 4 s, the answer
  is offered without the gate.
- **Limits.** One automatic answer at a time (a second candidate waits and is
  rechecked when the first ends); at least `auto.minGapMs` between automatic
  answers; a 5 s hold after any click; at most 6 speculative starts per
  minute; automatic help pauses when plan usage passes 92%. The AI is
  triggered by events only, never by a short timer.
- An automatic answer starts with `Q: <the question as understood>`, which
  becomes the card's header; an answer of just `...` means "nothing useful to
  say" and is never shown.

### Claude Code workers

- Four long-lived `claude -p --input-format stream-json --output-format
  stream-json` processes per meeting: `fast-1` and `fast-2` (a small fast
  model, no tools), `deep` (a larger model with read-only `Read`, `Grep`,
  `Glob` limited to the user's notes folder by a `Read(//<notes>/**)` allow
  rule in `dontAsk` mode, run from inside that folder, a few turns at most;
  no tools when no notes folder is set) and `gate` (tiny
  prompt, yes/no). Model ids come from the config. All are started and
  primed when the meeting opens, so the first answer does not pay start-up
  time.
- **Your plan, not an API key.** The child environment is built from an
  allowlist (no `ANTHROPIC_*` variables), and a worker whose init reports an
  API key source is killed. If Claude Code is logged out, the server says so
  once (panel, `earpiece status`, `earpiece start`) instead of showing the
  CLI's error as an answer.
- **System prompt** = `server/prompts/system.md` + the user's profile + a
  digest of the notes folder (newest files first, capped at
  `notes.maxTokens`) + the vocabulary block. Static content comes first so the
  prompt cache holds across requests.
- **Each request** carries only the transcript since that worker's previous
  request (plus the line still being spoken, marked as such), cards other
  workers produced meanwhile, vocabulary or speaker-name changes, then the
  task.
- **A click always wins.** A manual request interrupts an in-flight automatic
  answer (the same `interrupt` control message the Claude Agent SDK sends) and
  goes to the idle sibling in the fast pool, so the new card starts at once.
- **Long calls.** Past `llm.compact.atLines` transcript lines, older lines are
  folded into a running summary and a fresh worker is primed with the summary
  plus the last `keep` lines; a worker past `llm.replaceAtTokens` of context
  is replaced the same way. A worker that dies is respawned.
- **Buttons are data.** Each file in `server/prompts/buttons/*.md` has front
  matter (`id`, `label`, `hotkey`, `lane: fast|deep`, `order`) and a prompt
  that may use `{{selection}}`, `{{input}}` and `{{question}}`. A new button is
  a new file and a panel reload.

### HTTP API and panel

The server listens on `127.0.0.1:4518`. It accepts only `Host:
127.0.0.1:<port>` or `localhost:<port>` (DNS rebinding), refuses requests
from other origins, and takes only `application/json` POST bodies (so a web
page cannot send a "simple" cross-site request). See
[SECURITY.md](../SECURITY.md).

| Endpoint | |
|---|---|
| `GET /` | the panel |
| `GET /api/menu` | App, meeting ID, closing, elapsed seconds, turn count, capture connection and replay state |
| `GET /api/state` | snapshot: meeting, capture, AI, usage, buttons |
| `GET /api/events` | SSE: `transcript.partial`, `transcript.turn`, `card.start`, `card.delta`, `card.done`, `chips`, `status`, `usage`, `meeting`, `speakers` |
| `POST /api/action {button, selection?, input?}` | run a button |
| `POST /api/ask {text, lane?}` | a typed question (fast or deep lane) |
| `POST /api/auto {mode}` | `off`, `questions`, `proactive` |
| `POST /api/locale {locale}` | recognizer language, a language-region tag normalized like `pt-br` -> `pt-BR` (forwarded to the app) |
| `POST /api/meeting/start {title?, participants?, type?, record?}` / `POST /api/meeting/stop {recap?}` | meeting lifecycle (`record: true` records this one call) |
| `POST /api/replay {path, speed}` | feed a saved `.jsonl` of protocol lines as if live (demo, tests) |
| `GET /api/vocab`, `POST /api/vocab/reload`, `POST /api/vocab/fix {heard, term}` | vocabulary |
| `GET /api/speakers`, `POST /api/speaker/name {spk, who}`, `POST /api/voices/forget {who}` | speakers and the voice bank (names and seconds only, never vectors) |
| `POST /api/open-settings {pane}`, `POST /api/shutdown` | helpers for the panel and the CLI |

The panel makes no external requests (strict Content-Security-Policy, no CDN
fonts or scripts).

## Files

Each meeting becomes two files in the calls folder (`~/Documents/Earpiece/`
by default):

- `YYYY-MM-DD-HHMM-<slug>.md`: a header (date, start time, title,
  participants, type, language), then one line per closed turn
  (`**[mm:ss] Maya:** ...`), appended as the call goes. At stop the header and
  transcript are rewritten with the final speaker names, then an `## Earpiece`
  section is appended with the cards and a final recap.
- `YYYY-MM-DD-HHMM-<slug>.jsonl`: everything raw, one JSON per line: finals
  (with `raw` and `fixes` when corrected), turns, cards (including discarded
  hidden ones), speaker labels, voice matches (without vectors), status.

Both are written as the call goes, so a crash loses nothing already said. If
the server dies mid-call and comes back within `resumeWindowSec` (5 min), the
same files continue and the panel marks the meeting as resumed. After that,
the old `.md` gets its cards from the `.jsonl`, without a recap.

Replays and the demo write to `~/.earpiece/replays/`, never to the calls
folder.

## Post-call pass

When recording is on (`record.enabled`, or `earpiece start --record` for
one meeting), the server asks the app to record both channels of a live call
into `~/.earpiece/audio/`. Without a recording the pass is skipped and the
live names stay. At stop, in parallel with the final recap, it runs the
app's `--post-diar` on the "them" recording (killed after `post.timeoutMs`).
Post clusters are named from the live clusters they overlap (click-confirmed
names first), then the voice bank, then live voice matches. Every "them" turn
is re-split by the offline timeline and the `.md` is rewritten. If the pass
fails or times out, the live names stay. Recordings are never deleted by
Earpiece.

## Testing

- `cd server && node --test test/*.test.mjs`: server unit and integration
  tests, using `server/tools/fake-claude.mjs` (speaks the stream-json protocol)
  instead of the real CLI.
- `test/e2e.sh`: the CLI end to end (setup, start, a fixture over TCP, a button,
  stop, demo) in a temp dir.
- `test/security.sh`: probes the HTTP and ingest ports the way a malicious web
  page or local process would.
- `server/tools/fake-capture.mjs` plays a fixture over TCP like the app;
  `server/tools/drive.mjs` drives a server and prints latency numbers.
- `cd app && swift build -c release`, then the binary in file mode
  (`--stdout --no-panel --file-them some.wav`) for the capture side.
