# Contributing

Thanks for helping. Bug reports with a clear "what I did / what I saw" are as
welcome as code. Start with [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md): it
explains how the pieces fit and why.

## Setup

You need macOS 26, Xcode 26 (Swift 6.1+, macOS 26 SDK), Node 22 and Claude
Code logged in with a Claude plan.

```bash
git clone <your fork> earpiece && cd earpiece
./install.sh            # builds app/build/Earpiece.app, links ~/.local/bin/earpiece
earpiece setup
earpiece demo           # no permissions needed
```

Working only on the server or the panel? `./install.sh --no-build` skips the
Swift build; `earpiece demo` and `earpiece start --no-app` run the whole
server and panel without the capture app.

## Running the tests

All from the repo root:

```bash
# Native views with synthetic data. Build an optional standalone preview at an unused path.
swiftc -swift-version 6 app/Sources/Earpiece/{Panel,MeetingDisplay,GlassViews,DisplayWindows,Island}.swift test/DisplayTests.swift -o "$TMPDIR/earpiece-display"
"$TMPDIR/earpiece-display"
test/preview.sh "$TMPDIR/Earpiece Preview.app"
# Offscreen WebKit panel with a synthetic meeting (run from the repository root)
swiftc -swift-version 6 app/Sources/Earpiece/Panel.swift test/PanelTests.swift -o "$TMPDIR/earpiece-panel-test"
"$TMPDIR/earpiece-panel-test"
npm test                                   # server: unit and integration, fake Claude
                                           # (same as: node --test server/test/*.test.mjs)
test/e2e.sh                                # the CLI end to end, in a temp dir
test/security.sh                           # localhost hardening probes
swift build -c release --package-path app  # the app compiles
app/build.sh                               # ...and bundles and signs (ad hoc) as Earpiece.app
```

None of these use your Claude plan, open the app, or touch `~/.earpiece` or
your calls folder: they run against throwaway servers with every path in a
temp dir (`EARPIECE_*` variables, see docs/CONFIGURATION.md) and
`server/tools/fake-claude.mjs` in place of the real CLI. Keep it that way in
new tests.

Useful tools:

- `node server/tools/fake-capture.mjs server/fixtures/smoke.jsonl --port 4517`
  plays a fixture over TCP exactly like the app.
- `node server/tools/drive.mjs smoke|buttons|demo` drives a running server and
  prints latency numbers.
- `app/build/Earpiece.app/Contents/MacOS/Earpiece --stdout --no-panel
  --file-them some.wav` transcribes a file through the same recognizer path,
  with no permissions.

### Working on the app

Each `app/build.sh` produces a new ad-hoc signature, so macOS may ask for the
Microphone and System Audio permissions again. Batch your capture changes,
iterate with `swift build` and file mode, and rebuild the bundle when you
need a live test. Run `earpiece selftest` after a rebuild.

### Testing with the real AI

Real calls to Claude spend your plan. Test with the fake first; when you do
use the real CLI, keep it to tens of requests, and never add a timer that
calls the AI every few seconds.

## Style

- **No dependencies and no build step** in `server/` and the panel. Plain Node
  22 (ES modules, `node:` built-ins) and plain HTML/CSS/JS. The app depends
  only on FluidAudio, pinned to a commit.
- **English everywhere**: code, comments, logs, UI text, prompts, docs.
  Support for other call languages (`--locale`) is a feature; the codebase
  stays in English.
- **Comments say why**, not what or when. Keep a measured fact that justifies
  a threshold ("in tests, X removed most echo"), not the story of how it was
  found.
- **No real people.** Fixtures and examples use fictional names (Jordan, Maya,
  Diego, Priya, Sam). Never commit recordings, transcripts or voice files of
  real calls.
- **Loopback only.** The server binds to `127.0.0.1` and refuses cross-origin
  requests; do not loosen that. `test/security.sh` must stay green.
- **The wire protocol** between the app and the server (JSONL message types
  and fields, status codes) is a contract: change it only additively, and
  document it in docs/ARCHITECTURE.md.
- A new config key gets a default in `server/config.json` and a row in
  docs/CONFIGURATION.md.
- A bug fix comes with a test that fails without it.

## Pull requests

Small and focused is easiest to review. Fill in the template: what changed,
why, and how you tested it. CI runs the server tests, the CLI end-to-end and
security probes, and a Swift build on macOS 26.

By contributing you agree that your contribution is licensed under the
project's license (see LICENSE).
