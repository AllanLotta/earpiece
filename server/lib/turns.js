import { EventEmitter } from 'node:events';

const OTHER = { me: 'them', them: 'me' };
const num = (x) => typeof x === 'number' && Number.isFinite(x);

// Merges finals of the same speaker into turns.
// A turn closes after `pauseMs` with no new final from that speaker, or when
// the other speaker produces a final. A partial from the same speaker means
// they are still talking, so it holds the turn open (at most `partialHoldMs`
// after the last partial update). Partials are for display only.
//
// A "them" final may carry `spk` (speaker cluster). A final of
// another known speaker closes the open "them" turn (reason speaker_change),
// like a channel change. A label that arrives after the final goes through
// relabel(): it can split the open turn at the change. Each turn carries its
// `parts` (the finals, with times, words and spk) and its `spk`.
//
// Events: 'turn' {speaker, t0, t1, text, reason, spk, parts}, 'live' {speaker, text}
export class TurnAssembler extends EventEmitter {
  constructor({ pauseMs = 1200, partialHoldMs = 3000 } = {}) {
    super();
    this.pauseMs = pauseMs;
    this.partialHoldMs = partialHoldMs;
    this.speed = 1;
    this.open = { me: null, them: null };
    this.partials = { me: null, them: null };
    this.timers = { me: null, them: null };
    this.held = [];
  }

  setSpeed(speed) { this.speed = speed > 0 ? speed : 1; }

  liveText(sp) {
    const o = this.open[sp]; const p = this.partials[sp];
    const parts = [];
    if (o) parts.push(...o.texts);
    if (p && (!o || p.seg > o.lastSeg)) parts.push(p.text);
    return parts.join(' ').trim();
  }

  emitLive(sp) { this.emit('live', { speaker: sp, text: this.liveText(sp) }); }

  partial(msg) {
    const sp = msg.speaker;
    const o = this.open[sp];
    if (o && msg.seg <= o.lastSeg) return; // late partial for a closed segment
    this.partials[sp] = { seg: msg.seg, text: String(msg.text || '').trim(), at: Date.now() };
    if (o) this.arm(sp);
    this.emitLive(sp);
    this.emit('partial', { speaker: sp, seg: msg.seg, text: this.partials[sp].text });
  }

  final(msg) {
    const sp = msg.speaker;
    const text = String(msg.text || '').trim(); // empty final (echo dropped): closes a seg, never a turn
    const num = (x) => typeof x === 'number' && Number.isFinite(x);
    // Speaker change closes the other side's turn, unless this final is
    // speech that overlapped it ("me" finals can arrive ~1.5 s late).
    // An overlap turn (a backchannel said while this side was talking) does not
    // end this side's turn either.
    const oo = this.open[OTHER[sp]];
    const overlaps = oo && num(msg.t0) && num(oo.t1) && msg.t0 < oo.t1 - 0.3;
    if (oo && text && !overlaps && !oo.overlap) this.close(OTHER[sp], 'speaker_change');
    const p = this.partials[sp];
    if (p && p.seg <= msg.seg) this.partials[sp] = null;
    if (!text) { this.emitLive(sp); return; }
    let o = this.open[sp];
    // A real pause in audio time (final t0/t1 are per word) starts a new turn,
    // even if partials kept the wall-clock timer from firing.
    if (o && num(msg.t0) && num(o.t1) && msg.t0 - o.t1 >= this.pauseMs / 1000) { this.close(sp, 'pause'); o = null; }
    // Another known speaker inside "them" closes the turn, like a channel change.
    const spk = msg.spk || null;
    if (o && spk && o.spk && spk !== o.spk) { this.close(sp, 'speaker_change'); o = null; }
    if (!o) o = this.open[sp] = { speaker: sp, t0: msg.t0, t1: msg.t1, texts: [], parts: [], lastSeg: -1, overlap: !!overlaps, spk: null };
    o.texts.push(text);
    o.parts.push({ t0: msg.t0, t1: msg.t1, text, seg: msg.seg ?? 0, spk, ...(msg.words ? { words: msg.words } : {}) });
    if (!o.spk && spk) o.spk = spk;
    o.t1 = msg.t1;
    o.lastSeg = Math.max(o.lastSeg, msg.seg ?? 0);
    this.arm(sp);
    this.emitLive(sp);
    // Every non-empty final, with the whole open turn so far (speculative answers)
    // and its finals (the detection reads the recent ones, not the whole turn).
    this.emit('final', { speaker: sp, seg: msg.seg ?? 0, t1: msg.t1, text, spk, turnText: o.texts.join(' ').replace(/\s+/g, ' ').trim(), parts: o.parts.slice(), at: performance.now() });
  }

  // A speaker label arrived (maybe after its final). label(t0, t1) -> spk | null.
  // The open "them" turn: its parts are relabelled; if they now hold two
  // speakers, the earlier ones close as their own turn(s) and the last
  // speaker's parts stay open. Returns true if something changed.
  // split(part) -> [pieces] re-splits a final with word times that now
  // crosses a change (its labels came after it).
  relabel(label, split = null) {
    const o = this.open.them; if (!o) return false;
    let changed = false;
    if (split) {
      const out = [];
      for (const p of o.parts) {
        const ps = p.words && p.words.length > 1 ? split(p) : [p];
        if (ps.length > 1) { changed = true; for (const q of ps) out.push({ ...q, seg: p.seg }); } else out.push(p);
      }
      o.parts = out;
      o.texts = out.map((p) => p.text);
    }
    for (const p of o.parts) {
      const l = num(p.t0) && num(p.t1) ? label(p.t0, p.t1) : null;
      if (l && l !== p.spk) { p.spk = l; changed = true; }
    }
    if (!changed) return false;
    // Unknown parts belong to the group before them.
    const groups = [];
    for (const p of o.parts) {
      const g = groups[groups.length - 1];
      if (g && (!p.spk || !g.spk || p.spk === g.spk)) { g.parts.push(p); if (!g.spk) g.spk = p.spk; } else groups.push({ spk: p.spk, parts: [p] });
    }
    o.spk = groups[groups.length - 1].spk || o.spk;
    if (groups.length < 2) { if (!o.spk) o.spk = groups[0].spk; return true; }
    const last = groups.pop();
    for (const g of groups) {
      const turn = this.makeTurn('them', { t0: g.parts[0].t0, t1: g.parts[g.parts.length - 1].t1, texts: g.parts.map((p) => p.text), parts: g.parts, spk: g.spk }, 'speaker_change');
      this.emit('turn', turn);
    }
    Object.assign(o, { t0: last.parts[0].t0, texts: last.parts.map((p) => p.text), parts: last.parts, spk: last.spk });
    this.emitLive('them');
    return true;
  }

  makeTurn(sp, o, reason) {
    return { speaker: sp, t0: o.t0, t1: o.t1, text: o.texts.join(' ').replace(/\s+/g, ' ').trim(), reason, closedAt: performance.now(), spk: o.spk || null, parts: o.parts || [] };
  }

  // A newer segment of this speaker is being spoken right now (a partial past
  // the last final): the speaker has kept talking.
  speaking(sp, afterSeg) {
    const p = this.partials[sp];
    return !!(p && p.text && p.seg > afterSeg);
  }

  arm(sp, ms = this.pauseMs) {
    clearTimeout(this.timers[sp]);
    this.timers[sp] = setTimeout(() => this.onTimer(sp), ms / this.speed);
  }

  onTimer(sp) {
    const o = this.open[sp]; if (!o) return;
    const p = this.partials[sp];
    if (p && p.seg > o.lastSeg) {
      const age = (Date.now() - p.at) * this.speed;
      if (age < this.partialHoldMs) return this.arm(sp, Math.max(150, Math.min(this.pauseMs, this.partialHoldMs - age)));
    }
    this.close(sp, 'pause');
  }

  close(sp, reason) {
    const o = this.open[sp]; if (!o) return null;
    clearTimeout(this.timers[sp]);
    this.timers[sp] = null;
    this.open[sp] = null;
    const turn = this.makeTurn(sp, o, reason);
    // Keep turns in t0 order: if the other side has an open turn that started
    // earlier, hold this one until that closes.
    const oo = this.open[OTHER[sp]];
    if (oo && typeof oo.t0 === 'number' && typeof turn.t0 === 'number' && oo.t0 < turn.t0) this.held.push(turn);
    else { this.emit('turn', turn); this.releaseHeld(); }
    this.emitLive(sp);
    return turn;
  }

  releaseHeld() {
    if (!this.held.length) return;
    const ready = this.held.filter((t) => { const oo = this.open[OTHER[t.speaker]]; return !(oo && oo.t0 < t.t0); });
    this.held = this.held.filter((t) => !ready.includes(t));
    for (const t of ready.sort((a, b) => a.t0 - b.t0)) this.emit('turn', t);
  }

  flushAll(reason = 'flush') {
    const order = ['them', 'me'].filter((sp) => this.open[sp]).sort((a, b) => (this.open[a].t0 ?? 0) - (this.open[b].t0 ?? 0));
    for (const sp of order) this.close(sp, reason);
    for (const sp of ['them', 'me']) { this.partials[sp] = null; this.emitLive(sp); }
    this.releaseHeld();
  }

  reset() {
    this.held = [];
    for (const sp of ['me', 'them']) { clearTimeout(this.timers[sp]); this.open[sp] = null; this.partials[sp] = null; }
  }
}
