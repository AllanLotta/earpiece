import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { Timeline, splitFinal } from './speakers.js';

// Post-call pass. At stop, when the capture recorded the call
// (`<base>.them.m4a`), the server runs `cfg.post.cmd` (default: the capture
// binary with `--post-diar <audio>`), with a time limit, and reads the
// `spk` / `voice` lines it prints (src "post", times in the audio file's
// clock). File time + rec offset = capture time. Failure or timeout: the
// live transcript stays, and the reason is logged.

// The capture binary inside the app bundle that `app/build.sh` makes.
export const DEFAULT_APP_BIN = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../app/build/Earpiece.app/Contents/MacOS/Earpiece');

export function postCommand(cfg, audio) {
  const cmd = Array.isArray(cfg.post?.cmd) && cfg.post.cmd.length ? cfg.post.cmd : [DEFAULT_APP_BIN, '--post-diar', '{audio}'];
  const args = cmd.slice(1).map((a) => String(a).replace('{audio}', audio));
  if (!cmd.some((a) => String(a).includes('{audio}'))) args.push(audio);
  return { bin: cmd[0], args };
}

// Runs the command; resolves {ok, segs, voices, ms, error}. Never rejects.
export function runPost({ bin, args, timeoutMs = 120000, maxLines = 200000 }) {
  return new Promise((resolve) => {
    const t0 = performance.now();
    const segs = []; const voices = []; let buf = ''; let lines = 0; let err = ''; let done = false; let sawBye = false;
    if (!fs.existsSync(bin)) return resolve({ ok: false, error: `command not found: ${bin}`, segs, voices, ms: 0 });
    let p;
    try { p = spawn(bin, args, { stdio: ['ignore', 'pipe', 'pipe'] }); } catch (e) { return resolve({ ok: false, error: e.message, segs, voices, ms: 0 }); }
    const finish = (r) => { if (done) return; done = true; clearTimeout(timer); resolve({ ...r, segs, voices, ms: Math.round(performance.now() - t0) }); };
    const timer = setTimeout(() => { try { p.kill('SIGKILL'); } catch {} finish({ ok: false, error: `timed out (${Math.round(timeoutMs / 1000)} s)` }); }, timeoutMs);
    const onLine = (line) => {
      if (++lines > maxLines) return;
      let m; try { m = JSON.parse(line); } catch { return; }
      const num = (x) => typeof x === 'number' && Number.isFinite(x);
      if (m.type === 'spk' && num(m.t0) && num(m.t1) && m.t1 >= m.t0 && typeof m.spk === 'string') segs.push({ t0: m.t0, t1: m.t1, spk: m.spk, conf: num(m.conf) ? m.conf : 1, src: 'post' });
      else if (m.type === 'voice' && typeof m.spk === 'string' && Array.isArray(m.emb) && m.emb.every(num)) voices.push({ spk: m.spk, dur: num(m.dur) ? m.dur : 0, model: m.model || null, emb: m.emb });
      else if (m.type === 'bye') sawBye = true;
    };
    p.stdout.setEncoding('utf8');
    p.stdout.on('data', (d) => { buf += d; let i; while ((i = buf.indexOf('\n')) >= 0) { const l = buf.slice(0, i).trim(); buf = buf.slice(i + 1); if (l) onLine(l); } });
    p.stderr.on('data', (d) => { err = (err + d).slice(-800); });
    p.on('error', (e) => finish({ ok: false, error: e.message }));
    p.on('close', (code) => {
      if (buf.trim()) onLine(buf.trim());
      if (code === 0 && segs.length) finish({ ok: true, bye: sawBye });
      else finish({ ok: false, error: code !== 0 ? `exited with ${code}${err ? `: ${err.replace(/\s+/g, ' ').slice(-200)}` : ''}` : 'no segments' });
    });
  });
}

// Names for the post-pass clusters. Order of trust: a live cluster named by
// click that the post cluster overlaps most > the voice bank on the post
// embedding > a live cluster named by voice. Unnamed: the live cluster's
// "Them N" when it maps to one, else a new number.
export function namePostClusters({ timeline, live, voices = [], voiceDb = null, rule = {}, isMe = () => false }) {
  const out = new Map(); // post spk -> {label, who, src, from}
  const postSpk = [...new Set(timeline.segs.map((s) => s.spk))];
  let nextN = Math.max(0, ...[...live.clusters.values()].map((c) => c.n)) + 1;
  for (const P of postSpk) {
    // Overlap of this post cluster with each live cluster.
    const ov = new Map();
    for (const s of timeline.segs) {
      if (s.spk !== P) continue;
      for (const [L, v] of live.timeline.cover(s.t0, s.t1)) ov.set(L, (ov.get(L) || 0) + v);
    }
    const bestL = [...ov.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? null;
    const L = bestL ? live.clusters.get(bestL) : null;
    const v = voices.find((x) => x.spk === P);
    const byVoice = v && voiceDb ? voiceDb.decide(v.emb, v.model, rule) : null;
    let who = null; let src = null;
    if (L && L.who && L.src === 'click') { who = L.who; src = 'click'; }
    else if (byVoice && byVoice.accepted && !isMe(byVoice.best)) { who = byVoice.best; src = 'voice'; }
    else if (L && L.who) { who = L.who; src = L.src; }
    const label = who ? who.split(' ')[0] : L ? `Them ${L.n}` : `Them ${nextN++}`;
    out.set(P, { label, who, src, from: bestL, sim: byVoice?.sim ?? null });
  }
  return out;
}

// The transcript lines of one "them" turn under the post timeline: each
// part (a final) is split at speaker changes by its words, then consecutive
// pieces of the same speaker are joined. at = turn.at + (t0 - turn.t0).
export function postLines(turn, timeline, names, opts) {
  const parts = turn.parts && turn.parts.length ? turn.parts : [{ t0: turn.t0, t1: turn.t1, text: turn.text }];
  const pieces = [];
  for (const p of parts) for (const q of splitFinal(p, timeline, opts)) pieces.push(q);
  const groups = [];
  for (const q of pieces) {
    const g = groups[groups.length - 1];
    if (g && (q.spk === g.spk || !q.spk)) { g.texts.push(q.text); } else groups.push({ spk: q.spk, t0: q.t0, texts: [q.text] });
  }
  const base = typeof turn.t0 === 'number' ? turn.t0 : 0;
  return groups.map((g) => ({
    at: Math.max(0, turn.at + ((typeof g.t0 === 'number' ? g.t0 : base) - base)),
    label: g.spk ? (names.get(g.spk)?.label || 'Them') : (turn.who || 'Them'),
    text: g.texts.join(' ').replace(/\s+/g, ' ').trim(),
  }));
}

export function postTimeline(segs, offset) {
  const tl = new Timeline();
  for (const s of segs) tl.add({ ...s, t0: s.t0 + offset, t1: s.t1 + offset });
  return tl;
}
