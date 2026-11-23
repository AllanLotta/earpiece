// Who spoke inside "them".
//
// The capture sends closed speaker segments ({"type":"spk", t0, t1, spk})
// and, per cluster, a voice embedding ({"type":"voice", spk, dur, emb}).
// This module keeps:
//   - the timeline: segments in capture time; a final (or a turn, or one
//     word) gets the speaker that covers most of its [t0, t1];
//   - the clusters: S1..S8 of this capture, with a display name ("Maya",
//     or "Them 2" in order of first appearance), where the name came from
//     (click > voice) and weak name suggestions from vocatives;
//   - the split of one final that crosses a speaker change (needs `words`).
// With no `spk` at all nothing here is used and the server behaves as before.

export class Timeline {
  constructor() { this.segs = []; this.maxLen = 0; }

  add(seg) {
    const s = { t0: seg.t0, t1: seg.t1, spk: String(seg.spk), conf: typeof seg.conf === 'number' ? seg.conf : 1, src: seg.src || 'diar' };
    // Keep t0 order (segments arrive about in order; overlap is allowed).
    let i = this.segs.length;
    while (i > 0 && this.segs[i - 1].t0 > s.t0) i--;
    this.segs.splice(i, 0, s);
    this.maxLen = Math.max(this.maxLen, s.t1 - s.t0);
    if (this.segs.length > 20000) this.segs.splice(0, this.segs.length - 20000);
    return s;
  }

  get size() { return this.segs.length; }

  // Overlap per speaker over [t0, t1], weighted by confidence.
  cover(t0, t1) {
    const out = new Map();
    if (!(t1 >= t0)) return out;
    // A zero-length range (one short word) still gets the segment it falls in.
    const a = t0; const b = t1 > t0 ? t1 : t0 + 0.01;
    for (let i = this.segs.length - 1; i >= 0; i--) {
      const s = this.segs[i];
      if (s.t0 >= b) continue;
      if (s.t0 < a - this.maxLen - 1) break;
      const ov = Math.min(b, s.t1) - Math.max(a, s.t0);
      if (ov > 0) out.set(s.spk, (out.get(s.spk) || 0) + ov * s.conf);
    }
    return out;
  }

  // {spk, share} of the dominant speaker, or null when nothing covers it.
  labelAt(t0, t1) {
    const c = this.cover(t0, t1);
    let best = null; let total = 0;
    for (const [spk, v] of c) { total += v; if (!best || v > best.v) best = { spk, v }; }
    return best ? { spk: best.spk, share: +(best.v / total).toFixed(2) } : null;
  }

  // Nearest segment within maxGap seconds (a word in a small gap between segments).
  nearest(t, maxGap = 0.6) {
    let best = null;
    for (let i = this.segs.length - 1; i >= 0; i--) {
      const s = this.segs[i];
      if (s.t1 < t - this.maxLen - maxGap - 1) break;
      const d = t < s.t0 ? s.t0 - t : t > s.t1 ? t - s.t1 : 0;
      if (d <= maxGap && (!best || d < best.d)) best = { spk: s.spk, d };
    }
    return best ? best.spk : null;
  }
}

const num = (x) => typeof x === 'number' && Number.isFinite(x);

// Split a final at speaker changes using its word times. Each side must have
// at least `minSec` seconds or `minWords` words, else it stays with the
// dominant speaker. Returns [{t0, t1, text, words, spk}] (one item = no split).
export function splitFinal(final, timeline, { minSec = 1, minWords = 3 } = {}) {
  const whole = () => {
    const l = num(final.t0) && num(final.t1) ? timeline.labelAt(final.t0, final.t1) : null;
    return [{ t0: final.t0, t1: final.t1, text: final.text, words: final.words, spk: l?.spk ?? null }];
  };
  const W = Array.isArray(final.words) ? final.words : null;
  if (!W || W.length < 2 || !timeline.size) return whole();
  const labels = W.map(([a, b]) => timeline.labelAt(a, b)?.spk ?? timeline.nearest((a + b) / 2));
  // Unknown words join the run before them (or after, at the start).
  for (let i = 1; i < labels.length; i++) if (labels[i] == null) labels[i] = labels[i - 1];
  for (let i = labels.length - 2; i >= 0; i--) if (labels[i] == null) labels[i] = labels[i + 1];
  if (labels[0] == null) return whole();
  let runs = [];
  for (let i = 0; i < W.length; i++) {
    const r = runs[runs.length - 1];
    if (r && r.spk === labels[i]) r.b = i + 1; else runs.push({ spk: labels[i], a: i, b: i + 1 });
  }
  const dur = (r) => W[r.b - 1][1] - W[r.a][0];
  const ok = (r) => dur(r) >= minSec || r.b - r.a >= minWords;
  // Merge the smallest run that is too short into its bigger neighbour, until all pass.
  while (runs.length > 1) {
    let k = -1;
    for (let i = 0; i < runs.length; i++) if (!ok(runs[i]) && (k < 0 || dur(runs[i]) < dur(runs[k]))) k = i;
    if (k < 0) break;
    const prev = runs[k - 1]; const next = runs[k + 1];
    const into = !prev ? next : !next ? prev : (dur(prev) >= dur(next) ? prev : next);
    into.a = Math.min(into.a, runs[k].a); into.b = Math.max(into.b, runs[k].b);
    runs.splice(k, 1);
    // Neighbours of the same speaker become one run.
    runs = runs.reduce((acc, r) => { const l = acc[acc.length - 1]; if (l && l.spk === r.spk) l.b = r.b; else acc.push(r); return acc; }, []);
  }
  if (runs.length === 1) return [{ t0: final.t0, t1: final.t1, text: final.text, words: W, spk: runs[0].spk }];
  return runs.map((r) => {
    const ws = W.slice(r.a, r.b);
    return { t0: ws[0][0], t1: ws[ws.length - 1][1], text: ws.map((w) => w[2]).join(' ').replace(/\s+([,.?!;:])/g, '$1').trim(), words: ws, spk: r.spk };
  });
}

// Clusters of one capture session (S1..S8) and their names.
export class Speakers {
  constructor() { this.reset(); }

  reset() {
    this.timeline = new Timeline();
    this.clusters = new Map(); // spk -> cluster
    this.order = 0;
    this.version = 0;          // bumps on every name change (workers get a delta)
    this.changes = [];         // [{version, spk, from, to}]
    this.pendingNext = [];     // vocatives waiting for the next speaker
  }

  get active() { return this.timeline.size > 0 || this.clusters.size > 0; }

  cluster(spk) {
    let c = this.clusters.get(spk);
    if (!c) {
      c = { spk, n: ++this.order, who: null, src: null, sim: null, margin: null, dur: 0, voiceDur: 0, emb: null, model: null, votes: {}, noLearn: false, firstAt: null };
      this.clusters.set(spk, c);
    }
    return c;
  }

  segment(m) {
    const s = this.timeline.add(m);
    const isNew = !this.clusters.has(s.spk);
    const c = this.cluster(s.spk);
    c.dur = +(c.dur + (s.t1 - s.t0)).toFixed(2);
    if (c.firstAt == null) c.firstAt = s.t0;
    return { seg: s, isNew };
  }

  // "Maya" for a named cluster (first name), "Them 2" otherwise, "Them" with no label.
  display(spk) {
    if (!spk) return 'Them';
    const c = this.clusters.get(spk);
    if (!c) return 'Them';
    return c.who ? shortName(c.who) : `Them ${c.n}`;
  }

  setName(spk, who, src, extra = {}) {
    const c = this.cluster(spk);
    const from = c.who;
    c.who = who || null;
    c.src = who ? src : null;
    Object.assign(c, extra);
    if (from !== c.who) { this.version++; this.changes.push({ version: this.version, spk, from: from ? shortName(from) : `Them ${c.n}`, to: this.display(spk) }); }
    return from !== c.who;
  }

  // Weak vote from a vocative ("thanks, Maya" -> previous speaker).
  vote(spk, name) {
    const c = this.clusters.get(spk);
    if (!c || c.who) return false;
    c.votes[name] = (c.votes[name] || 0) + 1;
    return true;
  }

  suggestion(c) {
    const e = Object.entries(c.votes).sort((a, b) => b[1] - a[1]);
    return e.length ? { who: e[0][0], votes: e[0][1] } : null;
  }

  list() {
    return [...this.clusters.values()].sort((a, b) => a.n - b.n).map((c) => ({
      spk: c.spk, label: this.display(c.spk), who: c.who, src: c.src, sim: c.sim, margin: c.margin,
      dur: +c.dur.toFixed(1), voiceDur: c.voiceDur, hasVoice: !!c.emb, suggestion: c.who ? null : this.suggestion(c),
    }));
  }
}

export const shortName = (who) => String(who || '').trim().split(/\s+/)[0] || '';
