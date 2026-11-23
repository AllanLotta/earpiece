// Second echo barrier, on text. Without headphones the loudspeaker leaks into
// the mic; the capture's echo gate drops most of it, but pieces still come in
// as "me" finals (in tests, about 3 a minute on laptop speakers). Such a
// final is said while "them" is talking, and most of its words are in what
// "them" said at that same time. The user's real speech over "them" rarely
// repeats them word for word, and their answers come after "them" stops.
//
// A "me" final that overlaps "them" speech in time waits (up to holdMs) while a
// "them" partial is still open: the "them" final for the same audio often
// arrives after the echo. Order is kept: a later "me" final never passes an
// earlier one that is still waiting.
//
// Times are the capture's clock (t0/t1, seconds), shared by both streams of one
// app process; reset() on a new meeting or a capture drop.

const WORD = /[\p{L}\p{N}']+/gu;
export const words = (s) => String(s || '').toLowerCase().match(WORD) || [];
const num = (x) => typeof x === 'number' && Number.isFinite(x);

export class EchoText {
  // partial() -> current "them" partial text (or ''); speed() -> replay speed.
  constructor({ enabled = true, holdMs = 3000, padSec = 1, minOverlap = 0.5, keepSec = 90 } = {}, { partial = () => '', speed = () => 1 } = {}) {
    Object.assign(this, { enabled, holdMs, padSec, minOverlap, keepSec, partial, speed });
    this.them = [];
    this.queue = [];
    this.timer = null;
    this.dropped = 0;
  }

  reset() { clearTimeout(this.timer); this.timer = null; this.them = []; this.queue = []; this.dropped = 0; }

  // A "them" final (after the split by speaker).
  onThem(f) {
    if (!this.enabled || !f.text || !num(f.t0) || !num(f.t1)) return;
    this.them.push({ t0: f.t0, t1: f.t1, words: words(f.text) });
    const cut = f.t1 - this.keepSec;
    while (this.them.length && this.them[0].t1 < cut) this.them.shift();
    this.pump();
  }

  // A "me" final. pass(f) gets it if it is speech, drop(f, ratio) if echo.
  onMe(f, pass, drop) {
    if (!this.enabled || !f.text || !words(f.text).length || !num(f.t0) || !num(f.t1)) {
      if (!this.queue.length) return pass(f);
      this.queue.push({ f, pass, drop, at: Date.now(), plain: true });
      return this.pump();
    }
    this.queue.push({ f, pass, drop, at: Date.now() });
    this.pump();
  }

  // Overlap ratio of a "me" final with "them" speech at that time; null when
  // "them" said nothing then.
  ratio(f, withPartial) {
    const near = this.them.filter((t) => t.t0 - this.padSec < f.t1 && t.t1 + this.padSec > f.t0);
    const pool = new Set(near.flatMap((t) => t.words));
    const p = withPartial ? words(this.partial()) : [];
    for (const w of p) pool.add(w);
    if (!near.length && !p.length) return null;
    const ws = words(f.text);
    return ws.filter((w) => pool.has(w)).length / ws.length;
  }

  // Decide the head of the queue while it can be decided.
  pump(force = false) {
    clearTimeout(this.timer); this.timer = null;
    const hold = this.holdMs / (this.speed() || 1);
    while (this.queue.length) {
      const q = this.queue[0];
      if (!q.plain) {
        const open = !!this.partial();
        const r = this.ratio(q.f, open);
        if (r != null && r >= this.minOverlap) { this.queue.shift(); this.dropped++; q.drop(q.f, r); continue; }
        const left = hold - (Date.now() - q.at);
        // "them" is still mid-sentence: its final may hold this echo.
        if (open && left > 0 && !force && r != null) { this.timer = setTimeout(() => this.pump(), left); this.timer.unref?.(); return; }
      }
      this.queue.shift();
      q.pass(q.f);
    }
  }

  // End of meeting or a capture drop: decide everything now.
  flush() { this.pump(true); }
}
