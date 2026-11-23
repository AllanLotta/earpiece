import fs from 'node:fs';
import path from 'node:path';
import { expandHome, log } from './util.js';

// Voice bank: one centroid per person, built only from clusters whose name
// the user confirmed with a click. Biometric data of other people: lives in
// ~/.earpiece/voices.json (cfg.voices.path, EARPIECE_VOICES in tests), mode
// 600, never inside the notes folder (it may be synced or under git).
//
// File: {version: 1, people: {<key>: {who, model, dim, centroid[], seconds,
//   samples: [{key, dur, at, emb[]}], created, updated}}}
// A sample is one cluster of one meeting ("<meetingId>:<spk>"): a newer
// embedding of the same cluster replaces it (the capture re-sends the
// cluster's embedding every +20 s), so a long call does not count twice.

const key = (s) => String(s || '').trim().toLowerCase().replace(/\s+/g, ' ');

export function normalize(v) {
  let n = 0; for (const x of v) n += x * x;
  n = Math.sqrt(n);
  return n > 0 ? v.map((x) => x / n) : v.slice();
}

export function cosine(a, b) {
  if (!a || !b || a.length !== b.length) return -1;
  let d = 0; let na = 0; let nb = 0;
  for (let i = 0; i < a.length; i++) { d += a[i] * b[i]; na += a[i] * a[i]; nb += b[i] * b[i]; }
  return na && nb ? d / Math.sqrt(na * nb) : -1;
}

export class VoiceDb {
  constructor({ file, guardRoot = null, maxSamples = 6 } = {}) {
    this.file = path.resolve(expandHome(file));
    this.guardRoot = guardRoot ? path.resolve(expandHome(guardRoot)) : null;
    this.maxSamples = maxSamples;
    this.data = null;
    this.mtime = 0;
  }

  // Never write biometrics into the notes tree.
  insideGuard() {
    if (!this.guardRoot) return false;
    const rel = path.relative(this.guardRoot, this.file);
    return !rel.startsWith('..') && !path.isAbsolute(rel);
  }

  load() {
    let st = null; try { st = fs.statSync(this.file); } catch {}
    if (!st) { if (!this.data || this.mtime) this.data = { version: 1, people: {} }; this.mtime = 0; return this.data; }
    if (this.data && st.mtimeMs === this.mtime) return this.data;
    try {
      const j = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      this.data = { version: 1, people: j && typeof j.people === 'object' && j.people ? j.people : {} };
    } catch (e) {
      log(`[voices] ${this.file} is unreadable (${e.message}): empty bank for this session, file left untouched`);
      this.data = { version: 1, people: {}, broken: true };
    }
    this.mtime = st.mtimeMs;
    return this.data;
  }

  save() {
    const d = this.load();
    if (d.broken) throw new Error(`${this.file} is unreadable: not overwriting it`);
    if (this.insideGuard()) throw new Error(`voice bank inside ${this.guardRoot}: refused (voice data stays out of the notes folder)`);
    const dir = path.dirname(this.file);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const tmp = `${this.file}.tmp-${process.pid}`;
    fs.writeFileSync(tmp, JSON.stringify({ version: 1, people: d.people }), { mode: 0o600 });
    fs.renameSync(tmp, this.file);
    try { fs.chmodSync(this.file, 0o600); } catch {}
    this.mtime = fs.statSync(this.file).mtimeMs;
  }

  // Ranked matches [{who, sim}] for a cluster embedding (same model and size only).
  match(emb, model) {
    const out = [];
    for (const p of Object.values(this.load().people)) {
      if (!Array.isArray(p.centroid) || p.centroid.length !== emb.length) continue;
      if (model && p.model && p.model !== model) continue;
      out.push({ who: p.who, sim: cosine(emb, p.centroid) });
    }
    return out.sort((a, b) => b.sim - a.sim);
  }

  // Decision rule: best >= minSim and best - second >= minMargin.
  decide(emb, model, { minSim = 0.5, minMargin = 0.1 } = {}) {
    const r = this.match(emb, model);
    if (!r.length) return { accepted: false, best: null, sim: null, margin: null };
    const best = r[0]; const second = r[1]?.sim ?? 0;
    const margin = best.sim - Math.max(0, second);
    return { accepted: best.sim >= minSim && margin >= minMargin, best: best.who, sim: +best.sim.toFixed(3), margin: +margin.toFixed(3) };
  }

  // Add or replace this cluster's sample for a person; centroid = duration-weighted mean.
  learn(who, emb, dur, { model = null, sampleKey }) {
    const d = this.load();
    const k = key(who);
    const now = new Date().toISOString();
    const p = d.people[k] || (d.people[k] = { who, model, dim: emb.length, centroid: [], seconds: 0, samples: [], created: now });
    if (p.dim && p.dim !== emb.length) { p.samples = []; p.dim = emb.length; } // model changed: start over
    p.who = who; p.model = model || p.model || null;
    p.samples = p.samples.filter((s) => s.key !== sampleKey);
    p.samples.push({ key: sampleKey, dur: +Number(dur).toFixed(1), at: now, emb: normalize(emb).map((x) => +x.toFixed(6)) });
    p.samples = p.samples.slice(-this.maxSamples);
    this.recompute(p);
    p.updated = now;
    this.save();
    return { who: p.who, seconds: p.seconds, samples: p.samples.length };
  }

  // A cluster renamed to someone else: its sample leaves the other people.
  unlearn(sampleKey, exceptWho = null) {
    const d = this.load(); let changed = false;
    for (const [k, p] of Object.entries(d.people)) {
      if (exceptWho && k === key(exceptWho)) continue;
      const before = p.samples.length;
      p.samples = p.samples.filter((s) => s.key !== sampleKey);
      if (p.samples.length !== before) { changed = true; if (p.samples.length) this.recompute(p); else delete d.people[k]; }
    }
    if (changed) this.save();
    return changed;
  }

  recompute(p) {
    const dim = p.samples[0]?.emb.length || 0;
    const sum = new Array(dim).fill(0);
    let secs = 0;
    for (const s of p.samples) { const w = Math.max(0.1, s.dur); secs += s.dur; for (let i = 0; i < dim; i++) sum[i] += s.emb[i] * w; }
    p.centroid = normalize(sum).map((x) => +x.toFixed(6));
    p.seconds = +secs.toFixed(1);
    p.dim = dim;
  }

  forget(who) {
    const d = this.load(); const k = key(who);
    const hit = d.people[k] || Object.entries(d.people).find(([, p]) => key(p.who).split(' ')[0] === k)?.[1];
    if (!hit) return false;
    for (const [kk, p] of Object.entries(d.people)) if (p === hit) delete d.people[kk];
    this.save();
    return true;
  }

  // For the API and the panel: never the vectors.
  list() {
    return Object.values(this.load().people).map((p) => ({ who: p.who, seconds: p.seconds, samples: p.samples.length, model: p.model, created: p.created, updated: p.updated }))
      .sort((a, b) => a.who.localeCompare(b.who));
  }
}
