// The AI side: answer parsing, cards, the prompt lines a worker gets, the
// gate, compaction and failure modes. Fake workers or the fake claude CLI.
import { TMP, FAKE_CLAUDE, sleep, testConfig, fakeWorker } from './helpers.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { parseAnswer } from '../lib/answer.js';
import { Llm } from '../lib/llm.js';

const until = async (fn, ms = 8000) => { const t0 = Date.now(); while (!fn() && Date.now() - t0 < ms) await sleep(30); return fn(); };

function fakeLlm(cfg, events = []) {
  const llm = new Llm(cfg, { emit: (n, d) => events.push([n, d]) });
  llm.meeting = { turns: [], elapsedSec: () => 0 };
  llm.ctx = { liveText: () => '', locale: () => 'en-US', label: () => 'Them' };
  llm.running = true;
  return llm;
}

test('answer text: "Q:" line to the header, label dropped, "..." is empty (auto only)', () => {
  assert.deepEqual(parseAnswer("Q: release channels\nI'd keep", { auto: true }), { hold: false, question: 'release channels', text: "I'd keep", empty: false });
  assert.equal(parseAnswer('Q: release chan', { auto: true }).hold, true);
  assert.equal(parseAnswer('Honest answer: I used a write queue.', {}).text, 'I used a write queue.');
  assert.equal(parseAnswer('Hon', {}).hold, true);
  assert.equal(parseAnswer('...', { auto: true, done: true }).empty, true);
  assert.equal(parseAnswer('...', { auto: false, done: true }).text, '...', 'a manual answer is never dropped');
});

test('cards: label dropped while streaming, "Q:" goes to the header, "..." discards an auto card', async () => {
  const cfg = await testConfig();
  const events = [];
  const llm = fakeLlm(cfg, events);
  const w = fakeWorker();
  llm.fast = [w];
  const c1 = llm.ask({ lane: 'fast', kind: 'manual', button: 'answer', label: 'Answer', task: 't', question: 'q' });
  const r1 = w.sent[0];
  r1.onDelta('Hon', {}); r1.onDelta('est answer: ', {}); r1.onDelta("I'd go with Zustand.\nNote: smaller than the current store.", {});
  r1.onDone({ ok: true });
  assert.equal(c1.text, "I'd go with Zustand.\nNote: smaller than the current store.");
  assert.ok(!events.some(([n, d]) => n === 'card.delta' && /Honest/.test(d.text || '')), 'the label never reached the panel');
  const c2 = llm.ask({ lane: 'fast', kind: 'auto', button: 'answer', label: 'Answer', task: 't', question: 'long raw turn' });
  const r2 = w.sent[1];
  r2.onDelta('Q: Which state lib?', {}); r2.onDelta('\nZustand, for sure.', {});
  r2.onDone({ ok: true });
  assert.equal(c2.asked, 'Which state lib?'); assert.equal(c2.text, 'Zustand, for sure.');
  const c3 = llm.ask({ lane: 'fast', kind: 'auto', button: 'answer', label: 'Answer', task: 't', question: 'q3' });
  const r3 = w.sent[2];
  r3.onDelta('..', {}); r3.onDelta('.', {}); r3.onDone({ ok: true });
  assert.equal(c3.status, 'discarded'); assert.equal(c3.reason, 'empty');
  assert.ok(!events.some(([n, d]) => n === 'card.delta' && d.id === c3.id && d.text), 'nothing of it shown');
  // The last suggestion shown goes into the next auto request, without its note line.
  const c4 = llm.ask({ lane: 'fast', kind: 'auto', button: 'answer', label: 'A', task: 'next', question: 'q4' });
  assert.match(w.sent[3].text, /Last suggestion shown to the user \(do not repeat or paraphrase it\): "Zustand, for sure\."/);
  assert.ok(c4);
  llm.fast = [];
});

test('prompt lines: names, "[currently speaking]", speaker update, call language', async () => {
  const cfg = await testConfig();
  const llm = new Llm(cfg, { emit() {} });
  let version = 0; const changes = []; let locale = 'en-US';
  llm.meeting = { turns: [{ speaker: 'them', at: 3, text: 'Ship it Friday.', spk: 'S1' }, { speaker: 'me', at: 5, text: 'Ok.' }], elapsedSec: () => 0 };
  llm.ctx = { liveText: (sp) => (sp === 'them' ? 'and the QA' : ''), liveLabel: () => 'Them 2', label: (t) => (t.spk === 'S1' ? (version ? 'Maya' : 'Them 1') : 'Them'), locale: () => locale, speakerVersion: () => version, speakerChanges: () => changes };
  const w = { name: 'fast-1', role: 'fast', cursor: { turn: 0, card: 0 }, spkVersion: 0 };
  const m1 = llm.message(w, 'T');
  assert.match(m1, /\[00:03\] Them 1: Ship it Friday\./);
  assert.match(m1, /Them 2: \[currently speaking\] and the QA/);
  assert.match(m1, /Call language: English\./);
  version = 1; changes.push({ version: 1, spk: 'S1', from: 'Them 1', to: 'Maya' });
  locale = 'pt-BR';
  const m2 = llm.message(w, 'T');
  assert.match(m2, /Speaker update: the voice labeled "Them 1" is "Maya"/);
  assert.match(m2, /Call language: Portuguese \(write the say-out-loud part in Portuguese\)\./);
  assert.ok(!/Speaker update/.test(llm.message(w, 'T')), 'once');
});

test('gate: a slow answer resolves null and its request is cancelled, so later checks do not queue behind it', async () => {
  const cfg = await testConfig();
  const llm = fakeLlm(cfg);
  const g = fakeWorker('gate', 'gate');
  llm.gate = g;
  const v = await llm.check('Jordan, can you take it?', 'Maya', 40);
  assert.equal(v, null);
  assert.equal(g.cancelled.length, 1, 'the timed-out request was cancelled');
  assert.equal(g.cancelled[0], g.sent[0]);
  const p = llm.check('Jordan, and the estimate?', 'Maya', 1000);
  g.sent[1].onDone({ ok: true, text: 'YES' });
  assert.equal(await p, true);
  llm.gate = null;
});

test('final recap: an open deep card is cancelled on its own worker, even when the recap uses a fast one', async () => {
  const cfg = await testConfig();
  const llm = fakeLlm(cfg);
  const deep = fakeWorker('deep', 'deep');
  const fast = fakeWorker('fast-1');
  llm.deep = deep; llm.fast = [fast];
  const card = llm.ask({ lane: 'deep', kind: 'manual', button: 'deep', label: 'Go deeper', task: 't', question: 'q' });
  assert.equal(deep.sent.length, 1);
  deep.alive = false; // the deep worker died meanwhile: the recap goes to a fast worker
  const p = llm.finalRecap(1000);
  assert.equal(card.status, 'interrupted');
  assert.deepEqual(deep.cancelled, [card.req], 'cancelled where it runs');
  assert.equal(fast.cancelled.length, 0);
  assert.match(fast.sent[0].text, /The call just ended\. Write the final recap/);
  fast.sent[0].onDone({ ok: true, text: '**Summary:** done.' });
  assert.equal(await p, '**Summary:** done.');
  llm.fast = []; llm.deep = null;
});

test('compaction: past 100 lines one summary request, fresh workers seeded with summary + last 30 (fake claude)', async () => {
  const cfg = await testConfig();
  const logFile = path.join(TMP, 'fake-claude-compact.jsonl');
  Object.assign(process.env, { FAKE_CLAUDE_LOG: logFile, FAKE_CLAUDE_TTFT_MS: '20', FAKE_CLAUDE_WORD_MS: '1' });
  cfg.llm.compact = { enabled: true, atLines: 100, keep: 30 };
  cfg.paths.run = path.join(TMP, 'run-compact');
  const llm = new Llm(cfg, { emit() {} });
  const turns = [];
  const meeting = { id: 'mcompact', title: 'Compact', turns, elapsedSec: () => 0 };
  try {
    llm.start(meeting, { liveText: () => '', locale: () => 'en-US', label: () => 'Them' });
    assert.ok(await until(() => llm.workers().every((w) => w.primed)));
    const pids = llm.fast.map((w) => w.pid);
    for (let i = 0; i < 110; i++) turns.push({ idx: i, speaker: i % 2 ? 'me' : 'them', at: i, text: `line ${i}` });
    const card = llm.ask({ lane: 'fast', kind: 'manual', button: 'recap', label: 'Recap', task: 'recap', question: '' });
    assert.ok(await until(() => card.status === 'done'));
    assert.ok(await until(() => llm.fast.some((w) => !pids.includes(w.pid))), 'a fresh fast worker swapped in');
    const reqs = fs.readFileSync(logFile, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
    assert.equal(reqs.filter((r) => /Compaction \(not a card/.test(r.text)).length, 1, 'one summary request');
    const seed = reqs.find((r) => /meeting is in progress/.test(r.text) && /Summary of the meeting so far/.test(r.text));
    assert.ok(seed, 'new worker primed with the summary');
    assert.ok(/line 109/.test(seed.text) && !/line 79\b/.test(seed.text), 'only the last 30 lines');
    assert.equal(llm.summaryUpTo, 80);
  } finally {
    await llm.stop();
    for (const w of llm.retiring || []) await w.stop();
    delete process.env.FAKE_CLAUDE_LOG;
  }
});

test('logged-out CLI: pinned warning in the status, card ends as an error without the raw text', async () => {
  const cfg = await testConfig();
  process.env.FAKE_CLAUDE_AUTH_FAIL = '1';
  cfg.paths.run = path.join(TMP, 'run-auth');
  const events = [];
  const llm = new Llm(cfg, { emit: (type, d) => events.push({ type, d }) });
  const meeting = { id: 'mauth', title: 'Auth', turns: [{ idx: 0, speaker: 'them', at: 1, text: 'Jordan, what do you think about retries?' }], elapsedSec: () => 0 };
  try {
    llm.start(meeting, { liveText: () => '', locale: () => 'en-US', label: () => 'Them' });
    assert.ok(await until(() => llm.authError), 'flagged at warm-up');
    const st = llm.status();
    assert.equal(st.auth.code, 'ai_login');
    assert.match(st.auth.fix, /claude auth login/);
    assert.equal(st.fast, 'error');
    assert.equal(events.filter((e) => e.type === 'status' && e.d.notice && e.d.notice.level === 'error').length, 1, 'one notice, not one per worker');
    const card = llm.ask({ lane: 'fast', kind: 'manual', button: 'answer', label: 'Answer', task: 'answer', question: 'what do you think about retries?' });
    assert.ok(await until(() => card.status === 'error'));
    assert.match(card.error, /not logged in/);
    assert.ok(!/Failed to authenticate/.test(card.text), 'the CLI message is not shown as an answer');
  } finally {
    await llm.stop();
    delete process.env.FAKE_CLAUDE_AUTH_FAIL;
  }
});

test('no claude CLI: one pinned error, no crash, no restart loop', async () => {
  const cfg = await testConfig();
  cfg.paths.run = path.join(TMP, 'run-missing');
  for (const bin of [null, path.join(TMP, 'no-such-claude')]) {
    cfg.llm.claudeBin = bin;
    const events = [];
    const llm = new Llm(cfg, { emit: (type, d) => events.push({ type, d }) });
    llm.start({ id: `mmissing${bin ? 1 : 0}`, title: 'Missing', turns: [], elapsedSec: () => 0 }, { liveText: () => '', locale: () => 'en-US', label: () => 'Them' });
    assert.ok(await until(() => llm.authError), `flagged (${bin})`);
    assert.equal(llm.status().auth.code, 'ai_missing');
    await sleep(100);
    assert.equal(llm.deaths.length, 0, 'not restarted');
    const card = llm.ask({ lane: 'fast', kind: 'manual', button: 'answer', label: 'Answer', task: 't', question: 'q' });
    assert.equal(card.status, 'error');
    await llm.stop();
  }
  cfg.llm.claudeBin = FAKE_CLAUDE;
});

test('deep lane tools: one Read rule for the notes folder, run inside it, nothing unscoped; no notes = no tools', async () => {
  const { toolArgs } = await import('../lib/worker.js');
  const root = path.join(TMP, 'notes');
  const a = toolArgs('Read,Grep,Glob,Bash', root, 3);
  assert.deepEqual(a.slice(0, 2), ['--tools', 'Read,Grep,Glob'], 'only read-only tools are made available');
  const allowed = a.slice(a.indexOf('--allowedTools') + 1, a.indexOf('--permission-mode'));
  assert.ok(allowed.length >= 1 && allowed.every((r) => /^Read\(\/\/.+\/\*\*\)$/.test(r)), `scoped rules only: ${allowed}`);
  assert.ok(allowed.includes(`Read(/${root}/**)`));
  assert.ok(!allowed.some((r) => /^(Read|Grep|Glob)$/.test(r)), 'no unscoped tool in the allow list');
  assert.deepEqual(a.slice(a.indexOf('--permission-mode'), a.indexOf('--permission-mode') + 2), ['--permission-mode', 'dontAsk']);
  const spaced = toolArgs('Read', '/Users/jordan/My Notes/');
  assert.deepEqual(spaced.slice(spaced.indexOf('--allowedTools') + 1, spaced.indexOf('--permission-mode')), ['Read(//Users/jordan/My Notes/**)'], 'a path with spaces stays one argument');
  assert.deepEqual(toolArgs('Read,Grep,Glob', null), ['--tools', '']);
  assert.deepEqual(toolArgs('Bash', root), ['--tools', ''], 'no read tool: no tools');

  for (const withNotes of [true, false]) {
    const cfg = await testConfig();
    cfg.paths.run = path.join(TMP, `run-tools-${withNotes}`);
    if (!withNotes) cfg.notes = { ...cfg.notes, root: null };
    cfg.llm.cwd = fs.mkdtempSync(path.join(TMP, 'cwd-'));
    const llm = new Llm(cfg, { emit() {} });
    try {
      llm.start({ id: `mtools${withNotes}`, title: 'Tools', turns: [], elapsedSec: () => 0 }, { liveText: () => '', locale: () => 'en-US', label: () => 'Them' });
      assert.ok(await until(() => llm.workers().every((w) => w.primed)));
      const deep = llm.deep.args();
      if (withNotes) {
        assert.equal(llm.deep.o.cwd, root, 'the deep worker runs in the notes folder, not llm.cwd');
        assert.ok(deep.includes(`Read(/${root}/**)`));
      } else {
        assert.deepEqual(deep.slice(deep.indexOf('--tools'), deep.indexOf('--tools') + 2), ['--tools', '']);
        assert.ok(!deep.includes('--allowedTools'));
      }
      for (const w of llm.fast) {
        const f = w.args();
        assert.deepEqual(f.slice(f.indexOf('--tools'), f.indexOf('--tools') + 2), ['--tools', ''], 'fast workers never get tools');
        assert.equal(w.o.cwd, cfg.llm.cwd);
      }
    } finally { await llm.stop(); }
  }
});
