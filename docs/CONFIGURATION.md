# Configuration

Earpiece works with no configuration at all. To make the AI useful, tell it
who you are:

```bash
earpiece setup                      # asks a few questions
earpiece setup --name "Jordan Lee" --about "Engineering manager, mobile team at a logistics startup" \
               --assist-language Portuguese --notes ~/notes
```

## Where settings live

| File | What |
|---|---|
| `server/config.json` | The defaults. Do not edit it: updates replace it. |
| `~/.earpiece/config.json` | Your overrides, deep-merged over the defaults (objects merge key by key, arrays and values replace). `earpiece setup` writes it with mode 600. Only put in it what you change. |
| `~/.earpiece/vocab.json` | Names and jargon of your calls (see [Vocabulary](#vocabulary)). |

Then environment variables win over both. They exist so tests and scripts
never touch your real folders:

| Variable | Overrides |
|---|---|
| `EARPIECE_CONFIG` | path of the user config file (it must exist when set) |
| `EARPIECE_STATE_DIR` | `stateDir`; paths under `~/.earpiece` move with it |
| `EARPIECE_OUTPUT_DIR` | `outputDir` |
| `EARPIECE_REPLAY_OUTPUT_DIR` | `replayOutputDir` |
| `EARPIECE_HTTP_PORT`, `EARPIECE_INGEST_PORT` | `httpPort`, `ingestPort` |
| `EARPIECE_VOCAB` | `vocab.source` (and skips seeding it) |
| `EARPIECE_VOICES` | `voices.path` |
| `EARPIECE_RECORD_DIR` | `record.dir` |
| `EARPIECE_CLAUDE_BIN` | `llm.claudeBin` |
| `EARPIECE_AUTO` | `auto.mode` |
| `EARPIECE_POST_CMD` | `post.cmd` (a JSON array) |

Changes to the config apply at the next `earpiece start` (`earpiece stop`
first if it is running). The vocabulary file is the exception: it reloads
within about a second.

Example `~/.earpiece/config.json`:

```json
{
  "profile": {
    "name": "Jordan Lee",
    "about": "Engineering manager for the mobile team. Reports to Priya. Ships weekly.",
    "assistLanguage": "Portuguese"
  },
  "notes": { "root": "~/notes", "dirs": ["work"] },
  "auto": { "mode": "proactive" }
}
```

## Keys

Paths accept `~`. Durations are in milliseconds (`...Ms`) or seconds
(`...Sec`).

### General

| Key | Default | Meaning |
|---|---|---|
| `host` | `"127.0.0.1"` | Address both ports bind to. Only `127.0.0.1` is accepted (the ingest port has no authentication); any other value stops the server at start. |
| `ingestPort` | `4517` | TCP port the app streams JSONL to. |
| `httpPort` | `4518` | Panel and HTTP API. |
| `stateDir` | `"~/.earpiece"` | Logs, pid, vocabulary, voice bank, recordings, replays. |
| `outputDir` | `"~/Documents/Earpiece"` | Where each call's `.md` and `.jsonl` go. |
| `replayOutputDir` | `"~/.earpiece/replays"` | Where the demo and replays write (never `outputDir`). |
| `timezone` | `null` | Time zone for file names and headers; `null` = the system's. |
| `resumeWindowSec` | `300` | After a server crash, a capture that reconnects within this window continues the same files. |
| `locale` | `"en-US"` | Default recognizer language (`earpiece start --locale` changes it per call). |
| `answerStyle` | `"script"` | Automatic answers and the Answer button: `script` (sentences to say), `bullets`, or `both`. |

### `profile`: who the AI is helping

| Key | Default | Meaning |
|---|---|---|
| `profile.name` | `""` | Your name as people say it ("Jordan Lee"). Used to spot questions aimed at you and to label you in files. Empty = "the user". |
| `profile.about` | `""` | Free text for the AI: role, company, team, projects, what to keep in mind, how you like to sound. |
| `profile.assistLanguage` | `null` | A second language (e.g. `"Portuguese"`). When set, answer cards may end with one short line in it, prefixed by its 2-letter code (`PT: ...`), with the why or a caveat. `null` = off. |
| `profile.recapLanguage` | `"English"` | Language of the final recap. |

### `notes`: your own notes the AI may read

| Key | Default | Meaning |
|---|---|---|
| `notes.root` | `null` | A folder of your Markdown notes. `null` = no notes: the AI only knows the call and your profile. |
| `notes.files` | `[]` | Files under the root to include (e.g. `["README.md"]`). |
| `notes.dirs` | `[]` | Folders under the root whose `*.md` files are included, recursively (`["."]` = everything; `earpiece setup --notes` writes that). |
| `notes.maxTokens` | `40000` | Cap for the notes digest in the system prompt. Newest files win when it is hit. |
| `notes.bytesPerToken` | `2.15` | Estimate used for that cap. |

The digest goes into the fast and deep workers' system prompt. The deep
worker can also open any file under `notes.root` with read-only tools, and
nothing outside it: Claude Code gets a single allow rule for that folder
(`Read(//<notes.root>/**)`, which also covers `Grep` and `Glob`) in `dontAsk`
mode, so any other read is refused, and the deep worker runs inside the folder.

### `turns`

| Key | Default | Meaning |
|---|---|---|
| `turns.pauseMs` | `1200` | Silence that closes a turn. |
| `turns.partialHoldMs` | `3000` | How long a still-updating partial can hold a turn open past the pause. |
| `turns.splitMinSec` | `1` | A final that crosses a speaker change is split only if each side has this many seconds... |
| `turns.splitMinWords` | `3` | ...or this many words. |

### `echoText`: echo removal by text (no headphones)

| Key | Default | Meaning |
|---|---|---|
| `echoText.enabled` | `true` | Drop "me" finals that repeat what "them" said at the same time. |
| `echoText.holdMs` | `3000` | How long a "me" final waits for the matching "them" text while "them" is still mid-sentence. |
| `echoText.padSec` | `1` | Time tolerance for the overlap. |
| `echoText.minOverlap` | `0.5` | Share of the "me" words that must appear in the "them" text. |

### `auto`: automatic help

| Key | Default | Meaning |
|---|---|---|
| `auto.mode` | `"questions"` | `off` (buttons only), `questions` (answer questions aimed at you), `proactive` (also suggestion chips). Also switchable in the panel. |
| `auto.minGapMs` | `8000` | Minimum time between automatic answers. |
| `auto.gate` | `true` | Confirm each candidate question with the gate worker before showing the answer. |
| `auto.dedupeWindowMs` | `600000` | A question repeated within this window is not answered again... |
| `auto.dedupeJaccard` | `0.6` | ...when its word overlap with the earlier one is at least this. |
| `auto.proactiveEveryTurns` | `6` | Proactive mode: chips every N closed turns... |
| `auto.proactiveMinGapMs` | `45000` | ...and at most this often. |
| `auto.pauseAtUtilization` | `0.92` | Automatic help pauses when plan usage passes this share (buttons keep working). |
| `auto.manualHoldMs` | `5000` | After a click or a typed question, automatic answers wait this long. |
| `auto.speculative.enabled` | `true` | Start the answer as soon as the question's final arrives and the speaker is quiet, hidden until confirmed. |
| `auto.speculative.maxPerMinute` | `6` | Cap on speculative starts. |
| `auto.speculative.settleMs` | `80` | Wait after a final before deciding (the next partial often arrives right behind it). |
| `auto.speculative.quietSec` | `0.35` | Audio levels must reach this far past the end of the final... |
| `auto.speculative.tailSec` | `0.3` | ...with no loud window starting this long or more after it... |
| `auto.speculative.quietRms` | `0.004` | ...where loud means an RMS above this. |
| `auto.speculative.quietMs` | `600` | Without timed levels (replays, older captures): wall time with no loud level. |
| `auto.window.minSentences` | `4` | The decision reads the end of the turn: the last final plus earlier ones until it holds this many sentences... |
| `auto.window.minWords` | `30` | ...and this many words... |
| `auto.window.maxParts` | `3` | ...using at most this many finals. |
| `auto.stuck.enabled` | `true` | Offer the answer, without the gate, when you only hesitate after a question. |
| `auto.stuck.maxChars` | `24` | A final this short counts as a hesitation... |
| `auto.stuck.maxWords` | `8` | ...as does a filler phrase ("um", "let me think") of up to this many words. |
| `auto.stuck.minShort` | `1` | Hesitations needed. |
| `auto.stuck.silenceMs` | `4000` | Silence after the hesitation before the answer is offered. |
| `auto.stuck.windowMs` | `25000` | The rule applies only this long after the question. |

### `vocab`

| Key | Default | Meaning |
|---|---|---|
| `vocab.source` | `"~/.earpiece/vocab.json"` | The vocabulary you edit. Created from `server/vocab.example.json` on first run. |
| `vocab.base` | `"vocab.base.txt"` | Generic technical terms shipped with the server (relative to `server/`), merged in. |
| `vocab.file` | `"~/.earpiece/vocab.txt"` | Generated recognizer list the app reads. |
| `vocab.candidates` | `"~/.earpiece/vocab-candidates.md"` | Unknown names and acronyms heard 2+ times in a call, for you to review. |
| `vocab.minSim` | `1` | Phonetic match needed to fix an unknown capitalized word into a person's name (1 = identical sound key; lower values produced wrong swaps in tests). |
| `vocab.watchMs` | `1000` | How often the file is checked for changes. |

### `llm`: Claude Code workers

| Key | Default | Meaning |
|---|---|---|
| `llm.claudeBin` | `null` | Path to `claude`. `null` = `claude` on `PATH`, then `/opt/homebrew/bin`, `/usr/local/bin`, `~/.local/bin`, `~/.claude/local`. |
| `llm.cwd` | `null` | Working folder of the workers without tools. `null` = `notes.root`, else the state dir. A worker with tools always runs in `notes.root`. |
| `llm.fast.model` | `"claude-haiku-5-5"` | Model of the fast lane (automatic answers, most buttons, chips). |
| `llm.fast.effort` | `"low"` | Reasoning effort passed to Claude Code. |
| `llm.fast.pool` | `2` | Fast workers; two let a click start at once while another answer is cancelled. |
| `llm.deep.model` | `"claude-sonnet-5-5"` | Model of the deep lane (Context, Go deeper, Cmd+Enter questions). |
| `llm.deep.effort` | `"low"` | |
| `llm.deep.tools` | `"Read,Grep,Glob"` | Read-only tools, limited to `notes.root` (none without notes). Other tool names are ignored. |
| `llm.deep.maxTurns` | `4` | Tool round trips per deep answer. |
| `llm.gate.model` | `"claude-haiku-5-5"` | The yes/no "is this aimed at the user?" check. |
| `llm.gate.effort` | `"low"` | |
| `llm.replaceAtTokens` | `100000` | A worker past this context is replaced by a fresh one primed with a summary. |
| `llm.requestTimeoutMs` | `90000` | A request with no result after this is abandoned. |
| `llm.recapTimeoutMs` | `90000` | Time allowed for the final recap at stop. |
| `llm.shutdownRecapTimeoutMs` | `20000` | Same, when the server is being shut down (SIGTERM). |
| `llm.compact.enabled` | `true` | Fold old transcript lines into a running summary on long calls... |
| `llm.compact.atLines` | `100` | ...once a worker carries this many lines... |
| `llm.compact.keep` | `30` | ...keeping this many recent lines verbatim. |

### `speakers` and `voices`

| Key | Default | Meaning |
|---|---|---|
| `speakers.relabelSec` | `60` | A late speaker label re-labels turns closed within this window. |
| `speakers.voteExpireSec` | `90` | How long a vocative hint ("thanks, Maya") stays as a suggestion. |
| `voices.path` | `"~/.earpiece/voices.json"` | The voice bank (mode 600, refused inside `notes.root`). |
| `voices.minSim` | `0.5` | Cosine similarity needed to recognize a saved voice... |
| `voices.minMargin` | `0.1` | ...with this margin over the second best. |
| `voices.minLearnSec` | `3` | Seconds of speech needed before a click-confirmed name is learned. |
| `voices.learnInReplay` | `false` | Learn voices from replays (tests only). |

### `record` and `post`: recording and the post-call pass

| Key | Default | Meaning |
|---|---|---|
| `record.enabled` | `false` | Record both channels of every live call (AAC, ~15 MB per hour per channel). Needed for the post-call pass. Off by default: `earpiece start --record` records one meeting only. |
| `record.dir` | `"~/.earpiece/audio"` | Where recordings go. Earpiece never deletes them. |
| `post.enabled` | `true` | At stop, re-run speaker separation on the recording and rewrite the `.md`. Without a recording it is skipped and the live speaker labels stay. |
| `post.cmd` | `null` | Command for the pass as an array, `{audio}` replaced by the file. `null` = the app's `--post-diar`. |
| `post.timeoutMs` | `120000` | The pass is killed after this; the live names stay. |

## Vocabulary

The recognizer gets names wrong ("Maya" heard as "Myah"). One file fixes it
everywhere: `~/.earpiece/vocab.json`. The server corrects the text before
saving it and before the AI reads it, the app checks the audio against it,
and the AI gets the list of who is who.

```json
{"terms": [
  {"term": "Maya Chen", "kind": "person", "spoken": ["Maya"], "heard": ["Myah"], "context": "PM for the mobile app", "rule": "context"},
  {"term": "GraphQL", "kind": "technical", "heard": ["graph QL"], "rule": "always"}
]}
```

- `term`: the right spelling. `kind`: `person`, `product`, `technical`,
  `company` or `acronym`.
- `spoken`: how people say it (a first name, a short form).
- `heard`: how the recognizer gets it wrong. This is the field you will edit
  most; the panel's "fix this word" adds to it.
- `context`: one line for the AI.
- `rule`: when a heard form is swapped. `context` (default) needs evidence
  nearby; `always` swaps without it (except common English words); `never`
  only tells the AI.
- Optional: `near` (words that prove this term is meant; required to swap a
  heard form that is a common English word, like "test flight"), `avoid`
  (words that forbid the swap), `"active": false` (off without deleting),
  `audio: true|false` (force the term into or out of the app's audio check).
  The `_readme` at the top of the file repeats this.

Edits apply within about a second, no restart. The file must stay valid
JSON: if it does not parse, the last good version stays in use and the panel
says so.

## Buttons

Each button is a file in `server/prompts/buttons/`:

```markdown
---
id: email
label: Follow-up email
hotkey: 9
lane: fast
order: 9
---
Draft a short follow-up email about this meeting.
Focus on: {{selection}} {{input}}
```

`lane: fast` or `deep` (deep can read your notes). `{{selection}}` is the
transcript text you selected, `{{input}}` what is in the text box,
`{{question}}` the last question detected for you. Reload the panel to see
it.
