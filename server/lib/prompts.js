import fs from 'node:fs';
import path from 'node:path';
import { Vocab } from './vocab.js';
import { ensureDir, writePrivate } from './util.js';

// ---------- buttons (prompts/buttons/*.md, front matter + body) ----------

function parseFrontMatter(src) {
  const m = /^---\s*\n([\s\S]*?)\n---\s*\n?([\s\S]*)$/.exec(src);
  if (!m) return { meta: {}, body: src.trim() };
  const meta = {};
  for (const line of m[1].split('\n')) {
    const kv = /^\s*([A-Za-z_][\w-]*)\s*:\s*(.*?)\s*$/.exec(line);
    if (!kv) continue;
    let v = kv[2].replace(/^["'](.*)["']$/, '$1');
    if (/^-?\d+(\.\d+)?$/.test(v)) v = Number(v);
    meta[kv[1]] = v;
  }
  return { meta, body: m[2].trim() };
}

export function loadButtons(dir) {
  let files = [];
  try { files = fs.readdirSync(dir).filter((f) => f.endsWith('.md')); } catch { return []; }
  const out = [];
  for (const f of files) {
    const { meta, body } = parseFrontMatter(fs.readFileSync(path.join(dir, f), 'utf8'));
    const id = String(meta.id || path.basename(f, '.md'));
    out.push({
      id, label: String(meta.label || id), hotkey: meta.hotkey != null ? String(meta.hotkey) : '',
      lane: meta.lane === 'deep' ? 'deep' : 'fast', order: Number(meta.order ?? 99), body, file: f,
    });
  }
  out.sort((a, b) => a.order - b.order || a.id.localeCompare(b.id));
  return out;
}

// {{name}} -> vars[name]; empty or unknown -> "(none)".
export function render(body, vars) {
  return body.replace(/\{\{\s*(\w+)\s*\}\}/g, (_, k) => {
    const v = vars[k];
    return v && String(v).trim() ? String(v).trim() : '(none)';
  });
}

export function readPrompt(dir, name) {
  return fs.readFileSync(path.join(dir, name), 'utf8').trim();
}

// ---------- languages ----------

const DISPLAY = new Intl.DisplayNames(['en'], { type: 'language' });
const ISO = 'af ar bg bn ca cs cy da de el en es et eu fa fi fr ga gl gu he hi hr hu hy id is it ja ka kk km kn ko lt lv mk ml mn mr ms mt my nb ne nl no pa pl pt ro ru sk sl sq sr sv sw ta te th tl tr uk ur uz vi zh zu'.split(' ');

// "pt-BR" -> "Portuguese"; unknown -> the input.
export function languageName(locale) {
  const base = String(locale || '').split(/[-_]/)[0].toLowerCase();
  if (!base) return 'English';
  try { const n = DISPLAY.of(base); return n && n !== base ? n : String(locale); } catch { return String(locale); }
}

// "Portuguese" (or "pt", "pt-BR") -> "PT": the prefix of the note line.
export function languageCode(language) {
  const s = String(language || '').trim();
  if (/^[a-z]{2}([-_][a-z]{2,4})?$/i.test(s)) return s.slice(0, 2).toUpperCase();
  const hit = ISO.find((c) => DISPLAY.of(c).toLowerCase() === s.toLowerCase());
  return (hit || s.replace(/[^a-z]/gi, '').slice(0, 2) || 'XX').toUpperCase();
}

// ---------- the user's profile in the prompts ----------

// The note line: `PT:` in the assist language when one is set, else `Note:`.
export function notePrefix(cfg) {
  return cfg.profile?.assistLanguage ? languageCode(cfg.profile.assistLanguage) : 'Note';
}

// The one rule for a side note line, shared with the panel (public/app.js
// noteText) and the notch island (Island.swift isAside): an optional bullet
// (`-`, `*`, `•`), then `Note:` or this prefix (`PT:`), exactly as written.
// Returns the note's text, or null for any other line ("QA: ..." included).
export function noteText(line, prefix = 'Note') {
  const t = String(line ?? '').trimStart().replace(/^[-*•]\s*/, '');
  for (const p of new Set(['Note', prefix])) if (t.startsWith(`${p}:`)) return t.slice(p.length + 1).trim();
  return null;
}

// Variables every prompt can use. `user` overrides profile.name (a replay
// that plays a fictional person).
export function profileVars(cfg, { user } = {}) {
  const P = cfg.profile || {};
  const name = (user ?? P.name ?? '').trim();
  const assist = P.assistLanguage;
  const userLanguage = assist || 'English';
  const prefix = notePrefix(cfg);
  const aboutLines = [];
  if (name) aboutLines.push(`The user is ${name} ("Me" in the transcript).`);
  if (P.about) aboutLines.push(P.about);
  const about = aboutLines.length
    ? `# About the user\n\n${aboutLines.join('\n\n')}`
    : '# About the user\n\nNothing is known about the user beyond this call. Keep every claim about them general.';
  const gateAbout = aboutLines.length ? `About the user: ${aboutLines.join(' ').replace(/\s+/g, ' ').slice(0, 600)}` : '';
  const recap = P.recapLanguage || 'English';
  return {
    user_name: name,
    about,
    gate_about: gateAbout,
    user_language: userLanguage,
    recap_language: recap,
    recap_headings_note: /^english$/i.test(recap) ? '' : ` (translate the headings into ${recap})`,
    note: `${prefix}:`,
    note_rule: assist
      ? `It starts with \`${prefix}:\` and is written in ${assist}, the user's own language, even when the call is in another language.`
      : `It starts with \`${prefix}:\`.`,
  };
}

// A prompt file rendered with the profile variables. Only the known names are
// replaced, so a task's own {{question}} etc. survive for the second render.
export function profilePrompt(cfg, name, extra = {}) {
  const vars = { ...profileVars(cfg, extra), ...extra };
  return readPrompt(cfg.paths.prompts, name).replace(/\{\{\s*(\w+)\s*\}\}/g, (m, k) => (k in vars ? String(vars[k] ?? '') : m)).replace(/\n{3,}/g, '\n\n');
}

// ---------- notes digest ----------

function walk(dir, out = []) {
  let entries = [];
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return out; }
  for (const e of entries) {
    if (e.name.startsWith('.')) continue;
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, out);
    else if (e.isFile() && e.name.endsWith('.md')) out.push(p);
  }
  return out;
}

// notes.files + notes.dirs/**/*.md under notes.root (the whole folder when
// both lists are empty; "." in dirs means the same), capped at maxTokens
// (estimated from bytes). Newest files win when the cap is hit. Emitted in a
// stable order (the listed files first, then by path) so the cached prompt
// prefix does not move between meetings for no reason.
export function buildDigest(notes, reservedBytes = 0) {
  const empty = { text: '', files: [], skipped: [], bytes: 0, approxTokens: 0 };
  const root = notes?.root;
  if (!root) return empty;
  const seen = new Set(); const candidates = [];
  const add = (p) => { if (!seen.has(p)) { seen.add(p); candidates.push(p); } };
  for (const f of notes.files || []) { const p = path.resolve(root, f); if (fs.existsSync(p) && fs.statSync(p).isFile()) add(p); }
  const dirs = (notes.files || []).length || (notes.dirs || []).length ? notes.dirs || [] : ['.'];
  for (const d of dirs) walk(path.resolve(root, d)).forEach(add);
  const listed = (notes.files || []).map((f) => path.relative(root, path.resolve(root, f)));
  const stats = candidates.map((p) => { const st = fs.statSync(p); return { p, rel: path.relative(root, p), size: st.size, mtime: st.mtimeMs }; });
  stats.sort((a, b) => b.mtime - a.mtime);
  const capBytes = Math.floor(notes.maxTokens * notes.bytesPerToken) - reservedBytes;
  let used = 0; const included = []; const skipped = [];
  for (const s of stats) {
    const cost = s.size + s.rel.length + 20;
    if (used + cost > capBytes) { skipped.push(s.rel); continue; }
    used += cost; included.push(s);
  }
  const rank = (s) => { const i = listed.indexOf(s.rel); return i < 0 ? listed.length : i; };
  included.sort((a, b) => rank(a) - rank(b) || a.rel.localeCompare(b.rel));
  const text = included.map((s) => `<file path="${s.rel}">\n${fs.readFileSync(s.p, 'utf8').trim()}\n</file>`).join('\n\n');
  return { text, files: included.map((s) => s.rel), skipped, bytes: Buffer.byteLength(text), approxTokens: Math.round(Buffer.byteLength(text) / notes.bytesPerToken) };
}

// Writes one system prompt file per role into runDir. Static content only
// (no meeting title, no clock) so the prompt cache holds. The vocabulary
// block goes after the notes, so a vocabulary edit does not move the cached
// notes prefix. Edits during the meeting reach running workers as deltas
// (llm.js); this file is what a worker spawned later starts from.
export function writeSystemPrompts(cfg, runDir, vocab = new Vocab(cfg).load(), { user } = {}) {
  const opt = user != null ? { user } : {};
  const system = profilePrompt(cfg, 'system.md', opt);
  const vocabFast = vocab.promptBlock('fast');
  const digest = buildDigest(cfg.notes, Buffer.byteLength(system) + Buffer.byteLength(vocabFast) + 4000);
  const notesBlock = digest.files.length ? `\n\n# The user's notes (source of truth)\n\nRoot: ${cfg.notes.root}\n\n${digest.text}\n` : '';
  const deepLane = cfg.notes.root
    ? profilePrompt(cfg, 'lane-deep.md', { ...opt, notes_root: cfg.notes.root })
    : profilePrompt(cfg, 'lane-deep-no-notes.md', opt);
  // They hold the profile and the notes: owner-only.
  ensureDir(runDir, 0o700);
  const files = {
    fast: path.join(runDir, 'system-fast.md'),
    deep: path.join(runDir, 'system-deep.md'),
    gate: path.join(runDir, 'system-gate.md'),
  };
  const gate = profilePrompt(cfg, 'gate.md', opt);
  writePrivate(files.fast, `${system}${notesBlock}\n${vocabFast}\n${profilePrompt(cfg, 'lane-fast.md', opt)}\n`);
  writePrivate(files.deep, `${system}${notesBlock}\n${vocab.promptBlock('deep')}\n${deepLane}\n`);
  writePrivate(files.gate, `${gate}\n\n${vocab.promptBlock('gate')}`);
  return { files, digest, vocabLines: { fast: vocab.promptLines('fast'), deep: vocab.promptLines('deep'), gate: vocab.promptLines('gate') } };
}
