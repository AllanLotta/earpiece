import net from 'node:net';
import fs from 'node:fs';
import { EventEmitter } from 'node:events';
import { log } from './util.js';

const TYPES = new Set(['hello', 'partial', 'final', 'level', 'status', 'bye', 'spk', 'voice']);
const num = (x) => typeof x === 'number' && Number.isFinite(x);
const label = (x) => typeof x === 'string' && x.length > 0 && x.length <= 32;

export function validate(m) {
  if (!m || typeof m !== 'object' || !TYPES.has(m.type)) return 'unknown type';
  if (m.type === 'partial' || m.type === 'final') {
    if (m.speaker !== 'me' && m.speaker !== 'them') return 'invalid speaker';
    if (typeof m.text !== 'string') return 'missing text';
  }
  if (m.type === 'level' && (m.speaker !== 'me' && m.speaker !== 'them')) return 'invalid speaker';
  // Speaker segments and voice embeddings of the "them" channel.
  if (m.type === 'spk') {
    if (m.speaker != null && m.speaker !== 'them') return 'spk only on the them channel';
    if (!num(m.t0) || !num(m.t1) || m.t1 < m.t0) return 'spk without t0/t1';
    if (!label(m.spk)) return 'spk without a label';
  }
  if (m.type === 'voice') {
    if (m.speaker != null && m.speaker !== 'them') return 'voice only on the them channel';
    if (!label(m.spk)) return 'voice without a label';
    if (!Array.isArray(m.emb) || m.emb.length < 8 || m.emb.length > 4096 || !m.emb.every(num)) return 'voice without an embedding';
    if (!num(m.dur)) return 'voice without dur';
  }
  // Bad word timings never cost the final: they are dropped, the text stays.
  if (m.type === 'final' && m.words != null) {
    if (!Array.isArray(m.words) || m.words.length > 2000 || !m.words.every((w) => Array.isArray(w) && num(w[0]) && num(w[1]) && typeof w[2] === 'string')) delete m.words;
  }
  return null;
}

// A capture session is one TCP connection (Earpiece.app) or one replay.
// The hub emits every valid capture message as 'message' (msg, session).
export class CaptureHub extends EventEmitter {
  constructor({ host, port }) {
    super();
    this.host = host; this.port = port;
    this.session = null;
    this.server = null;
    this.seq = 0;
  }

  listen() {
    return new Promise((resolve, reject) => {
      this.server = net.createServer((sock) => this.onConnection(sock));
      this.server.once('error', reject);
      this.server.listen(this.port, this.host, () => { this.server.off('error', reject); resolve(); });
    });
  }

  newSession(source, extra = {}) {
    const old = this.session;
    if (old && old.alive) {
      log(`[capture] new session (${source}) replaces the previous one (${old.source})`);
      old.alive = false;
      old.end?.('replaced');
    }
    const s = { id: ++this.seq, source, alive: true, connectedAt: Date.now(), hello: null, lines: 0, bad: 0, ...extra };
    this.session = s;
    return s;
  }

  // A connection becomes the capture session only when its first line is a
  // valid `hello`. Anything else (a stray client, or an HTTP request a web
  // page sends to this port with a JSONL body) is closed without touching
  // the live session, so it can neither kick the app off nor inject lines.
  onConnection(sock) {
    sock.setNoDelay(true);
    const remote = `${sock.remoteAddress}:${sock.remotePort}`;
    let s = null;
    let buf = '';
    sock.setEncoding('utf8');
    sock.setTimeout(10000, () => { if (!s) { log(`[capture] ${remote} sent no hello: closing`); sock.destroy(); } });
    const open = () => {
      s = this.newSession('tcp', {
        remote,
        send: (obj) => { if (!sock.destroyed) sock.write(JSON.stringify(obj) + '\n'); },
        end: () => sock.destroy(),
      });
      sock.setTimeout(0);
      log(`[capture] connected ${s.remote}`);
      this.emit('connect', s);
    };
    sock.on('data', (chunk) => {
      buf += chunk;
      if (buf.length > (s ? 4 << 20 : 64 << 10)) { log('[capture] huge line with no newline: dropping the buffer'); buf = ''; if (!s) sock.destroy(); }
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
        if (!line) continue;
        if (!s) {
          let m = null; try { m = JSON.parse(line); } catch {}
          if (!m || m.type !== 'hello') { log(`[capture] connection from ${remote} refused: the first line is not a hello (${line.slice(0, 60)})`); sock.destroy(); return; }
          open();
        }
        this.handleLine(s, line);
      }
    });
    const gone = (why) => {
      if (!s || s.closed) return; s.closed = true;
      const wasActive = this.session === s && s.alive;
      s.alive = false;
      log(`[capture] disconnected (${why})${s.gotBye ? '' : ' without bye'}`);
      if (wasActive) this.emit('disconnect', s, { bye: !!s.gotBye, why });
    };
    sock.on('end', () => gone('end'));
    sock.on('close', () => gone('close'));
    sock.on('error', (e) => gone(e.code || e.message));
  }

  handleLine(s, line) {
    s.lines++;
    let m;
    try { m = JSON.parse(line); } catch { return this.bad(s, line, 'invalid JSON'); }
    const err = validate(m);
    if (err) return this.bad(s, line, err);
    if (this.session !== s || !s.alive) return;
    if (m.type === 'bye') s.gotBye = true;
    this.emit('message', m, s);
  }

  bad(s, line, why) {
    s.bad++;
    log(`[capture] line ${s.lines} ignored (${why}): ${line.slice(0, 120)}`);
    this.emit('bad', s, { line: s.lines, why });
  }

  send(obj) {
    const s = this.session;
    if (s && s.alive && s.send) { s.send(obj); return true; }
    return false;
  }

  // Plays a saved .jsonl of capture messages as if it came from the app.
  // Optional `at` (seconds since start) sets the arrival time; without it,
  // partial/final use t1 and other lines reuse the previous time.
  replay(file, speed = 1) {
    const raw = fs.readFileSync(file, 'utf8');
    speed = Number(speed) > 0 ? Number(speed) : 20;
    const items = [];
    let lastAt = 0; let lineNo = 0;
    for (const line of raw.split('\n')) {
      lineNo++;
      if (!line.trim()) continue;
      let m = null; let at = lastAt;
      try {
        m = JSON.parse(line);
        if (typeof m.at === 'number') at = m.at;
        else if ((m.type === 'partial' || m.type === 'final' || m.type === 'spk') && typeof m.t1 === 'number') at = m.t1;
        delete m.at;
      } catch { m = null; }
      at = Math.max(at, lastAt);
      lastAt = at;
      items.push({ at, m, line, lineNo });
    }
    const timers = [];
    const s = this.newSession('replay', {
      file, speed, total: items.length, durationSec: lastAt / speed,
      send: (obj) => log(`[replay] server -> capture: ${JSON.stringify(obj)}`),
      end: () => { for (const t of timers) clearTimeout(t); },
    });
    this.emit('connect', s);
    const t0 = Date.now();
    for (const it of items) {
      timers.push(setTimeout(() => {
        if (!s.alive) return;
        s.lines = it.lineNo;
        if (!it.m) return this.bad(s, it.line, 'invalid JSON');
        const err = validate(it.m);
        if (err) return this.bad(s, it.line, err);
        if (it.m.type === 'bye') s.gotBye = true;
        this.emit('message', it.m, s);
      }, Math.max(0, it.at * 1000 / speed - (Date.now() - t0))));
    }
    timers.push(setTimeout(() => {
      if (!s.alive) return;
      s.alive = false;
      log(`[replay] done (${items.length} lines, ${s.bad} invalid)`);
      this.emit('disconnect', s, { bye: !!s.gotBye, why: 'replay_end' });
    }, lastAt * 1000 / speed + 50));
    return s;
  }

  close() {
    if (this.session) { this.session.alive = false; this.session.end?.('shutdown'); }
    return new Promise((r) => (this.server ? this.server.close(() => r()) : r()));
  }
}
