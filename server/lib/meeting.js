import fs from 'node:fs';
import path from 'node:path';
import { slugify, zonedParts, clock, ensureDir } from './util.js';

// One meeting = one .md (the readable transcript) + one .jsonl (raw finals,
// cards, speaker events). Everything is appended as it happens, so a crash
// loses at most the line being written. On stop, the "## Earpiece" section
// (cards and the final recap) is appended.

// Meeting type for the header (standup, planning, 1:1, review...), from an
// explicit value or the title.
export function meetingType(title, given) {
  if (given && String(given).trim()) return String(given).trim().slice(0, 30);
  const t = String(title || '').toLowerCase();
  if (/huddle/.test(t)) return 'huddle';
  if (/planning|plan\b|sprint/.test(t)) return 'planning';
  if (/1:1|1-1|1on1|one on one|1x1/.test(t)) return '1:1';
  if (/review|retro/.test(t)) return 'review';
  if (/standup|stand-up|daily|sync/.test(t)) return 'standup';
  if (/interview/.test(t)) return 'interview';
  return 'other';
}

// "Maya, Diego" or ["Maya", "Diego"] -> ["Maya", "Diego"] (null if none).
export function normParticipants(p) {
  if (p == null) return null;
  const list = (Array.isArray(p) ? p : String(p).split(/[,;\n]/)).map((x) => String(x).replace(/\s+/g, ' ').trim()).filter((x) => x && x.length <= 60).slice(0, 20);
  return list.length ? [...new Set(list)] : null;
}

// rec_started message: "offset=12.34".
export function parseOffset(message) {
  const m = /offset\s*=\s*(-?\d+(?:\.\d+)?)/.exec(String(message || ''));
  return m ? Number(m[1]) : null;
}

// The line a resumed meeting gets where the server restarted.
const restartNote = (downSec, atSec) => `_${atSec != null ? `[${clock(atSec)}] ` : ''}The Earpiece server restarted here (down for ~${downSec} s); the transcript continues._`;

export class Meeting {
  constructor({ title, participants, outputDir, timezone, locale, source, stateDir, type, user = '' }) {
    this.id = `m${Date.now().toString(36)}`;
    this.title = (title && String(title).trim()) || 'Call';
    this.type = meetingType(this.title, type);
    this.participants = normParticipants(participants);
    this.outputDir = outputDir;
    this.timezone = timezone;
    this.locale = locale;
    this.source = source || 'manual';
    this.stateDir = stateDir;
    this.user = String(user || '').trim(); // the user's name ('' = unknown): header only
    this.startedAt = new Date();
    this.startPerf = performance.now();
    this.turns = [];
    this.cards = [];
    this.closed = false;
    this.notes = [];      // lines between turns ("server restarted here"), kept by the final rewrite
    this.rec = null;      // {base, offset}: the capture records the call
  }

  // Header lines. `speakers` (at the final rewrite): names heard by voice or
  // click, and the voices that stayed unnamed.
  header(speakers = null) {
    const z = zonedParts(this.startedAt, this.timezone);
    const first = (x) => String(x).split(' ')[0].toLowerCase();
    const me = this.user ? this.user.split(' ')[0] : 'Me';
    const list = [me];
    for (const n of [...(this.participants || []), ...(speakers?.named || [])]) if (!list.some((x) => first(x) === first(n))) list.push(n);
    const parts = list.length > 1 || speakers?.unnamed?.length ? list.join(', ') : `${me} + others (not identified)`;
    return [
      `# ${this.title}`,
      '',
      `- Date: ${z.y}-${z.mo}-${z.d}`,
      `- Start: ${z.h}:${z.mi} (${this.timezone})`,
      `- Participants: ${parts}`,
      ...(speakers && speakers.unnamed.length ? [`- Unnamed voices: ${speakers.unnamed.join(', ')}`] : []),
      `- Type: ${this.type}`,
      `- Language: ${this.locale}`,
      '- Source: earpiece',
      '',
      '## Transcript',
      '',
      '',
    ].join('\n');
  }

  open() {
    ensureDir(this.outputDir);
    const z = zonedParts(this.startedAt, this.timezone);
    const base = `${z.y}-${z.mo}-${z.d}-${z.h}${z.mi}-${slugify(this.title)}`;
    let name = base; let i = 2;
    // A missing Markdown file does not mean the raw log is free to reuse.
    while (['md', 'jsonl'].some(ext => fs.existsSync(path.join(this.outputDir, `${name}.${ext}`)))) name = `${base}-${i++}`;
    this.mdPath = path.join(this.outputDir, `${name}.md`);
    this.jsonlPath = path.join(this.outputDir, `${name}.jsonl`);
    fs.writeFileSync(this.mdPath, this.header(), { flag: 'wx' });
    this.jsonl({ type: 'meeting', id: this.id, title: this.title, meetingType: this.type, startedAt: this.startedAt.toISOString(), locale: this.locale, source: this.source, participants: this.participants });
    this.writeMarker();
    return this;
  }

  elapsedSec() { return (performance.now() - this.startPerf) / 1000; }

  jsonl(obj) {
    if (!this.jsonlPath) return;
    fs.appendFileSync(this.jsonlPath, JSON.stringify({ ts: new Date().toISOString(), ...obj }) + '\n');
  }

  // text = corrected (what the .md and the AI get); raw = what the recognizer said.
  // spk/who when the "them" channel has speaker labels; `part` when one
  // recognizer final was split at a speaker change.
  final(msg) {
    this.jsonl({
      type: 'final', speaker: msg.speaker, seg: msg.seg, t0: msg.t0, t1: msg.t1, text: msg.text,
      ...(msg.raw != null ? { raw: msg.raw } : {}), ...(msg.fixes && msg.fixes.length ? { fixes: msg.fixes } : {}),
      ...(msg.spk ? { spk: msg.spk, who: msg.who || null } : {}), ...(msg.part != null ? { part: msg.part } : {}),
    });
  }

  // label: what the .md shows now ("Me", "Them", "Maya", "Them 2"). The
  // final rewrite at stop uses the names known by then.
  addTurn(turn, label = null) {
    const t = { idx: this.turns.length, speaker: turn.speaker, at: turn.at, t0: turn.t0, t1: turn.t1, text: turn.text, ...(turn.spk ? { spk: turn.spk } : {}) };
    const lab = label || (t.speaker === 'me' ? 'Me' : 'Them');
    if (turn.spk) t.who = lab;
    this.turns.push(t);
    if (turn.parts && turn.parts.length) Object.defineProperty(t, 'parts', { value: turn.parts, enumerable: false, writable: true }); // memory only
    if (!this.closed) {
      fs.appendFileSync(this.mdPath, `**[${clock(t.at)}] ${lab}:** ${t.text}\n\n`);
      this.jsonl({ type: 'turn', ...t });
    }
    return t;
  }

  // A closed turn got another speaker (its label arrived late).
  relabel(t, spk, who) {
    t.spk = spk; t.who = who;
    this.jsonl({ type: 'relabel', idx: t.idx, spk, who });
  }

  addUserNote(text) {
    const user = { at: Math.floor(this.elapsedSec()), text };
    const note = { before: this.turns.length, text: `> **[${clock(user.at)}] Note** ${text}`, user };
    this.jsonl({ type: 'user_note', ...note });
    this.notes.push(note);
    fs.appendFileSync(this.mdPath, `${note.text}\n\n`);
    return user;
  }

  note(text) {
    this.notes.push({ before: this.turns.length, text });
    if (!this.closed) fs.appendFileSync(this.mdPath, `${text}\n\n`);
  }

  // Rewrites the header and the transcript with the definitive names (stop,
  // after the post-call pass). lines(turn) -> [{at, label, text}] (a turn may
  // become several lines). Atomic: temp file + rename. Cards come after, in close().
  rewrite(lines, speakers) {
    if (this.closed || !this.mdPath) return false;
    const out = [this.header(speakers)];
    let n = 0;
    const notesAt = (i) => this.notes.filter((x) => x.before === i).map((x) => `${x.text}\n\n`).join('');
    for (const t of this.turns) {
      out.push(notesAt(t.idx));
      for (const l of lines(t)) { out.push(`**[${clock(l.at)}] ${l.label}:** ${l.text}\n\n`); n++; }
    }
    out.push(notesAt(this.turns.length));
    const tmp = `${this.mdPath}.tmp-${process.pid}`;
    fs.writeFileSync(tmp, out.join(''));
    fs.renameSync(tmp, this.mdPath);
    return n;
  }

  addCard(card) {
    const c = {
      id: card.id, at: card.at, button: card.button, label: card.label, lane: card.lane, auto: !!card.auto,
      question: card.question || '', ...(card.asked ? { asked: card.asked } : {}), text: card.text || '', status: card.status, ttftMs: card.ttftMs ?? null,
      ...(card.reason ? { reason: card.reason } : {}),
    };
    this.cards.push(c);
    this.jsonl({ type: 'card', ...c });
  }

  copilotSection(cards, recap, recapNote) {
    const lines = ['', '## Earpiece', ''];
    const shown = cards.filter((c) => c.text && c.text.trim() && c.status !== 'discarded');
    if (!shown.length) lines.push('_No cards during the call._', '');
    for (const c of shown) {
      lines.push(`### [${clock(c.at)}] ${c.label}${c.auto ? ' (auto)' : ''}${c.status === 'interrupted' ? ' (interrupted)' : ''}`);
      if (c.question) lines.push(`> ${c.question.replace(/\n+/g, ' ')}`, '');
      if (c.asked) lines.push(`_Understood as: ${c.asked.replace(/\n+/g, ' ')}_`, '');
      lines.push(c.text.trim(), '');
    }
    lines.push('### Final recap', '');
    lines.push(recap && recap.trim() ? recap.trim() : `_${recapNote || 'Final recap not generated.'}_`, '');
    return lines.join('\n');
  }

  close(recap, recapNote) {
    if (this.closed) return;
    this.closed = true;
    fs.appendFileSync(this.mdPath, this.copilotSection(this.cards, recap, recapNote));
    this.jsonl({ type: 'end', durationSec: this.startPerf ? Math.round(this.elapsedSec()) : null, recap: recap || null });
    this.clearMarker();
  }

  // ---- crash recovery: a marker says which meeting is open ----
  markerPath() { return path.join(this.stateDir, 'open-meeting.json'); }
  writeMarker() { ensureDir(this.stateDir); fs.writeFileSync(this.markerPath(), JSON.stringify({ mdPath: this.mdPath, jsonlPath: this.jsonlPath, pid: process.pid })); }
  clearMarker() { try { fs.unlinkSync(this.markerPath()); } catch {} }

  // ---- resume after a server crash ----
  // At server start, a meeting the previous server left open (marker, no
  // `end` in its .jsonl) whose file was written to in the last `windowMs` is
  // kept open for a capture that reconnects (see Copilot.resumeMeeting).
  static pending(stateDir, windowMs) {
    const marker = path.join(stateDir, 'open-meeting.json');
    let info; try { info = JSON.parse(fs.readFileSync(marker, 'utf8')); } catch { return null; }
    try {
      const age = Date.now() - fs.statSync(info.jsonlPath).mtimeMs;
      if (age > windowMs) return null;
      const lines = fs.readFileSync(info.jsonlPath, 'utf8').split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
      if (lines.some((l) => l.type === 'end')) return null;
      const head = lines.find((l) => l.type === 'meeting');
      if (!head) return null;
      // Labels that changed after the turn was written, restart notes, the
      // recording and the speaker names, so a resumed meeting keeps them.
      const turns = []; const notes = []; let rec = null;
      for (const l of lines) {
        if (l.type === 'turn') { const { ts, type, ...t } = l; turns.push(t); }
        else if (l.type === 'relabel' && turns[l.idx]) Object.assign(turns[l.idx], { spk: l.spk, who: l.who });
        else if (l.type === 'user_note' && l.user) notes.push({ before: turns.length, text: l.text, user: l.user });
        else if (l.type === 'resumed') notes.push({ before: turns.length, text: restartNote(l.downSec, l.atSec) });
        else if (l.type === 'record') rec = { base: l.base, offset: rec?.offset ?? null };
        else if (l.type === 'status' && l.code === 'rec_started' && rec) rec.offset = parseOffset(l.message);
      }
      return {
        mdPath: info.mdPath, jsonlPath: info.jsonlPath, ageMs: age, title: head.title, meetingType: head.meetingType, startedAt: head.startedAt,
        source: head.source, locale: head.locale, participants: head.participants,
        turns, notes, rec,
        speakerNames: lines.filter((l) => l.type === 'speaker_name').map(({ spk, who, src }) => ({ spk, who, src })),
        cards: lines.filter((l) => l.type === 'card'),
      };
    } catch { return null; }
  }

  // Reopen the same files and keep going: same title, same clock.
  static resume(p, { timezone, stateDir, user }) {
    const m = new Meeting({ title: p.title, type: p.meetingType, participants: p.participants, outputDir: path.dirname(p.mdPath), timezone, locale: p.locale, source: p.source, stateDir, user });
    m.startedAt = new Date(p.startedAt);
    m.startPerf = performance.now() - (Date.now() - m.startedAt.getTime());
    m.mdPath = p.mdPath; m.jsonlPath = p.jsonlPath;
    m.turns = p.turns.map((t, idx) => ({ ...t, idx }));
    m.cards = p.cards.map(({ ts, type, ...c }) => c);
    m.recovered = { at: new Date().toISOString(), downSec: Math.round(p.ageMs / 1000) };
    m.notes = p.notes || [];
    m.rec = p.rec || null;
    m.speakerNames = p.speakerNames || [];
    const atSec = Math.round(m.elapsedSec());
    m.note(restartNote(m.recovered.downSec, atSec));
    m.jsonl({ type: 'resumed', at: m.recovered.at, downSec: m.recovered.downSec, atSec });
    m.writeMarker();
    return m;
  }

  // Called at server start: if the previous server died with a meeting open,
  // append the Earpiece section from the cards in the .jsonl.
  static recover(stateDir) {
    const marker = path.join(stateDir, 'open-meeting.json');
    if (!fs.existsSync(marker)) return null;
    let info; try { info = JSON.parse(fs.readFileSync(marker, 'utf8')); } catch { fs.unlinkSync(marker); return null; }
    try {
      const lines = fs.readFileSync(info.jsonlPath, 'utf8').split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
      if (lines.some((l) => l.type === 'end')) { fs.unlinkSync(marker); return null; }
      const m = Object.create(Meeting.prototype);
      Object.assign(m, { mdPath: info.mdPath, jsonlPath: info.jsonlPath, stateDir, closed: false, cards: lines.filter((l) => l.type === 'card') });
      m.close(null, 'Final recap not generated: the server stopped before the call ended.');
      return info.mdPath;
    } catch {
      try { fs.unlinkSync(marker); } catch {}
      return null;
    }
  }
}
