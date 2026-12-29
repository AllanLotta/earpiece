import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { readBody, expandHome } from './util.js';

const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon', '.json': 'application/json' };

const SETTINGS_PANES = {
  mic: 'x-apple.systempreferences:com.apple.preference.security?Privacy_Microphone',
  screen: 'x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture',
};

function send(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(body);
}

// A web page open in the user's browser can send "simple" cross-site POSTs
// (text/plain, form) without a CORS preflight. Only a real application/json
// body (which forces a preflight we never approve) from our own origin, or
// from a non-browser client (no Origin / Sec-Fetch-Site), is accepted.
const isObj = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
const isJson = (ct) => String(ct || '').split(';')[0].trim().toLowerCase() === 'application/json';
function crossSite(req, allowedOrigins) {
  const o = req.headers.origin;
  if (o && !allowedOrigins.has(o)) return true;
  const sfs = req.headers['sec-fetch-site'];
  return !!sfs && sfs !== 'same-origin' && sfs !== 'none';
}

export function createHttp(cp, cfg, hooks = {}) {
  const allowedHosts = new Set([`127.0.0.1:${cfg.httpPort}`, `localhost:${cfg.httpPort}`]);
  const allowedOrigins = new Set([...allowedHosts].map((h) => `http://${h}`));

  const routes = {
    'GET /api/state': () => cp.snapshot(),
    // The menu needs status only. Never poll the transcript or the AI cards.
    'GET /api/menu': () => ({
      app: 'earpiece', id: cp.meeting?.id ?? null, closing: !!cp.stopping,
      seconds: Math.floor(cp.meeting?.elapsedSec() ?? 0), turns: cp.meeting?.turns.length ?? 0,
      connected: cp.capture.connected, replay: cp.meeting?.source === 'replay',
    }),
    'POST /api/meeting/note': (b) => {
      const m = cp.meeting;
      if (!m || m.closed || cp.stopping || m.id !== b.id) return { status: 409, error: 'Meeting changed.' };
      const text = typeof b.text === 'string' ? b.text.replace(/\s+/gu, ' ').trim() : '';
      if (!text || text.length > 2000) return { status: 400, error: 'Expected 1–2000 characters.' };
      const note = m.addUserNote(text);
      cp.bus.emit('meeting.note', note);
      return { ok: true, note };
    },
    'POST /api/action': (b) => cp.action(b),
    'POST /api/ask': (b) => cp.ask(b),
    'POST /api/auto': (b) => cp.setAuto(b.mode),
    'POST /api/locale': (b) => cp.setLocale(b.locale),
    'POST /api/meeting/start': (b) => cp.startMeeting({ title: b.title, agenda: b.agenda, participants: b.participants, type: b.type, record: b.record === true }),
    'POST /api/meeting/stop': (b) => b.id != null && b.id !== cp.meeting?.id
      ? { status: 409, error: 'Meeting changed.' }
      : cp.stopMeeting({ recap: b.recap !== false, stopCapture: b.stopCapture !== false }),
    'GET /api/vocab': () => cp.vocabState(),
    'POST /api/vocab/reload': () => cp.vocabReload(),
    'POST /api/vocab/fix': (b) => cp.vocabFix(b),
    // Who spoke inside "them"; the voice bank.
    'GET /api/speakers': () => cp.speakersState(),
    'POST /api/speaker/name': (b) => cp.nameSpeaker(b),
    'POST /api/voices/forget': (b) => cp.forgetVoice(b),
    // A saved .jsonl of protocol lines, played as if live. `path` is absolute
    // (the CLI resolves --fixture against the user's folder) or the name of a
    // file in server/fixtures. Its transcript always goes to replayOutputDir.
    'POST /api/replay': (b) => {
      if (typeof b.path !== 'string' || !b.path.trim()) return { error: 'path is required', status: 400 };
      const raw = expandHome(b.path.trim());
      const p = path.isAbsolute(raw) ? path.resolve(raw) : path.resolve(cfg.paths.fixtures, raw);
      if (!path.isAbsolute(raw) && path.relative(cfg.paths.fixtures, p).startsWith('..')) return { error: 'a relative path names a file in server/fixtures; use an absolute path for anything else', status: 400 };
      if (path.extname(p) !== '.jsonl') return { error: 'replay only takes .jsonl files', status: 400 };
      let real; try { real = fs.realpathSync(p); } catch { return { error: `file not found: ${p}`, status: 404 }; }
      if (path.extname(real) !== '.jsonl' || !fs.statSync(real).isFile()) return { error: 'replay only takes .jsonl files', status: 400 };
      const speed = b.speed ?? 1;
      if (typeof speed !== 'number' || !Number.isFinite(speed) || speed < 0) return { error: 'speed must be a number >= 0', status: 400 };
      if (b.participants !== undefined && typeof b.participants !== 'string' && !Array.isArray(b.participants)) return { error: 'participants must be a string or a list', status: 400 };
      if (cp.hub.session?.alive && cp.hub.session.source === 'tcp' && !b.force) return { error: 'The live capture is connected. Use force: true to replace it.', status: 409 };
      if (cp.meeting && cp.meeting.source !== 'replay' && !b.force) return { error: `A meeting is open ("${cp.meeting.title}"). The replay would go into it. Close it first, or use force: true.`, status: 409 };
      const s = cp.hub.replay(real, speed);
      if (b.participants) s.participants = b.participants;
      return { ok: true, file: p, speed: s.speed, lines: s.total, durationSec: Math.round(s.durationSec) };
    },
    'POST /api/open-settings': (b) => {
      const url = SETTINGS_PANES[b.pane];
      if (!url) return { error: 'unknown settings pane', status: 400 };
      execFile('/usr/bin/open', [url], () => {});
      return { ok: true };
    },
    'POST /api/shutdown': () => { setTimeout(() => hooks.shutdown?.('api'), 10); return { ok: true }; },
  };

  return http.createServer(async (req, res) => {
    try {
      if (!allowedHosts.has(req.headers.host || '')) return send(res, 403, { error: 'host not allowed' });
      const url = new URL(req.url, `http://${req.headers.host}`);
      if (url.pathname.startsWith('/api/') && crossSite(req, allowedOrigins)) return send(res, 403, { error: 'origin not allowed' });
      if (url.pathname === '/api/events' && req.method === 'GET') {
        // One synchronous snapshot on this connection only. Deltas always follow
        // the snapshot, even if the client reconnects while an answer streams.
        const initial = url.searchParams.get('snapshot') === '1'
          ? JSON.stringify({ ...cp.snapshot(), notes: cp.meeting?.notes.filter(n => n.user).map(n => n.user) || [], closing: !!cp.stopping })
          : null;
        cp.bus.attach(req, res);
        if (initial) res.write(`event: snapshot\ndata: ${initial}\n\n`);
        return;
      }
      const key = `${req.method} ${url.pathname}`;
      const h = routes[key];
      if (h) {
        if (req.method === 'POST' && !isJson(req.headers['content-type'])) return send(res, 415, { error: 'use Content-Type: application/json' });
        const body = req.method === 'POST' ? await readBody(req) : {};
        if (!isObj(body)) return send(res, 400, { error: 'the body must be a JSON object' });
        if (['POST /api/action', 'POST /api/ask'].includes(key) && body.id != null && body.id !== cp.meeting?.id) {
          return send(res, 409, { error: 'Meeting changed.' });
        }
        const out = await h(body);
        return send(res, out?.status || (out?.error ? 400 : 200), out);
      }
      if (req.method !== 'GET' && req.method !== 'HEAD') return send(res, 404, { error: 'not found' });
      let rel; try { rel = decodeURIComponent(url.pathname); } catch { return send(res, 400, { error: 'bad path' }); }
      if (rel === '/') rel = '/index.html';
      const file = path.join(cfg.paths.public, path.normalize(rel).replace(/^(\.\.[/\\])+/, ''));
      if (!file.startsWith(cfg.paths.public) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) return send(res, 404, { error: 'not found' });
      res.writeHead(200, {
        'Content-Type': MIME[path.extname(file)] || 'application/octet-stream',
        'Cache-Control': 'no-cache',
        'Content-Security-Policy': "default-src 'self'; connect-src 'self'; img-src 'self' data:; style-src 'self'; script-src 'self'; font-src 'self'",
      });
      fs.createReadStream(file).pipe(res);
    } catch (e) {
      send(res, e.status || 500, { error: e.message });
    }
  });
}
