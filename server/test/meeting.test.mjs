// The call files (.md + .jsonl), resume after a crash, button 1 with auto
// off, the recognizer list, and a replay always closing its meeting. No LLM.
import { tmpDir, sleep, readJsonl, testConfig, setup, hello, USER } from './helpers.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { writeVocab, Vocab } from '../lib/vocab.js';
import { Meeting, meetingType } from '../lib/meeting.js';
import { Copilot } from '../lib/copilot.js';
import { loadDict } from '../lib/correct.js';

test('meeting type from the title or an explicit value', () => {
  assert.equal(meetingType('Mobile huddle'), 'huddle');
  assert.equal(meetingType('Sprint planning'), 'planning');
  assert.equal(meetingType('1:1 Maya'), '1:1');
  assert.equal(meetingType('Design review'), 'review');
  assert.equal(meetingType('Final interview'), 'interview');
  assert.equal(meetingType('Call'), 'other');
  assert.equal(meetingType('Call', 'review'), 'review');
});

test('header: English, the configured time zone, the user first', () => {
  const d = tmpDir('m');
  const m = new Meeting({ title: 'Sprint planning', outputDir: d, timezone: 'Asia/Tokyo', locale: 'en-US', stateDir: d, user: USER, participants: 'Maya, Diego' }).open();
  const md = fs.readFileSync(m.mdPath, 'utf8');
  assert.match(md, /^# Sprint planning\n\n- Date: \d{4}-\d\d-\d\d\n- Start: \d\d:\d\d \(Asia\/Tokyo\)\n- Participants: Jordan, Maya, Diego\n- Type: planning\n- Language: en-US\n- Source: earpiece\n\n## Transcript\n/);
  m.close(null, 'x');
  assert.match(fs.readFileSync(m.mdPath, 'utf8'), /## Earpiece\n\n_No cards during the call._\n\n### Final recap\n\n_x_/);
  const anon = new Meeting({ title: 'Call', outputDir: d, timezone: 'UTC', locale: 'en-US', stateDir: d }).open();
  assert.match(fs.readFileSync(anon.mdPath, 'utf8'), /- Participants: Me \+ others \(not identified\)/);
  anon.close(null, 'x');
});

test('crash mid-call: the restarted server continues the same file', async () => {
  const d = tmpDir('crash');
  const m = new Meeting({ title: 'Standup', outputDir: d, timezone: 'UTC', locale: 'en-US', source: 'capture', stateDir: d }).open();
  m.addTurn({ speaker: 'them', at: 3, t0: 1, t1: 3, text: 'Morning everyone.' });
  m.addCard({ id: 'c1', at: 5, button: 'answer', label: 'Answer', lane: 'fast', auto: true, question: 'q?', text: 'Answer text.', status: 'done' });
  // ... server SIGKILLed here: no `end`, the marker stays.
  const p = Meeting.pending(d, 300000);
  assert.ok(p, 'recent open meeting is pending');
  assert.equal(p.title, 'Standup');
  assert.equal(p.turns.length, 1);
  assert.equal(Meeting.pending(d, -1), null, 'too old: not pending');

  const cfg = await testConfig();
  Object.assign(cfg, { outputDir: d, stateDir: d });
  const cp = new Copilot(cfg);
  cp.llm.start = () => {}; cp.llm.notice = () => {};
  cp.setRecoverable(p, 300000);
  const s = { source: 'tcp', alive: true, speed: 1, originPerf: performance.now(), send: () => {} };
  cp.hub.session = s;
  cp.onMessage({ type: 'hello', v: 1, mode: 'file', locale: 'en-US', streams: ['me', 'them'] }, s);
  assert.ok(cp.meeting, 'resumed on hello');
  assert.equal(cp.meeting.mdPath, m.mdPath, 'same file');
  assert.equal(cp.meeting.title, 'Standup');
  assert.equal(cp.meetingInfo().recovered.downSec >= 0, true, 'the panel is told it was recovered');
  assert.equal(cp.meeting.turns.length, 1, 'turns before the crash kept');
  // the app clock kept running (t=500 s): new turns still land after the old ones
  cp.onMessage({ type: 'final', speaker: 'them', seg: 9, t0: 500, t1: 502, text: 'Back again.' }, s);
  cp.turns.flushAll('test');
  const last = cp.meeting.turns.at(-1);
  assert.equal(last.text, 'Back again.');
  assert.ok(last.at >= 3 && last.at < 60, `time continues (${last.at})`);
  // A second crash keeps the restart note, with its time.
  const p2 = Meeting.pending(d, 300000);
  assert.match(p2.notes[0].text, /^_\[\d\d:\d\d\] The Earpiece server restarted here/);
  cp.meeting.close(null, 'test');
  const md = fs.readFileSync(m.mdPath, 'utf8');
  assert.match(md, /The Earpiece server restarted here \(down for ~\d+ s\); the transcript continues/);
  assert.match(md, /Morning everyone[\s\S]*Back again/);
  assert.equal(fs.readdirSync(d).filter((f) => f.endsWith('.md')).length, 1, 'one file, not two');
  assert.match(md, /### \[00:05\] Answer \(auto\)/, 'cards from before the crash in the final section');
  await sleep(10);
});

test('auto off: button 1 still answers the last question in the transcript', async () => {
  const cfg = await testConfig();
  const cp = new Copilot(cfg);
  let asked = null;
  cp.llm.ask = (o) => { asked = o; return { id: 'c1' }; };
  cp.llm.publicCard = (c) => c;
  cp.autoMode = 'off';
  cp.meeting = { turns: [
    { speaker: 'them', text: 'Jordan, how would you make the upload more reliable?' },
    { speaker: 'them', text: 'We shipped the tip flow yesterday.' },
  ] };
  cp.action({ button: 'answer' });
  assert.match(asked.question, /upload more reliable/);
  assert.match(asked.task, /upload more reliable/);
  assert.match(asked.task, /Give the user the answer/);
  assert.equal(asked.label, 'Answer');
});

test('recognizer list for the audio check: first names (the user first), heard forms, no common words', { skip: !loadDict().ok && 'no system dictionary' }, async () => {
  const cfg = await testConfig();
  const d = tmpDir('vocab');
  const v = new Vocab(cfg).load();
  writeVocab({ ...cfg, vocab: { ...cfg.vocab, file: path.join(d, 'vocab.txt') } }, v);
  const rows = fs.readFileSync(path.join(d, 'vocab.txt'), 'utf8').trim().split('\n').map((l) => l.split('\t'));
  const by = Object.fromEntries(rows.map((r) => [r[0], (r[1] || '').split('|').filter(Boolean)]));
  assert.equal(rows[0][0], 'Jordan');
  for (const h of ['jordon', 'jordyn', 'gordon']) assert.ok(by.Jordan.includes(h), `Jordan heard as ${h}`);
  assert.ok(!(by.Maya || []).includes('mire'), 'a common word is never a heard form here');
  for (const t of ['Maya Chen', 'Move', 'Atlas', 'REST', 'feature flag']) assert.ok(!(t in by), `${t} must stay out`);
  for (const t of ['Maya', 'Diego', 'Priya', 'Zustand', 'Kubernetes', 'GraphQL', 'TestFlight', 'Fieldbook']) assert.ok(t in by, `missing ${t}`);
  assert.equal(new Set(rows.map((r) => r[0].toLowerCase())).size, rows.length, 'no duplicates');
  assert.ok(rows.every((r) => r[0].length >= 3 && r.length <= 2));
});

test('a replay always closes its meeting when it ends, even after a failed start', async () => {
  const { cp, cfg, s, send } = await setup();
  cp.llm.start = () => { throw new Error('AI failed to start'); };
  s.source = 'replay'; s.file = 'demo.jsonl';
  cp.onConnect(s);
  hello(send, 'live', { title: 'Demo: test', user: 'Jordan Lee', participants: ['Maya', 'Diego'] });
  assert.ok(cp.meeting, 'the meeting opened');
  assert.equal(cp.meeting.title, 'Demo: test');
  assert.equal(cp.meeting.source, 'replay');
  assert.ok(cp.meeting.mdPath.startsWith(cfg.replayOutputDir), 'replays never go to the calls folder');
  assert.ok(cp.names.others.includes('maya'), 'participants are names the detector knows');
  s.alive = false;
  cp.onDisconnect(s, { bye: true, why: 'replay_end' });
  for (let i = 0; i < 50 && cp.meeting; i++) await sleep(20);
  assert.equal(cp.meeting, null, 'closed');
  assert.equal(cp.userOverride, null, 'the replay user is gone');
  assert.ok(readJsonl(cp.lastMeeting.jsonlPath).some((l) => l.type === 'end'));
});

test('capture fixes: the wire {from, to, via} is kept, the corrector adds its own after it', async () => {
  const { cp, send } = await setup();
  cp.startMeeting({ title: 'Fixes', source: 'manual' });
  hello(send, 'file');
  send({ type: 'final', speaker: 'them', seg: 1, t0: 1, t1: 3, text: 'Ship the Fieldbook build.', raw: 'Ship the field build.', fixes: [{ from: 'field', to: 'Fieldbook', via: 'ctc' }] });
  send({ type: 'final', speaker: 'them', seg: 2, t0: 4, t1: 6, text: 'Myah, can you ship it?', fixes: [{ from: 'Mya', to: 'Myah', via: 'ctc' }] });
  const fin = readJsonl(cp.meeting.jsonlPath).filter((l) => l.type === 'final');
  assert.deepEqual(fin[0].fixes, [{ from: 'field', to: 'Fieldbook', via: 'ctc' }]);
  assert.deepEqual(fin[1].fixes.map((f) => [f.from, f.to]), [['Mya', 'Myah'], ['Myah', 'Maya']]);
  cp.turns.reset();
});
