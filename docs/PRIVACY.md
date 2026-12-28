# Privacy

Earpiece is built so that a call never leaves your Mac except as text sent
to Claude through your own Claude Code login. There is no Earpiece server,
account, telemetry or analytics.

## What stays on your Mac

| Data | Where | Notes |
|---|---|---|
| Audio, live | memory only | Captured, transcribed and diarized on-device with Apple's speech APIs and local models. |
| Call recordings | `~/.earpiece/audio/` | **Off by default.** Only when you turn it on: both channels of live calls, AAC, for the post-call pass. Never deleted by Earpiece. |
| Transcripts | `~/Documents/Earpiece/` (`outputDir`) | One `.md` and one `.jsonl` per call. Demo and replays go to `~/.earpiece/replays/`. |
| Voice bank | `~/.earpiece/voices.json` | One voice vector per person you named with a click (see below). |
| Vocabulary | `~/.earpiece/vocab.json`, `vocab.txt`, `vocab-candidates.md` | Names and terms you added, and names heard in calls for you to review. |
| Your profile | `~/.earpiece/config.json` | Name, "about" text and notes path. Written with mode 600. |
| Server log | `~/.earpiece/server.log` | Contains short transcript snippets (for example, detected questions). |
| Speech models | `~/Library/Application Support/FluidAudio/Models/` | Downloaded once; no audio is uploaded. |

The server and the CLI create `~/.earpiece` with mode 700. `./uninstall.sh --purge` deletes it;
your transcripts in the calls folder are never touched by the uninstaller.

### Audio recording is off by default

Earpiece transcribes calls without keeping any audio. A recording only helps
the post-call pass (better speaker boundaries and names in the final `.md`);
without one, the live speaker labels stay. To record:

- one meeting: `earpiece start --record`;
- every live call: `"record": { "enabled": true }` in `~/.earpiece/config.json`.

Recordings go to `~/.earpiece/audio/` (folder mode 700) and are never deleted
by Earpiece. The demo, replays and file mode are never recorded.

### The voice bank is biometric data

A voice vector identifies a person. Earpiece treats it that way:

- It learns a voice only when you confirm a name with a click, never on its
  own and never from the demo or replays.
- It is stored in `~/.earpiece/voices.json` with mode 600, outside the calls
  folder and refused inside your notes folder, so it does not travel with the
  transcripts you share or sync.
- The HTTP API never returns vectors (names and seconds of speech only), and
  the call `.jsonl` records voice matches without the vector.
- "Forget this voice" in the panel deletes a person from the bank.

## Calendar access

The optional menu reads one calendar through macOS EventKit. Reading events
requires the system's full Calendar permission. The menu only reads events,
never edits them or responds to invitations. The Mac handles account sign-in
and sync. Earpiece stores the selected calendar identifier and reminder
preference in the menu's local defaults. Disconnecting clears the selection.
You can revoke access in System Settings → Privacy & Security → Calendars.

Upcoming events and reminders stay in the menu process until you start a call.
On start, the title, invited names, scheduled time and up to 1,200 characters
of cleaned event notes go to the local server and Claude. A missing display
name may be derived from the part of an email address before the @ sign.
The menu filters links and common dial-in lines from notes. Treat the remaining
text as shared with Claude. The separate join URL stays in the menu and
opens only on request. Transcripts keep the usual title and participant fields.
The invitation description is not copied into those files as a separate field.
AI answers and recaps can reference the agenda.

## What goes to Claude

Earpiece runs Claude through Claude Code (`claude -p`) under your own login,
so it is covered by the terms and privacy settings of your Claude plan. What
Claude Code sends to Anthropic:

- **Transcript text** of the call as it happens (not audio), with speaker
  labels or names.
- **Your profile** (`profile.name`, `profile.about`) and the **vocabulary**
  (names, roles, terms).
- **Your notes**, if you set `notes.root`: a digest of those Markdown files in
  the system prompt, and any file under that folder the deep lane opens with
  its read-only tools.
- What you select or type in the panel, and the answers it produces.

Nothing else on your Mac is shared. Workers run with a minimal environment
(no API keys, no other Claude Code session variables), no Claude Code
settings, plugins or MCP servers. Only the deep lane gets file tools, and
only read-only ones (`Read`, `Grep`, `Glob`) limited to your notes folder:
Claude Code is given one allow rule for that folder and refuses any other
read without asking, so the state dir (voice bank, config, recordings), your
calls folder and the rest of your Mac stay out of reach. Without a notes
folder no worker has any tool. Automatic answers are triggered by events in
the call, never by a timer.

## Your responsibility when you record

Laws on recording and transcribing conversations differ between countries
and states; some require the consent of everyone on the call. Earpiece
records and transcribes what your Mac plays and hears, and it cannot know
who is on the call or where they are. You are responsible for telling the
people you talk to and getting their consent where it is required.
