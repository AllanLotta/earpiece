// Second echo barrier on text (echotext.js): "me" finals that repeat what
// "them" was saying at the same time are dropped; the user's real speech passes.
import { TMP } from './helpers.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { EchoText } from '../lib/echotext.js';
import { loadConfig } from '../lib/config.js';
import { Copilot } from '../lib/copilot.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function rig(opts = {}) {
  let partial = '';
  const out = { pass: [], drop: [] };
  const e = new EchoText({ holdMs: 200, ...opts }, { partial: () => partial });
  const me = (t0, t1, text) => e.onMe({ speaker: 'me', t0, t1, text }, (f) => out.pass.push(f.text), (f) => out.drop.push(f.text));
  const them = (t0, t1, text) => e.onThem({ speaker: 'them', t0, t1, text });
  return { e, out, me, them, setPartial: (p) => { partial = p; } };
}

// The kind of fragment a laptop speaker leaks into the mic: a garbled piece
// of what the other side was saying at that moment.
test('echo text: fragments of what "them" said at that time are dropped', () => {
  const r = rig();
  r.them(50, 58, "Hi, I'm Maya. I've been a product manager for mobile apps for about six years now.");
  r.me(56, 58, 'mobile apps for 26 years.');
  r.them(205, 216, 'And since the app is basically a big tree of screens, the shared store keeps you from passing data down every level.');
  r.me(209, 213, "Since it's basically a big tree of screens. It keeps you.");
  assert.deepEqual(r.out.drop, ['mobile apps for 26 years.', "Since it's basically a big tree of screens. It keeps you."]);
  assert.deepEqual(r.out.pass, []);
});

test('echo text: the user answering after "them" stops, or saying something new over them, passes', () => {
  const r = rig();
  r.them(100, 104, 'What is the difference between online and offline first applications?');
  r.me(105.5, 110, 'So offline first means the local database is the source of truth and we sync later.');
  r.them(120, 126, 'We could ship the upload screen on Friday if the API is ready.');
  r.me(123, 125, 'Wait, which API do you mean?');
  r.me(300, 302, 'Yeah, makes sense.'); // nobody else talking
  assert.deepEqual(r.out.drop, []);
  assert.equal(r.out.pass.length, 3);
});

test('echo text: waits for the "them" final while a partial is open, keeps order, times out', async () => {
  const r = rig();
  r.setPartial('So really any part of the screens');
  r.me(10, 12, 'Screens can get messy.'); // the partial alone has "screens" only: 1/4
  r.me(12.5, 13, 'Okay.');
  assert.deepEqual(r.out, { pass: [], drop: [] }, 'both wait: the first is undecided, the second queues behind it');
  r.setPartial('');
  r.them(8, 13, 'Which can get really messy fast. Any part of the screens can change the store.');
  assert.deepEqual(r.out.drop, ['Screens can get messy.']);
  assert.deepEqual(r.out.pass, ['Okay.']);
  // A partial that never matches: released after holdMs.
  r.setPartial('Something else entirely');
  r.me(40, 42, 'I think we should test it first.');
  assert.deepEqual(r.out.pass, ['Okay.']);
  await sleep(260);
  assert.deepEqual(r.out.pass, ['Okay.', 'I think we should test it first.']);
});

test('echo text: flush decides at once; disabled passes everything', () => {
  const r = rig();
  r.setPartial('still talking');
  r.me(1, 2, 'Hello there.');
  r.e.flush();
  assert.deepEqual(r.out.pass, ['Hello there.']);
  const d = rig({ enabled: false });
  d.them(0, 5, 'developer for many years');
  d.me(1, 3, 'developer for many years');
  assert.deepEqual(d.out.pass, ['developer for many years']);
});

test('copilot: an echo "me" final never becomes a turn and is kept in the .jsonl as echo_text', async () => {
  const cfg = loadConfig();
  assert.ok(cfg.outputDir.startsWith(TMP));
  cfg.turns = { ...cfg.turns, pauseMs: 100, partialHoldMs: 200 };
  cfg.auto = { ...cfg.auto, mode: 'off' };
  const cp = new Copilot(cfg);
  Object.assign(cp.llm, { start() {}, async stop() {}, notice() {}, finalRecap: async () => null });
  const s = { id: 1, source: 'tcp', alive: true, speed: 1, send: () => {} };
  cp.hub.session = s;
  cp.startMeeting({ title: 'Echo' });
  const turns = []; cp.turns.on('turn', (t) => turns.push(t));
  const send = (m) => cp.onMessage(m, s);
  send({ type: 'final', speaker: 'them', seg: 1, t0: 0, t1: 4, text: 'Hi everyone, today we are planning the offline mode release.' });
  send({ type: 'final', speaker: 'me', seg: 1, t0: 1, t1: 3, text: 'Hi, everyone.' });
  send({ type: 'final', speaker: 'me', seg: 2, t0: 10, t1: 12, text: 'Thanks for having me, happy to be here.' });
  await sleep(300);
  const me = turns.filter((t) => t.speaker === 'me').map((t) => t.text);
  assert.deepEqual(me, ['Thanks for having me, happy to be here.']);
  const jsonl = fs.readFileSync(cp.meeting.jsonlPath, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  const echo = jsonl.filter((o) => o.type === 'echo_text');
  assert.equal(echo.length, 1); assert.equal(echo[0].text, 'Hi, everyone.');
  assert.ok(!jsonl.some((o) => o.type === 'final' && o.text === 'Hi, everyone.'));
  cp.turns.reset(); cp.echoText.reset();
});
