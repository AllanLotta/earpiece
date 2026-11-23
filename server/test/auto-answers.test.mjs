// Automatic answers at turn close: the gate, the stuck user, two questions
// in a row (recheck), the hold after a click, participants, vocab_reload.
// Stub LLM, temp dirs.
import { sleep, setup, hello } from './helpers.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { loadDict } from '../lib/correct.js';

test('a name near the question goes through the gate; a clear vocative does not', async () => {
  const { cp, log, fin } = await setup();
  cp.startMeeting({ title: 'Gate', source: 'manual' });
  fin('them', 1, 4, 'I was talking to Jordan about it. What do you think about moving the release?');
  await sleep(400);
  assert.equal(log.asks.length, 1); assert.equal(log.asks[0].hidden, true, 'gated'); assert.equal(log.checks.length, 1);
  log.gates[0](true);
  log.asks[0].status = 'done'; cp.llm.active.fast = null;
  fin('them', 10, 13, 'Jordan, can you take the upload bug this sprint?');
  await sleep(400);
  assert.equal(log.asks.length, 2); assert.equal(log.asks[1].hidden, false, 'clear vocative: shown at once'); assert.equal(log.checks.length, 1);
  assert.match(log.asks[1].task, /This is an automatic answer: the user did not ask for it/);
  assert.match(log.asks[1].task, /Give the user the answer/);
  cp.turns.reset();
});

test('a question to someone else by name is never answered', async () => {
  const { cp, log, fin } = await setup();
  cp.startMeeting({ title: 'Others', participants: 'Maya', source: 'manual' });
  fin('them', 1, 4, 'Diego, can you check the sync API logs today?');
  await sleep(400);
  assert.equal(log.asks.length, 0);
  cp.turns.reset();
});

test('stuck user: question, short "um... so", silence -> offer once; a real answer does not', async () => {
  const { cp, log, fin, send } = await setup({ auto: { stuck: { enabled: true, maxChars: 24, maxWords: 8, minShort: 1, silenceMs: 150, windowMs: 25000 } } });
  cp.startMeeting({ title: 'Stuck', source: 'manual' });
  fin('them', 1, 4, 'Jordan, how would you handle offline sync for the field app?');
  await sleep(400);
  assert.equal(log.asks.length, 1);
  cp.llm.discard(log.asks[0], 'gate'); // pretend nothing was shown for it
  cp.lastAsk.answered = false;
  fin('me', 5, 5.6, 'Um.');
  fin('me', 6, 6.5, 'So...');
  await sleep(80);
  assert.equal(log.asks.length, 1, 'waits for the silence');
  await sleep(200);
  assert.equal(log.asks.length, 2); assert.equal(log.asks[1].label, 'Answer (stuck)'); assert.equal(log.asks[1].hidden, false);
  // A second hesitation for the same question does not fire again.
  fin('me', 8, 8.4, 'Hmm.'); await sleep(250);
  assert.equal(log.asks.length, 2);
  // A new question, then a real answer: no offer.
  log.asks[1].status = 'done'; cp.llm.active.fast = null;
  fin('them', 20, 23, 'Jordan, what about release channels, any preference?');
  await sleep(400);
  const n = log.asks.length;
  cp.lastAsk.answered = false;
  fin('me', 24, 28, "I'd use one channel per environment and promote builds from staging to production.");
  send({ type: 'partial', speaker: 'me', seg: 99, t0: 28, t1: 29, text: 'and' });
  await sleep(300);
  assert.equal(log.asks.length, n);
  cp.turns.reset(); cp.cancelStuck();
});

test('recheck: a second question while the first answer streams is answered after it (event, no timer)', async () => {
  const { cp, log, fin, finish } = await setup();
  cp.startMeeting({ title: 'Recheck', source: 'manual' });
  fin('them', 1, 4, 'Jordan, can you take the upload bug?');
  await sleep(400);
  assert.equal(log.asks.length, 1);
  fin('them', 5, 8, 'Jordan, and can you estimate the offline queue too?');
  await sleep(400);
  assert.equal(log.asks.length, 1, 'one at a time: kept, not fired, first not interrupted');
  assert.ok(cp.recheck);
  finish(log.asks[0]);
  await sleep(30);
  assert.equal(log.asks.length, 2, 'fired when the first ended');
  assert.match(log.asks[1].question, /offline queue/);
  cp.turns.reset();
});

test('manual hold: an auto answer does not land on top of a click right away', async () => {
  const { cp, log, fin } = await setup({ auto: { manualHoldMs: 700 } });
  cp.startMeeting({ title: 'Hold', source: 'manual' });
  cp.action({ button: 'recap' });
  assert.match(log.asks[0].task, /Then bullets in English/, 'the user language in the button prompt');
  cp.llm.active.fast = null; log.asks[0].status = 'done';
  fin('them', 1, 2, 'Jordan, can you take the upload bug?');
  await sleep(450); // the turn closes at ~300 ms, inside the hold
  assert.equal(log.asks.length, 1, 'deferred');
  await sleep(450);
  assert.equal(log.asks.length, 2, 'fired after the hold');
  cp.turns.reset();
});

test('vocab_reload: a hot vocabulary change rewrites the recognizer list and tells a live capture', { skip: !loadDict().ok && 'no system dictionary' }, async () => {
  const { cp, cfg, log, send } = await setup();
  cp.startMeeting({ title: 'Vocab', source: 'manual' });
  hello(send);
  const r = cp.vocab.fix({ heard: 'Zork Bear', term: 'Zorkbar', kind: 'product' });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.ok(log.sent.some((o) => o.type === 'vocab_reload'));
  assert.match(fs.readFileSync(cfg.vocab.file, 'utf8'), /Zorkbar/);
  cp.turns.reset();
});

test('participants: "in this call" in the AI vocabulary, first in the speaker list', async () => {
  const { cp } = await setup();
  cp.startMeeting({ title: 'With', participants: ['Maya'], source: 'manual' });
  assert.match(cp.vocab.promptBlock('fast'), /In this call \(besides the user\): Maya Chen/);
  assert.deepEqual(cp.speakersState().people[0], 'Maya Chen');
  assert.ok(!cp.speakersState().people.includes('Jordan Lee'), 'the user is never a "them" choice');
  cp.turns.reset();
});

test('locale: any language-region tag; nonsense refused', async () => {
  const { cp, log } = await setup();
  assert.equal(cp.setLocale('es-MX').ok, true);
  assert.deepEqual(log.sent.at(-1), { type: 'set_locale', locale: 'es-MX' });
  assert.equal(cp.setLocale('klingon').status, 400);
  assert.deepEqual(cp.snapshot().locales, ['en-US', 'es-MX']);
  assert.deepEqual(cp.setLocale('pt-br'), { ok: true, locale: 'pt-BR', sentToCapture: true }, 'normalized');
  assert.deepEqual(log.sent.at(-1), { type: 'set_locale', locale: 'pt-BR' });
  for (const bad of ['en', 'pt-BRA', 'en US', 42, null]) assert.equal(cp.setLocale(bad).status, 400, String(bad));
});

test('locale rule: one normalizer for the CLI, the config, the panel and the capture hello', async () => {
  const { normalizeLocale } = await import('../lib/util.js');
  const cases = { 'en-US': 'en-US', 'pt-br': 'pt-BR', pt_BR: 'pt-BR', 'ES-mx': 'es-MX', 'es-419': 'es-419', 'zh-hans-cn': 'zh-Hans-CN' };
  for (const [i, o] of Object.entries(cases)) assert.equal(normalizeLocale(i), o, i);
  for (const bad of ['en', 'english', 'en-USA', 'e-US', 'en-US-x-y', '', ' ', undefined, {}]) assert.equal(normalizeLocale(bad), null, String(bad));
  const { cp, send } = await setup();
  send({ type: 'hello', v: 2, mode: 'live', locale: 'pt-br', streams: ['me', 'them'] });
  assert.equal(cp.locale, 'pt-BR', 'the hello locale is normalized');
  send({ type: 'hello', v: 2, mode: 'live', locale: '../../etc', streams: ['me', 'them'] });
  assert.equal(cp.locale, 'pt-BR', 'an invalid hello locale is ignored');
  cp.turns.reset();
  if (cp.meeting) await cp.stopMeeting({ recap: false, stopCapture: false });
});

test('them_silent: the warning quotes the app\'s own wait, never a number of its own', async () => {
  const { silenceText } = await import('../lib/copilot.js');
  assert.match(silenceText('No system audio at all in 30 s (only digital silence) while the mic is active.'), /silent for 30 s/);
  assert.match(silenceText('No system audio at all in 45 s'), /silent for 45 s/);
  assert.doesNotMatch(silenceText(''), /\d+ s/);
  const { cp, send } = await setup();
  send({ type: 'status', level: 'warn', code: 'them_silent', message: 'No system audio at all in 30 s (only digital silence) while the mic is active.' });
  assert.match(cp.capture.warnings.them_silent.text, /silent for 30 s/);
});

test('one question, one card: a deferred answer and an immediate one for the same question never both fire', async () => {
  const { cp, log } = await setup({ auto: { minGapMs: 300 } });
  cp.startMeeting({ title: 'Twice', source: 'manual' });
  const t = { speaker: 'them', text: 'Jordan, how would you handle conflicts? Last write wins, or something smarter?', at: 1 };
  const a = cp.analyze(t);
  assert.ok(a.candidate);
  cp.lastAutoAt = Date.now();
  cp.scheduleAuto(t, a, performance.now());
  assert.ok(cp.pendingAuto, 'deferred by the min gap');
  cp.skipGapOnce = true; // the turn-close path, right after a shown card
  cp.scheduleAuto(t, a, performance.now());
  assert.equal(log.asks.length, 1);
  await sleep(450);
  assert.equal(log.asks.length, 1, 'the deferred one was dropped');
  cp.turns.reset();
});
