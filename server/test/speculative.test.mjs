// Speculative auto answers (no LLM): the copilot logic with a stub Llm.
import './helpers.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { Copilot } from '../lib/copilot.js';
import { loadConfig } from '../lib/config.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function setup({ gate = true, spec = {} } = {}) {
  const cfg = loadConfig();
  cfg.turns = { pauseMs: 300, partialHoldMs: 600 };
  cfg.auto = { ...cfg.auto, gate, minGapMs: 0, speculative: { enabled: true, maxPerMinute: 4, settleMs: 0, quietMs: 120, quietRms: 0.004, ...spec } };
  const cp = new Copilot(cfg);
  const log = { asks: [], shown: [], discarded: [], gates: [] };
  let seq = 0;
  cp.llm.ask = (o) => {
    const card = { id: `c${++seq}`, hidden: !!o.hidden, status: 'streaming', question: o.question, text: '', t0: performance.now() };
    log.asks.push(card);
    if (!card.hidden) log.shown.push(card);
    return card;
  };
  cp.llm.reveal = (c) => { if (!c.hidden || c.status !== 'streaming') return false; c.hidden = false; log.shown.push(c); return true; };
  cp.llm.discard = (c, why) => { c.status = 'discarded'; log.discarded.push({ c, why }); };
  cp.llm.check = () => new Promise((resolve) => log.gates.push(resolve));
  cp.meeting = { turns: [], addTurn(t) { this.turns.push(t); return t; }, final() {}, jsonl() {}, elapsedSec: () => 0, addCard() {} };
  const s = { speed: 1 };
  const send = (m) => cp.onMessage(m, s);
  let tseg = 0;
  const them = (text, t0, t1) => send({ type: 'final', speaker: 'them', seg: ++tseg, t0, t1, text });
  const partial = (text, t0, t1) => send({ type: 'partial', speaker: 'them', seg: tseg + 1, t0, t1, text });
  const level = (rms) => send({ type: 'level', speaker: 'them', rms });
  return { cp, log, them, partial, level };
}

test('named question: starts once the speaker is quiet, shown before the turn closes', async () => {
  const { cp, log, them, level } = setup();
  level(0.1); // the question was just spoken
  them('Jordan, what would you use for state management in the partner app?', 0, 3);
  assert.equal(log.asks.length, 0, 'waits for quiet');
  await sleep(200); // quietMs 120 < 200 < pauseMs 300
  assert.equal(log.asks.length, 1);
  assert.equal(log.shown.length, 1, 'revealed before the turn closed');
  assert.equal(cp.meeting.turns.length, 0, 'turn still open');
  await sleep(250);
  assert.equal(cp.meeting.turns.length, 1);
  assert.equal(log.asks.length, 1, 'turn close adopted it, no second request');
  cp.turns.reset();
});

test('speaker goes on (self-answered): held unseen, the gate re-reads the whole turn', async () => {
  const { cp, log, them, partial, level } = setup();
  them('Do we even need the photo before the job starts?', 0, 2);
  assert.equal(log.asks.length, 1);
  partial('Honestly', 2.1, 2.5); level(0.1);
  log.gates[0](true); // the gate saw only the question and said yes
  await sleep(60);
  assert.equal(log.shown.length, 0, 'held: the speaker continued');
  them('Honestly, no. We could let them finish signup and upload later.', 2.1, 5);
  assert.equal(log.discarded.length, 0, 'a statement does not cancel it');
  await sleep(450); // turn closes -> gate on the whole turn
  assert.equal(cp.meeting.turns.length, 1);
  assert.equal(log.gates.length, 2, 'second gate request on the full turn');
  log.gates[1](false);
  await sleep(10);
  assert.equal(log.discarded.length, 1);
  assert.equal(log.shown.length, 0, 'never flashed');
  assert.equal(log.asks.length, 1, 'no second answer request');
  cp.turns.reset();
});

test('speaker asks a different question next: the first is cancelled, the new one speculates', async () => {
  const { cp, log, them } = setup();
  them('Does anyone know if the staging build is up?', 0, 2);
  assert.equal(log.asks.length, 1);
  them('Jordan, can you check the Android crash today?', 2.1, 4);
  assert.equal(log.discarded.length, 1);
  assert.equal(log.asks.length, 2);
  assert.equal(log.shown.length, 1, 'the named one is shown');
  assert.match(log.shown[0].question, /Android crash/);
  cp.dropSpec(null); cp.turns.reset();
});

test('gate NO: discarded unseen', async () => {
  const { cp, log, them } = setup();
  them('Does anyone know if the staging build is up?', 0, 2);
  assert.equal(log.asks.length, 1);
  await sleep(150); // quiet, but the gate has not answered
  assert.equal(log.shown.length, 0);
  log.gates[0](false);
  await sleep(10);
  assert.equal(log.discarded.length, 1);
  assert.equal(log.shown.length, 0, 'no flash');
  cp.turns.reset();
});

test('still loud after the final: wait, then show at turn close', async () => {
  const { cp, log, them, level } = setup();
  const iv = setInterval(() => level(0.05), 40); // e.g. background noise above quietRms
  level(0.05);
  them('Jordan, can you take the upload bug this week?', 0, 2);
  await sleep(200);
  assert.equal(log.shown.length, 0, 'not quiet yet');
  await sleep(200); // pauseMs 300: turn closes, the speculation is adopted and shown
  clearInterval(iv);
  assert.equal(log.shown.length, 1);
  assert.equal(log.asks.length, 1);
  cp.turns.reset();
});

test('rate cap: at most maxPerMinute speculations', async () => {
  const { cp, log, them } = setup({ spec: { maxPerMinute: 2 } });
  them('Jordan, what about the first one?', 0, 1); await sleep(10);
  them('Jordan, and what about the second thing here?', 1.1, 2); await sleep(10);
  them('Jordan, what do you think about the third different topic?', 2.1, 3); await sleep(10);
  assert.equal(log.asks.length, 2, 'third question waits for the turn close');
  cp.dropSpec(null); cp.turns.reset();
});

test('statements never speculate', () => {
  const { cp, log, them } = setup();
  them('So on the mobile side, I shipped the SDK upgrade yesterday.', 0, 3);
  them('Who knew the store review would take three days this time? Right.', 3.2, 5);
  them('Maya, can you send me the release notes before lunch?', 5.2, 7);
  assert.equal(log.asks.length, 0);
  cp.turns.reset();
});

test('level windows with times: the question tail does not block, speech after it does', () => {
  const { cp, log, them } = setup();
  const lvl = (t, rms) => cp.onMessage({ type: 'level', speaker: 'them', rms, t }, { speed: 1 });
  lvl(2.5, 0.15); lvl(3.0, 0.02); lvl(3.5, 0);   // question ends at 2.9: the 2.5-3.0 window is its tail
  them('Jordan, what would you use for state management?', 1, 2.9);
  assert.equal(log.asks.length, 1, 'fired at once: silence after the question is proven');
  assert.equal(log.shown.length, 1);
  cp.dropSpec(null); cp.turns.reset();

  const b = setup();
  const lvl2 = (t, rms) => b.cp.onMessage({ type: 'level', speaker: 'them', rms, t }, { speed: 1 });
  lvl2(2.5, 0.15); lvl2(3.0, 0.02); lvl2(3.5, 0.12); // speech again in 3.0-3.5, 0.4 s after the question
  b.them('Jordan, what would you use for state management?', 1, 2.6);
  assert.equal(b.log.asks.length, 0, 'the speaker went on: wait');
  b.cp.cancelSpecWait(); b.cp.turns.reset();

  // A common case: the recognizer puts the last word's end at 99.30, the
  // voice fades on, and the 99.5-100.0 window still reads 0.0144
  const c = setup();
  const lvl3 = (t, rms) => c.cp.onMessage({ type: 'level', speaker: 'them', rms, t }, { speed: 1 });
  lvl3(99.5, 0.1675); lvl3(100.0, 0.0144);
  c.them('How would you approach making that more reliable?', 97.3, 99.3);
  assert.equal(c.log.asks.length, 1, 'a fading tail is not the speaker going on');
  c.cp.dropSpec(null); c.cp.turns.reset();
});

test('settle: a partial of the next sentence right behind the final stops it', async () => {
  const { cp, log, them, partial } = setup({ spec: { settleMs: 60 } });
  them('Jordon, how are you finding the code base so far?', 0, 2);
  partial('Any', 2.1, 2.3); // same recognizer batch
  await sleep(120);
  assert.equal(log.asks.length, 0, 'the speaker is still going');
  them('Any first impressions?', 2.1, 3);
  await sleep(120);
  assert.equal(log.asks.length, 1, 'fires on the last question');
  assert.match(log.asks[0].question, /first impressions/);
  cp.dropSpec(null); cp.turns.reset();
});
