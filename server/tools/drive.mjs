#!/usr/bin/env node
// End-to-end driver: listens to the SSE stream and drives the server like a
// user would, printing latency numbers and the generated answers.
//   node tools/drive.mjs smoke   [--base http://127.0.0.1:4518] [--tcp] [--speed 1]
//       replay smoke.jsonl; when the auto answer starts streaming, click "say"
//       (preemption); report turn-close->first text and click->first text.
//   node tools/drive.mjs buttons [--fixture smoke.jsonl] [--only answer,say]
//       open a meeting, replay the fixture fast, press every button in turn, stop.
//   node tools/drive.mjs demo    [--speed 1] [--click 120:recap,200:actions]
//       replay demo.jsonl and print every card; optional clicks at fixture seconds.
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const argv = process.argv.slice(2);
const mode = argv[0] || 'smoke';
const opt = (k, d) => { const i = argv.indexOf(k); return i >= 0 ? argv[i + 1] : d; };
const BASE = opt('--base', 'http://127.0.0.1:4518');
const speed = Number(opt('--speed', mode === 'buttons' ? 4 : 1));
const useTcp = argv.includes('--tcp');
const ingestPort = Number(opt('--ingest-port', new URL(BASE).port === '4518' ? 4517 : Number(new URL(BASE).port) - 1));

const post = async (p, body = {}) => {
  const r = await fetch(BASE + p, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const j = await r.json(); if (!r.ok) throw new Error(`${p}: ${j.error}`); return j;
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const T0 = performance.now();
const ts = () => `${((performance.now() - T0) / 1000).toFixed(2)}s`;

// ---- SSE ----
const listeners = [];
const cards = new Map();
function on(fn) { listeners.push(fn); return () => listeners.splice(listeners.indexOf(fn), 1); }
function waitFor(pred, ms = 60000, what = 'an event') {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => { off(); reject(new Error(`timed out waiting for ${what}`)); }, ms);
    const off = on((ev, d) => { const r = pred(ev, d); if (r) { clearTimeout(t); off(); resolve(r === true ? d : r); } });
  });
}
async function sse() {
  const r = await fetch(BASE + '/api/events');
  const dec = new TextDecoder(); let buf = '';
  (async () => {
    for await (const chunk of r.body) {
      buf += dec.decode(chunk, { stream: true });
      let i;
      while ((i = buf.indexOf('\n\n')) >= 0) {
        const block = buf.slice(0, i); buf = buf.slice(i + 2);
        const ev = /^event: (.*)$/m.exec(block)?.[1]; const data = /^data: (.*)$/m.exec(block)?.[1];
        if (!ev || !data) continue;
        const d = JSON.parse(data); const now = performance.now();
        if (ev === 'card.start') cards.set(d.id, { ...d, startAt: now, text: '' });
        if (ev === 'card.delta' && cards.has(d.id)) { const c = cards.get(d.id); if (d.replace) c.text = ''; if (d.text) { if (c.firstAt == null) c.firstAt = now; c.text += d.text; } }
        if (ev === 'card.done' && cards.has(d.id)) Object.assign(cards.get(d.id), { status: d.status, ttftMs: d.ttftMs, totalMs: d.totalMs, doneAt: now });
        for (const fn of [...listeners]) fn(ev, d);
      }
    }
  })().catch(() => {});
  await sleep(200);
}

function play(fixture) {
  if (useTcp) {
    const p = spawn(process.execPath, [path.join(HERE, 'fake-capture.mjs'), path.join(HERE, '..', 'fixtures', fixture), '--speed', String(speed), '--port', String(ingestPort)], { stdio: ['ignore', 'inherit', 'inherit'] });
    return p;
  }
  return post('/api/replay', { path: fixture, speed, force: mode === 'buttons' });
}

const show = (c) => `[${c.label}${c.auto ? ' auto' : ''}] status=${c.status} ttft(server)=${c.ttftMs}ms total=${c.totalMs}ms\n  > ${c.question || ''}\n  ${c.text.replace(/\n/g, '\n  ')}`;

async function smoke() {
  await sse();
  const st = await (await fetch(BASE + '/api/state')).json();
  if (st.meeting.open) await post('/api/meeting/stop', { recap: false });
  const meetingOpened = waitFor((ev, d) => ev === 'meeting' && d.open, 15000, 'the meeting to open');
  await play('smoke.jsonl');
  await meetingOpened;
  const autoStart = await waitFor((ev, d) => ev === 'card.start' && d.auto, 60000, 'an auto card');
  console.log(`${ts()} auto card ${autoStart.id}: "${autoStart.question}"`);
  await waitFor((ev, d) => ev === 'card.delta' && d.id === autoStart.id && d.text, 20000, 'the first auto text');
  await sleep(150);
  let manualId = null; let preemptAt = null; let manualFirst = null; let manualDone = null;
  const off = on((ev, d) => {
    if (ev === 'card.done' && d.id === autoStart.id && preemptAt == null) preemptAt = performance.now();
    if (ev === 'card.start' && !d.auto && !manualId) manualId = d.id;
    if (ev === 'card.delta' && d.id === manualId && d.text && manualFirst == null) manualFirst = performance.now();
    if (ev === 'card.done' && d.id === manualId) manualDone = performance.now();
  });
  const clickAt = performance.now();
  const r = await post('/api/action', { button: 'say' });
  const httpMs = performance.now() - clickAt;
  manualId = r.card.id;
  for (let i = 0; i < 300 && manualDone == null; i++) await sleep(100);
  off();
  const a = cards.get(autoStart.id); const m = cards.get(manualId);
  const done = { status: a.status };
  const preemptMs = preemptAt - clickAt; const clickToText = manualFirst - clickAt;
  console.log(`\n${show(a)}\n\n${show(m)}\n`);
  console.log(JSON.stringify({
    autoTurnCloseToFirstTextMs: a.ttftMs, autoStatus: done.status || done.error,
    clickHttpMs: Math.round(httpMs), clickToPreemptDoneMs: Math.round(preemptMs), clickToFirstTextSseMs: Math.round(clickToText), manualServerTtftMs: m.ttftMs,
  }));
  const closed = await waitFor((ev, d) => ev === 'meeting' && !d.open && !d.closing, 120000, 'the meeting to close');
  console.log(`${ts()} meeting saved: ${closed.last?.mdPath}`);
}

async function buttons() {
  await sse();
  const fixture = opt('--fixture', 'smoke.jsonl');
  const st = await (await fetch(BASE + '/api/state')).json();
  if (st.meeting.open) await post('/api/meeting/stop', { recap: false });
  await post('/api/meeting/start', { title: `buttons test ${fixture}` });
  await sleep(2500); // let the workers prime
  const endReplay = waitFor((ev, d) => ev === 'status' && d.capture && d.capture.connected === false, 600000, 'the replay to end');
  await post('/api/auto', { mode: 'off' });
  await play(fixture);
  await endReplay;
  const state = await (await fetch(BASE + '/api/state')).json();
  const only = opt('--only', null)?.split(',');
  const res = [];
  for (const b of state.buttons) {
    if (only && !only.includes(b.id)) continue;
    const t = performance.now();
    const r = await post('/api/action', { button: b.id });
    await waitFor((ev, d) => ev === 'card.done' && d.id === r.card.id, 120000, `button ${b.id}`);
    const c = cards.get(r.card.id);
    res.push({ id: b.id, lane: b.lane, clickToFirstTextMs: c.firstAt ? Math.round(c.firstAt - t) : null, totalMs: c.totalMs, status: c.status });
    console.log(`\n${show(c)}`);
    await sleep(300);
  }
  await post('/api/auto', { mode: 'questions' });
  const stop = await post('/api/meeting/stop', {});
  console.log('\n', JSON.stringify(res, null, 1));
  console.log(`\nFinal recap:\n${stop.recap}\n\nsaved to ${stop.mdPath}`);
}

async function demo() {
  await sse();
  const clicks = (opt('--click', '') || '').split(',').filter(Boolean).map((x) => { const [s, b] = x.split(':'); return { at: Number(s), b }; });
  on((ev, d) => {
    if (ev === 'transcript.turn') console.log(`${ts()} [${d.at.toFixed(0).padStart(3)}s] ${d.speaker === 'me' ? 'ME  ' : 'THEM'} ${d.text}`);
    if (ev === 'card.done') { const c = cards.get(d.id); if (c) console.log(`\n${ts()} ${show(c)}\n`); }
    if (ev === 'chips') console.log(`${ts()} chips: ${JSON.stringify(d.items)}`);
  });
  if (opt('--auto', null)) await post('/api/auto', { mode: opt('--auto') });
  const opened = waitFor((ev, d) => ev === 'meeting' && d.open, 15000, 'the meeting to open');
  await play('demo.jsonl');
  await opened;
  const start = performance.now();
  for (const c of clicks) {
    setTimeout(() => { console.log(`${ts()} CLICK ${c.b}`); post('/api/action', { button: c.b }).catch((e) => console.log(e.message)); }, (c.at * 1000) / speed - (performance.now() - start));
  }
  const closed = await waitFor((ev, d) => ev === 'meeting' && !d.open && !d.closing, 900000, 'the meeting to close');
  const all = [...cards.values()];
  const auto = all.filter((c) => c.auto && c.ttftMs != null).map((c) => c.ttftMs);
  console.log(JSON.stringify({ cards: all.length, autoTtftMs: auto, discarded: all.filter((c) => c.status === 'discarded').length, saved: closed.last?.mdPath }));
}

const fns = { smoke, buttons, demo };
if (!fns[mode]) { console.error('modes: smoke | buttons | demo'); process.exit(2); }
fns[mode]().then(() => process.exit(0), (e) => { console.error('FAILED:', e.message); process.exit(1); });
