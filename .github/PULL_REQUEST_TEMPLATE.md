## What and why

<!-- What this changes, and the problem it solves. Link the issue if there is one. -->

## How I tested it

<!-- Commands you ran and what you saw. -->

- [ ] `cd server && node --test test/*.test.mjs`
- [ ] `test/e2e.sh` and `test/security.sh` (if the server, CLI or HTTP API changed)
- [ ] `cd app && swift build -c release` (if the app changed)
- [ ] Tried it on a real call or with `earpiece demo` (say which)

## Checklist

- [ ] No new dependencies in the server or the panel, no build step
- [ ] Code, comments, UI text and docs are in English
- [ ] No real names, recordings or transcripts in code, fixtures or tests (use fictional people)
- [ ] The wire protocol between app and server is unchanged, or the change is documented in docs/ARCHITECTURE.md
- [ ] Docs updated (docs/CONFIGURATION.md for a new config key)
