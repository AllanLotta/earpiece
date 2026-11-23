#!/usr/bin/env node
// Plays a capture fixture (.jsonl) over TCP exactly like Earpiece.app would.
//   node tools/fake-capture.mjs fixtures/smoke.jsonl [--speed 1] [--port 4517]
//        [--cut-at 12]      close the socket at 12 s without "bye" (disconnect test)
//        [--no-bye]         skip the final bye line
// Prints what the server sends back ({"type":"stop"}, set_locale).
import net from 'node:net';
import fs from 'node:fs';

const argv = process.argv.slice(2);
const opt = (k, d) => { const i = argv.indexOf(k); return i >= 0 ? argv[i + 1] : d; };
const file = argv.find((a) => !a.startsWith('--') && !/^\d/.test(a));
const speed = Number(opt('--speed', 1)) || 1;
const port = Number(opt('--port', 4517));
const cutAt = opt('--cut-at', null);
const noBye = argv.includes('--no-bye');
if (!file) { console.error('usage: fake-capture.mjs <fixture.jsonl> [--speed 1] [--port 4517] [--cut-at s] [--no-bye]'); process.exit(2); }

const items = fs.readFileSync(file, 'utf8').split('\n').filter((l) => l.trim()).map((l) => {
  try { const m = JSON.parse(l); const at = m.at ?? 0; delete m.at; return { at, m }; } catch { return { at: null, raw: l }; }
});

function connect(tries = 0) {
  const sock = net.connect(port, '127.0.0.1');
  sock.on('error', (e) => {
    if (tries < 30) { setTimeout(() => connect(tries + 1), 1000); return; }
    console.error('server unreachable:', e.message); process.exit(1);
  });
  sock.on('connect', () => play(sock));
}

function play(sock) {
  const t0 = Date.now();
  let lastAt = 0;
  sock.setEncoding('utf8');
  sock.on('data', (d) => process.stdout.write(`server -> ${d}`));
  for (const it of items) {
    const at = it.at ?? lastAt; lastAt = at;
    if (cutAt != null && at > Number(cutAt)) break;
    if (noBye && it.m?.type === 'bye') continue;
    setTimeout(() => { if (!sock.destroyed) sock.write((it.raw ?? JSON.stringify(it.m)) + '\n'); }, Math.max(0, (at * 1000) / speed - (Date.now() - t0)));
  }
  const endAt = cutAt != null ? Number(cutAt) : lastAt;
  setTimeout(() => {
    if (cutAt != null) { console.log(`cutting the connection at ${cutAt}s (no bye)`); sock.destroy(); }
    else sock.end();
    setTimeout(() => process.exit(0), 300);
  }, (endAt * 1000) / speed + 200);
}

connect();
