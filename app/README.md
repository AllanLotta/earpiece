# Earpiece app (macOS)

The native half of Earpiece. A menu bar app that listens to both sides of a call,
transcribes them on this Mac and streams the result to the Earpiece server, which
runs the AI and serves the panel.

- **"me"**: the default microphone (AVAudioEngine, with an AVCaptureSession fallback).
- **"them"**: system audio, through a Core Audio process tap. It works with any call
  app and nothing joins the meeting.
- **Speech to text**: Apple's on-device SpeechAnalyzer / SpeechTranscriber, with
  partial and final results and word timings.
- **Who is speaking**: live diarization of "them" (Nemotron 3 via FluidAudio) plus
  voice embeddings (WeSpeaker), so the server can put names on speakers.
- **Vocabulary check**: English "them" finals are rescored on the audio against your
  vocabulary file (CTC 110M via FluidAudio), so names and jargon come out right. A
  precision guard keeps common English words from being swapped for terms.
- **Echo handling**: without headphones, the microphone also picks up the other side
  from your speakers. An echo gate silences those stretches before recognition, and
  a text rule drops "me" finals that repeat what "them" just said.
- **Recording** (optional): both streams as AAC files on a shared timeline.
- **UI**: a floating panel (a web view on the server's page), an "island" around the
  notch that shows who is talking and opens with the answer when the AI writes one,
  and a menu bar item with the state and shortcuts to the privacy settings.

Output is JSONL over TCP to `127.0.0.1:4517` (or stdout). The app keeps no
transcript of its own: the server writes the call notes.

Normally you never start the app by hand: `earpiece start` does it with the right
options. The options below are for development and tests.

## Requirements

- macOS 26 or later (SpeechAnalyzer), Apple silicon recommended.
- Xcode 26 / Swift 6.1 or later to build.
- A few hundred MB of disk for models, downloaded on first use: Apple's speech
  model for each language, and FluidAudio's diarization (~190 MB), voice and CTC
  (~114 MB) models, stored in `~/Library/Application Support/FluidAudio/Models`.

## Build

```sh
./build.sh            # release build + build/Earpiece.app (ad-hoc signed)
./build.sh --clean    # same, from scratch
swift build -c release   # binary only: .build/release/Earpiece
```

`build.sh` copies `Info.plist` and `Resources/common-en.txt` into the bundle and
signs it.

- **Signing**: ad-hoc by default. Each rebuild changes the code hash, so macOS may
  ask for the permissions again. To sign with a Developer ID and the hardened
  runtime (needed for notarization), set the identity:
  `EARPIECE_SIGN_ID="Developer ID Application: Jordan Lee (TEAMID)" ./build.sh`.
  The hardened runtime build uses `Earpiece.entitlements` (microphone access).
- **Version**: if the repository has a `VERSION` file at its root, its content
  becomes `CFBundleShortVersionString`; otherwise the value in `Info.plist` is used.

The bundle identifier is `io.github.allanlotta.earpiece`.

## Permissions

| Permission | Why | Where to allow it |
|---|---|---|
| Microphone | your side of the call | System Settings > Privacy & Security > Microphone |
| System Audio Recording | the other side of the call | System Settings > Privacy & Security > Screen & System Audio Recording > System Audio Recording Only |

Without the system audio permission, the tap still starts but delivers silence. The
app notices this (only digital silence on "them" while the microphone has signal) and
reports `them_silent` instead of failing quietly. `Earpiece --selftest` checks both
streams in 10 seconds: it plays a short sound three times and prints a verdict.

File mode (`--file-them` / `--file-me`) and `--post-diar` need no permission.

## Privacy of the panel

The panel, the island and the menu bar icon are excluded from screen sharing,
recordings and screenshots by default, so they stay a private view for you.
`--share-panel` includes them (useful for demos and screenshots).

## Command-line options

```
usage: Earpiece [options]
  --connect HOST:PORT   send JSONL over TCP (default 127.0.0.1:4517)
  --stdout              print JSONL to stdout instead of TCP
  --locale ID           en-US (default) | pt-BR | any SpeechTranscriber locale
  --file-them PATH      transcribe this file as "them" (file mode, no live capture)
  --file-me PATH        transcribe this file as "me" (file mode)
  --speed X             file pacing: 1.0 = real time (default), 0 = as fast as possible
  --no-panel            do not open the floating panel (nor the island)
  --no-island           no live island around the notch at the top of the screen
  --share-panel         show the panel, the island and the menu bar icon in screen
                        sharing, recordings and screenshots (default: excluded)
  --panel-url URL       panel page (default http://127.0.0.1:4518)
  --selftest            live capture for 10 s, print levels and a verdict, exit
  --vocab PATH          recognizer vocabulary: one term or name per line (both streams;
                        re-read on set_locale). Optional 2nd column after a TAB: heard
                        forms "a|b". English "them" finals get a vocabulary check on the
                        audio (CTC 110M); vocab_reload re-reads the file for it
  --no-vocab-fix        keep Apple's text as is (no CTC check)
  --no-diar             no live diarization ("spk") and no voice embeddings ("voice")
  --no-echo-gate        feed the microphone to the recognizer even when it is only
                        the loudspeaker leaking back
  --record BASE         record BASE.them.m4a and BASE.me.m4a (AAC mono 16 kHz) from
                        the start; BASE is an absolute path without extension
  --post-diar AUDIO     post-call mode: offline diarization (community-1) of AUDIO,
                        prints "spk" (src "post") and "voice" lines, then "bye"
  --commands-stdin      read server commands (JSONL) from stdin (tests, with --stdout)
  --wait-models         file mode: start the files once the models are loaded (tests)
  --no-echo-dedupe      keep "me" finals that repeat a recent "them" final
  --silent-window S     seconds of digital silence on "them" (from start or a tap
                        rebuild, mic active) before them_silent (default 30)
  --debug-watchdog      run the them_silent watchdog in file mode too (tests)
  --debug-wall          add "wall" (s since capture start) to partial/final lines
  --help
exit codes: 0 ok, 1 runtime error, 2 bad arguments, 3 server unreachable for 30 s
```

Examples:

```sh
# Transcribe a recording as "them", as fast as possible, JSONL on stdout
.build/release/Earpiece --stdout --no-panel --file-them call.wav --speed 0

# Live capture against a server on another port, Brazilian Portuguese
build/Earpiece.app/Contents/MacOS/Earpiece --connect 127.0.0.1:5517 --locale pt-BR
```

Human-readable logs go to stderr (prefixed `earpiece:`); stdout is reserved for JSONL.

## Protocol in short

App -> server, one JSON object per line: `hello` (version, mode, locale, streams,
`features`), `partial` / `final` (per speaker and segment, with times on the capture
timeline; finals carry `words`, and `raw` + `fixes` when the vocabulary check changed
something), `level`, `spk` and `voice` (diarization), `status` (`level`, `code`,
`message`), and `bye` at the end. `hello` is sent again on every reconnection.

Server -> app: `stop`, `set_locale`, `vocab_reload`, `record`.

The app retries the connection every second and exits with code 3 after 30 s
without a server. Partials and levels are dropped while disconnected; everything
else is queued and delivered on reconnect.

## Debug environment variables

| Variable | Effect |
|---|---|
| `EARPIECE_DEBUG_STATS=1` | every 10 s, log memory, CPU time and the diarizer's backlog to stderr |
| `EARPIECE_DEBUG_RUNS=1` | log every recognizer result with its timed runs |
| `EARPIECE_DEBUG_ECHO=1` | log each echo gate decision (correlation, levels, verdict) |
| `EARPIECE_DEBUG_FAIL=diar,voice,vocab` | make those model loads fail, to test that the app degrades (`*_unavailable` status) and keeps going |

## Source map

| File | What it does |
|---|---|
| `main.swift`, `Options.swift` | entry point, command-line parsing |
| `Controller.swift` | wires everything; start, locale switch, commands, shutdown |
| `SystemTap.swift`, `MicCapture.swift`, `FileSource.swift` | audio sources |
| `Transcriber.swift` | SpeechAnalyzer sessions, batching, timestamps, echo-gated feed |
| `Coordinator.swift` | segments, partial/final messages, echo text rule, silence watchdog |
| `Audio16k.swift` | 16 kHz side path and ring buffers |
| `EchoGate.swift` | microphone echo detection by cross-correlation |
| `Diarizer.swift`, `PostDiar.swift` | live and post-call diarization, voice embeddings |
| `VocabFix.swift` | vocabulary check and its precision guard |
| `Recorder.swift` | optional call recording |
| `Output.swift`, `Support.swift` | TCP / stdout sinks, server commands, JSON writer |
| `Panel.swift`, `Island.swift`, `StatusMenu.swift` | UI |
| `SelfTest.swift` | `--selftest` |

## Credits

- [FluidAudio](https://github.com/FluidInference/FluidAudio) (Apache 2.0), pinned in
  `Package.swift`, for diarization, voice embeddings and CTC rescoring. The models it
  downloads have their own licenses; see their model cards.
- `Resources/common-en.txt` is derived from [wordfreq](https://github.com/rspeer/wordfreq)
  data (CC BY-SA 4.0). See `Resources/README.md`.
