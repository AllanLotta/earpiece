# Changelog

All notable changes to Earpiece are listed here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and versions follow [SemVer](https://semver.org/).

## Unreleased

- Switch between the native full panel, compact reply with a floating toolbar and an interactive notch island. All three respect Reduce Transparency.
- Save timestamped notes in the transcript and keep drafts when changing views.

- Connect a synced work calendar, get an in-app reminder and start from an invitation with its title, guests and agenda. Optionally open the call link too.

- Start, reconnect and finish calls from an optional macOS headphones menu. Open recent transcripts directly from the menu.
- Keep an existing raw log separate when its Markdown file is missing and a new call has the same minute and title.

## [0.1.0] - 2026-11-22

First public release.

### Added

- Menu bar app (Swift) that captures the microphone and the system audio and transcribes both on-device.
- Two-stage echo removal (audio gate in the app, text overlap filter in the server), so it works without headphones.
- Live speaker diarization and a local voice bank: name a voice once, it is recognized on later calls.
- Vocabulary of people and jargon, checked against the audio and the text, hot-reloaded during the call.
- Question detection with a fast yes/no gate, automatic answer cards, speculative answers and "stuck" rescue.
- Fast lane (Haiku) and deep lane (Sonnet, can read your notes folder and nothing else) on warm `claude -p` workers.
- Notch island and web panel (localhost only), hidden from screen sharing by default.
- Eight one-key buttons: Answer, What do I say?, Follow-ups, Recap, Explain, Context, Go deeper, My tasks.
- Markdown transcript and final recap for every call, plus the raw `.jsonl`.
- `earpiece` CLI: `setup`, `start`, `stop`, `status`, `demo`, `logs`, `selftest`.
- Audio recording for the post-call speaker pass, off by default (`earpiece start --record` or `record.enabled`).
- Profile settings (`name`, `about`, `assistLanguage`, `recapLanguage`) and an optional notes folder.

[0.1.0]: https://github.com/AllanLotta/earpiece/releases/tag/v0.1.0
