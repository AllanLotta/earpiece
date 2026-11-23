import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import { ensureDir, log } from './util.js';
import { Corrector, isCommon, loadDict } from './correct.js';

// The vocabulary: one editable source (~/.earpiece/vocab.json by default),
// one term per line:
//   {"term":"Maya Chen","kind":"person","rule":"context","spoken":["Maya"],
//    "heard":["Myah"],"context":"PM for the mobile app"}
// plus server/vocab.base.txt (common technical terms, never written to the
// source). The server reads the source again when it changes on disk and only
// writes to it when the user fixes a word from the panel.
// Uses: post-recognition correction (correct.js), the vocabulary block in the
// AI prompts (hot-reloaded), the names the question detector knows, the
// recognizer list for the capture app (vocab.txt) and new-term candidates at
// the end of a call.

export const KINDS = ['person', 'product', 'technical', 'company', 'acronym'];
const RULES = ['always', 'context', 'never'];
const FIELDS = ['term', 'kind', 'rule', 'spoken', 'heard', 'context', 'near', 'avoid', 'active', 'audio', 'source'];

export const README = [
  'Earpiece vocabulary: one term per line. Edit it by hand or ask an AI to; the server re-reads it within a second, even mid-call.',
  'term: the right spelling. kind: person | product | technical | company | acronym. spoken: how people usually say it ("Maya" for Maya Chen).',
  'heard: how speech-to-text tends to get it wrong ("Myah"). context: one line for the AI (who they are, what it is).',
  'rule: always (swap a heard form without asking for context, unless it is a common English word) | context (swap only with evidence: a vocative, nearby work words) | never (only tell the AI).',
  'Optional: near (words that prove this term is meant; required to swap a common English word such as "test flight"), avoid (words that forbid the swap), active: false (switch off without deleting), audio: true | false (force the term into or out of the on-device audio check; by default it covers first names of people and terms that are not common English words).',
  'The example people below are inactive: replace them with your own team, or set "active": true.',
];

const oneLine = (s, max = 110) => { const t = String(s).replace(/\*\*|`/g, '').replace(/\s*[|]\s*/g, ' ').replace(/\s+/g, ' ').trim(); return t.length > max ? `${t.slice(0, max - 1).replace(/\s+\S*$/, '')}…` : t; };
const key = (s) => String(s).trim().toLowerCase();

export function readList(file) {
  try {
    return fs.readFileSync(file, 'utf8').split('\n').map((l) => l.trim()).filter((l) => l && !l.startsWith('#'));
  } catch { return []; }
}

// vocab.base.txt: a "# Product" section -> product, anything else -> technical.
export function baseTerms(file) {
  const out = [];
  let kind = 'technical';
  let text = '';
  try { text = fs.readFileSync(file, 'utf8'); } catch { return out; }
  for (const raw of text.split('\n')) {
    const l = raw.trim();
    if (!l) continue;
    if (l.startsWith('#')) { kind = /product/i.test(l) ? 'product' : 'technical'; continue; }
    out.push(normalizeTerm({ term: l, kind, base: true }));
  }
  return out.filter(Boolean);
}

// ---------- the source file ----------

const arr = (v) => (Array.isArray(v) ? v : v == null || v === '' ? [] : [v]).map((x) => String(x).trim()).filter(Boolean);

export function normalizeTerm(t) {
  if (!t || typeof t.term !== 'string' || !t.term.trim()) return null;
  const o = {
    term: t.term.trim(),
    kind: KINDS.includes(t.kind) ? t.kind : 'technical',
    rule: RULES.includes(t.rule) ? t.rule : 'context',
    spoken: arr(t.spoken),
    heard: arr(t.heard),
    context: typeof t.context === 'string' ? t.context.trim() : '',
  };
  if (arr(t.near).length) o.near = arr(t.near);
  if (arr(t.avoid).length) o.avoid = arr(t.avoid);
  if (t.active === false) o.active = false;
  if (typeof t.audio === 'boolean') o.audio = t.audio;
  if (t.source) o.source = String(t.source);
  if (t.base) Object.defineProperty(o, 'base', { value: true, enumerable: false });
  return o;
}

const KIND_ORDER = Object.fromEntries(KINDS.map((t, i) => [t, i]));

export function serialize(terms, me = '') {
  const isMe = (t) => !!me && key(t.term) === key(me);
  const sorted = [...terms].sort((a, b) => (isMe(a) ? -1 : isMe(b) ? 1 : (KIND_ORDER[a.kind] - KIND_ORDER[b.kind]) || a.term.localeCompare(b.term)));
  const line = (t) => JSON.stringify(Object.fromEntries(FIELDS.filter((f) => t[f] !== undefined).map((f) => [f, t[f]])));
  return `{\n  "_readme": ${JSON.stringify(README, null, 4).replace(/\n\]$/, '\n  ]')},\n  "terms": [\n    ${sorted.map(line).join(',\n    ')}\n  ]\n}\n`;
}

export function parseSource(text) {
  const j = JSON.parse(text);
  const list = Array.isArray(j) ? j : j.terms;
  if (!Array.isArray(list)) throw new Error('missing the "terms" list');
  const terms = []; const warnings = []; const seen = new Set();
  list.forEach((t, i) => {
    const n = normalizeTerm(t);
    if (!n) { warnings.push(`item ${i + 1} has no "term": ignored`); return; }
    if (seen.has(key(n.term))) { warnings.push(`"${n.term}" appears twice: the first one wins`); return; }
    seen.add(key(n.term)); terms.push(n);
  });
  return { terms, warnings };
}

function writeAtomic(file, text) {
  ensureDir(path.dirname(file));
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, text);
  fs.renameSync(tmp, file);
}

const hash = (s) => crypto.createHash('sha1').update(s).digest('hex');
const firstName = (s) => String(s || '').trim().split(/\s+/)[0] || '';

// ---------- the live vocabulary ----------

// Events: 'change' {version, why}, 'problem' {message} (bad file).
export class Vocab extends EventEmitter {
  // me: the user's name (profile.name); a function so a replay can override it.
  constructor(cfg, { me } = {}) {
    super();
    this.cfg = cfg;
    this.file = cfg.vocab.source;
    this.me = me || (() => cfg.profile?.name || '');
    this.terms = [];
    this.version = 0;
    this.digest = null;
    this.warnings = [];
    this.loadedAt = null;
    this.participants = [];
    this.corrector = new Corrector([]);
  }

  active() { return this.terms.filter((t) => t.active !== false); }

  // Source terms, then base terms the source does not have.
  withBase(terms) {
    const have = new Set(terms.map((t) => key(t.term)));
    return [...terms, ...baseTerms(this.cfg.vocab.base).filter((t) => !have.has(key(t.term)))];
  }

  // Read the file (a missing file means "the base list only"). Throws on a
  // broken file; the previous vocabulary stays in use.
  load() {
    let text = null;
    try { text = fs.readFileSync(this.file, 'utf8'); } catch {}
    if (text == null) {
      if (this.digest !== 'none') this.apply(this.withBase([]), 'none', 'no file: base list only');
      return this;
    }
    const h = hash(text);
    if (h === this.digest) return this;
    const { terms, warnings } = parseSource(text);
    this.warnings = warnings;
    this.apply(this.withBase(terms), h, 'file');
    return this;
  }

  apply(terms, digest, why) {
    this.terms = terms;
    this.digest = digest;
    this.loadedAt = new Date().toISOString();
    this.corrector = new Corrector(this.active(), { minSim: this.cfg.vocab.minSim ?? 1 });
    this.corrector.priority = new Set(this.participants.map(key));
    this.version++;
    this.emit('change', { version: this.version, why });
  }

  // POST /api/vocab/reload: read the file now.
  reload(why = 'request') {
    try {
      const before = this.version;
      this.load();
      if (this.version !== before) log(`[vocab] reloaded (${why}): ${this.active().length} terms`);
      return { ok: true, ...this.summary() };
    } catch (e) {
      const message = `vocab.json is invalid (${e.message}): kept the previous vocabulary.`;
      this.emit('problem', { message });
      return { error: message, status: 422 };
    }
  }

  // Re-read when the file changes on disk (an editor, an AI, git).
  watch() {
    this.unwatch();
    this.watcher = () => {
      try { this.load(); } catch (e) { this.emit('problem', { message: `vocab.json is invalid (${e.message}): kept the previous vocabulary.` }); }
    };
    fs.watchFile(this.file, { interval: this.cfg.vocab.watchMs ?? 1000, persistent: false }, this.watcher);
    return this;
  }

  unwatch() { if (this.watcher) { fs.unwatchFile(this.file, this.watcher); this.watcher = null; } }

  find(word) {
    const k = key(word);
    return this.terms.find((t) => key(t.term) === k) || this.terms.find((t) => t.spoken.some((f) => key(f) === k)) || null;
  }

  // POST /api/vocab/fix {heard, term, kind?, context?}: "this word I heard is that term".
  fix({ heard: heard0, term: term0, kind, context } = {}) {
    const heard = String(heard0 ?? '').replace(/\s+/g, ' ').trim();
    const target = String(term0 ?? '').replace(/\s+/g, ' ').trim();
    if (!heard || !target) return { error: 'heard and term are required', status: 400 };
    if (heard.length > 60 || target.length > 80 || !/\p{L}/u.test(heard) || !/\p{L}/u.test(target)) return { error: 'invalid text (heard up to 60 characters, term up to 80)', status: 400 };
    if (heard.split(' ').length > 5) return { error: 'heard: at most 5 words', status: 400 };
    if (key(heard).replace(/\s/g, '') === key(target).replace(/\s/g, '')) return { error: 'heard and term are the same', status: 400 };
    let text = null;
    try { text = fs.readFileSync(this.file, 'utf8'); } catch {}
    let terms;
    try { terms = text == null ? [] : parseSource(text).terms; } catch (e) { return { error: `vocab.json is invalid (${e.message}): fix the file first`, status: 422 }; }
    const k = key(target);
    const base = baseTerms(this.cfg.vocab.base);
    let t = terms.find((x) => key(x.term) === k) || terms.find((x) => x.spoken.some((f) => key(f) === k));
    // The heard form must not be another term's real spelling ("Maya" -> "Jordan").
    const owner = [...terms, ...base].find((x) => key(x.term) !== key(t?.term ?? '') && (key(x.term) === key(heard) || x.spoken.some((f) => key(f) === key(heard))));
    if (owner) return { error: `"${heard}" is how "${owner.term}" is spelled: it cannot be a mishearing of another term`, status: 409 };
    let created = false;
    if (!t) {
      // A base term the user fixes moves into the source, with its spelling.
      const b = base.find((x) => key(x.term) === k);
      const kindOk = KINDS.includes(kind) ? kind : (/^[A-Z]{2,5}$/.test(target) ? 'acronym' : 'technical');
      t = normalizeTerm({ term: b ? b.term : target, kind: b ? b.kind : kindOk, rule: 'context', context: String(context || '').slice(0, 200), source: 'panel' });
      terms.push(t); created = true;
    }
    if (t.active === false) delete t.active;
    const exists = t.heard.some((o) => key(o) === key(heard));
    if (!exists) t.heard.push(heard);
    if (!exists || created) writeAtomic(this.file, serialize(terms, this.me()));
    this.load();
    log(`[vocab] "${heard}" -> ${t.term}${created ? ' (new term)' : ''}${exists ? ' (already known)' : ''}`);
    return { ok: true, term: t.term, heard, created, already: exists, common: isCommon(heard), version: this.version };
  }

  correct(text, opts) { return this.corrector.correct(text, opts); }

  // People in this meeting: they win ties in the name correction and get an
  // "In this call" line in the AI's vocabulary block.
  setParticipants(list) {
    this.participants = (list || []).map(String);
    this.corrector.priority = new Set(this.participants.map(key));
    return this;
  }

  // Names for the question detector: single words, lowercase. `me`: the
  // user's first name, spoken forms and known mishearings; `others`: everyone
  // else in the vocabulary.
  names(me = this.me()) {
    const word = (s) => (/^[\p{L}'’-]+$/u.test(s) ? s.toLowerCase() : null);
    const forms = (t, withHeard) => [firstName(t.term), ...t.spoken, ...(withHeard ? t.heard : [])].map(word).filter(Boolean);
    const people = this.active().filter((t) => t.kind === 'person');
    const mine = me ? people.find((t) => key(t.term) === key(me)) || people.find((t) => !t.term.includes(' ') && key(t.term) === key(firstName(me))) : null;
    const meNames = [...new Set(mine ? forms(mine, true) : [word(firstName(me))].filter(Boolean))];
    const others = [...new Set(people.filter((t) => t !== mine).flatMap((t) => forms(t, false)))].filter((n) => !meNames.includes(n));
    return { me: meNames, others };
  }

  // The block the AI gets. gate: people only. Lines are stable per term, so
  // a running worker can be sent only the lines that changed (llm.js).
  promptLines(role) {
    const out = [];
    const heard = (t) => (t.heard.length ? ` Heard as: ${t.heard.join(', ')}.` : '');
    const ctx = (t, max) => oneLine(t.context, max).replace(/[.…\s]+$/, '');
    const said = (t) => (t.spoken.length ? ` (says "${t.spoken.join('", "')}")` : '');
    for (const t of this.active()) {
      if (t.kind === 'person') {
        out.push([key(t.term), `- ${t.term}${said(t)}: ${ctx(t, role === 'gate' ? 70 : 110) || 'person'}.${heard(t)}`]);
      } else if (role !== 'gate' && (t.heard.length || t.context)) {
        out.push([key(t.term), `- ${t.term} [${t.kind}]${t.context ? `: ${ctx(t, 100)}` : ''}.${heard(t)}`]);
      }
    }
    return out;
  }

  promptBlock(role, participants = this.participants) {
    const lines = this.promptLines(role).map((x) => x[1]);
    const inCall = participants && participants.length ? `\nIn this call (besides the user): ${participants.join(', ')}. Prefer these people when a misheard name could be one of them.\n` : '';
    const body = lines.length ? lines.join('\n') : '(no people or terms yet)';
    return `# Vocabulary (people and terms of this call)\n\nSource: ${this.file} (the user may edit it during the call; changes arrive as "Vocabulary update"). Speech-to-text often mishears these: when a transcript word matches a "Heard as" form, read it as the term, silently. Lines from the other side may name these people.\n${inCall}\n${body}\n`;
  }

  // Recognizer list (vocab.txt), one row per term the capture app checks
  // against the audio, people first (the user first). A person goes in by
  // the spoken first name only (a full name turned "Maya put" into
  // "Maya Chen"); another term goes in when one of its words is not a common
  // English word ("Zustand", "GraphQL"), so "Move", "Drive", "REST" stay out.
  // `audio: true|false` on the term overrides the rule. `heard` = known
  // mishearings that are not common words (a common word needs the context
  // rules of the text corrector).
  recognizerRows() {
    const dict = this.dict || (this.dict = loadDict());
    const uncommon = (s) => /[a-z][A-Z]|\d|\w-\w/.test(s) || String(s).split(/\s+/).filter(Boolean).some((w) => !isCommon(w, dict));
    // A real first name heard for a person is a safe alias even when the dictionary has it as a word.
    const nameLike = (h) => !/\s/.test(h) && dict.proper.has(h.toLowerCase());
    const rows = []; const seen = new Set();
    const push = (term, t) => {
      const k = key(term);
      if (seen.has(k) || term.length < 3 || term.length > 60) return;
      seen.add(k);
      const heard = [...new Set(t.heard.filter((h) => (uncommon(h) || (t.kind === 'person' && nameLike(h))) && key(h) !== k).map((h) => h.toLowerCase()))];
      rows.push({ term, heard });
    };
    const me = key(this.me());
    const people = this.active().filter((t) => t.kind === 'person' && t.audio !== false);
    people.sort((a, b) => (key(a.term) === me ? -1 : key(b.term) === me ? 1 : 0));
    for (const t of people) {
      const spoken = [...t.spoken, t.term].filter((n) => !/\s/.test(n));
      for (const n of spoken.slice(0, 1)) push(n, t);
    }
    for (const t of this.active()) {
      if (t.kind === 'person' || t.audio === false) continue;
      for (const n of [t.term, ...t.spoken]) if (t.audio === true || uncommon(n)) push(n, t);
    }
    return rows.slice(0, 300);
  }

  recognizerTerms() { return this.recognizerRows().map((r) => r.term); }

  // File rows: `Term` or `Term<TAB>heard1|heard2` (what the capture app parses).
  recognizerLines() { return this.recognizerRows().map((r) => (r.heard.length ? `${r.term}\t${r.heard.join('|')}` : r.term)); }

  summary() {
    const a = this.active();
    return { file: this.file, version: this.version, terms: a.length, people: a.filter((t) => t.kind === 'person').length, heard: a.reduce((n, t) => n + t.heard.length, 0), loadedAt: this.loadedAt, warnings: this.warnings };
  }

  // End of a call: proper nouns and acronyms said 2+ times that the
  // vocabulary does not know. For review only; never written to the source.
  candidates(turns, { min = 2, max = 20 } = {}) {
    const dict = loadDict();
    const known = new Set();
    for (const t of this.terms) for (const f of [t.term, ...t.spoken, ...t.heard]) for (const w of f.toLowerCase().split(/[\s/-]+/)) known.add(w.replace(/['’]/g, ''));
    const SKIP = /^(I|I'm|I'll|I've|I'd|OK|Okay|Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday|January|February|March|April|May|June|July|August|September|October|November|December|English|Portuguese|Spanish)$/;
    const count = new Map();
    for (const turn of turns) {
      const sentences = String(turn.text || '').split(/(?<=[.?!])\s+/);
      for (const s of sentences) {
        const words = s.match(/[\p{L}\p{N}][\p{L}\p{N}'’.-]*/gu) || [];
        words.forEach((w0, i) => {
          const w = w0.replace(/[.'’]+$/, '').replace(/['’]s$/, '');
          if (w.length < 2 || SKIP.test(w) || known.has(w.toLowerCase())) return;
          const acronym = /^[A-Z]{2,6}s?$/.test(w);
          const proper = i > 0 && /^\p{Lu}/u.test(w) && !isCommon(w, dict);
          if (!acronym && !proper) return;
          const c = count.get(w) || { term: w, n: 0, example: s.trim().slice(0, 140), kind: acronym ? 'acronym' : 'proper noun' };
          c.n++; count.set(w, c);
        });
      }
    }
    return [...count.values()].filter((c) => c.n >= min).sort((a, b) => b.n - a.n).slice(0, max);
  }

  // Appends the candidates of one meeting to the review file (state dir).
  writeCandidates(meeting) {
    const list = this.candidates(meeting.turns);
    if (!list.length) return { file: null, candidates: [] };
    const file = this.cfg.vocab.candidates;
    const lines = [`## ${new Date().toISOString().slice(0, 16).replace('T', ' ')} UTC · ${meeting.title}`, '', `Call file: ${meeting.mdPath || '(none)'}`, ''];
    for (const c of list) lines.push(`- **${c.term}** (${c.kind}, ${c.n}x): "${c.example}"`);
    lines.push('', `To accept one: add it to ${this.file} (or ask an AI to), or fix the word from the panel. Nothing here is added on its own.`, '', '');
    ensureDir(path.dirname(file));
    if (!fs.existsSync(file)) fs.writeFileSync(file, '# New-term candidates for the Earpiece vocabulary\n\nOne section per call. Review them and move the real ones into the vocabulary.\n\n');
    fs.appendFileSync(file, lines.join('\n'));
    return { file, candidates: list };
  }
}

// The recognizer list file the capture app reads (--vocab).
export function writeVocab(cfg, vocab) {
  try {
    const v = vocab || new Vocab(cfg).load();
    ensureDir(path.dirname(cfg.vocab.file));
    fs.writeFileSync(cfg.vocab.file, `${v.recognizerLines().join('\n')}\n`);
    return v.recognizerTerms();
  } catch (e) {
    log(`[vocab] could not write ${cfg.vocab.file}: ${e.message}`);
    return [];
  }
}
