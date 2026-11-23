// Question detection, turn assembly, buttons, notes digest, capture message
// validation. No LLM.
import { sleep, USER } from './helpers.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { analyzeTurn, analyzeRecent, clearVocative, nameVotes, hesitant, Deduper } from '../lib/detect.js';
import { TurnAssembler } from '../lib/turns.js';
import { Timeline, splitFinal } from '../lib/speakers.js';
import { loadButtons, render, buildDigest } from '../lib/prompts.js';
import { loadConfig } from '../lib/config.js';
import { validate } from '../lib/ingest.js';

const names = { me: ['jordan', 'jordon'], others: ['maya', 'diego', 'priya', 'sam'] };
const words = (t0, t1, text) => { const ws = text.split(' '); const d = (t1 - t0) / ws.length; return ws.map((w, i) => [t0 + i * d, t0 + (i + 1) * d - 0.05, w]); };

test('questions for the user are candidates', () => {
  for (const t of [
    'Jordan, you looked at the cache code last sprint, right? What do you think is going on?',
    "Nice, that's basically what I want. And the client generates the key?",
    'Jordan, would you be up for owning that one this sprint? Like a first ticket that is not too scary?',
    'Awesome. What would you need from us to get going?',
    'We ship most fixes over the air. Have you used a staged rollout before?',
    'Walk me through how you would structure the sync engine',
    "Right. And what's your take on the state library? Maya said we're on a custom store for most screens.",
    'Perfect. Anything else from anyone?',
    "Jordan, I'd like you to take the upload bug.",
    "I'd like Jordan to take the upload bug.",
    'Jordan o que você acha disso?',
  ]) assert.equal(analyzeTurn(t, names).candidate, true, t);
});

test('non-questions and questions to others are not candidates', () => {
  for (const t of [
    'Okay.', 'Yeah, sounds good.', 'Thanks everyone. Bye.', 'Mhm',
    'The sync API is there, it takes the record ID and the payload.',
    'Maya, do you want to walk us through the board?',
    'Diego, can you pair with Jordan tomorrow on the upload flow?',
    'For the ETA we compute it server side, by the way, so the app just displays it.',
    "It's mostly big photos on bad connections. The upload times out and there's no retry.",
    'Can everyone hear me?',
  ]) assert.equal(analyzeTurn(t, names).candidate, false, t);
});

test('without a user name, a name never counts as the user', () => {
  const none = { me: [], others: ['maya'] };
  assert.ok(!analyzeTurn('Jordan, can you take it?', none).reasons.includes('named'));
  assert.ok(analyzeTurn('Can you take the upload bug?', none).candidate, 'a direct "you" still counts');
});

test('question focus is the last question sentence', () => {
  const a = analyzeTurn('So we shipped the tip flow yesterday. It went fine. Jordan, how is the upload retry going? I saw the PR.', names);
  assert.match(a.question, /how is the upload retry going\?/);
});

test('recent window, clear vocative, name votes, hesitation', () => {
  const N = { me: ['jordan'], others: ['maya', 'diego'] };
  const parts = [
    { t0: 0, t1: 6, text: 'Jordan mentioned the crash last week and I looked at the logs.' },
    { t0: 6.5, t1: 20, text: 'There is a lot to go over in the release. The build is slow. The cache is cold. The runners are old.' },
    { t0: 21, t1: 25, text: 'We also moved the staging bucket and nobody noticed for a while.' },
    { t0: 30, t1: 33, text: 'Can someone review the PR today?' },
  ];
  const whole = analyzeTurn(parts.map((p) => p.text).join(' '), N);
  const win = analyzeRecent(parts, N, { minWords: 30, minSentences: 4, maxParts: 3 });
  assert.ok(win.window.startsWith('There is a lot') && win.window.endsWith('Can someone review the PR today?'), win.window);
  assert.ok(!win.reasons.includes('named'), 'the name 30 s earlier does not count');
  // A closing "Thank you." keeps the question before it.
  assert.ok(analyzeRecent([{ text: 'So how do you see the outlook for next year?' }, { text: 'Thank you.' }], N).candidate);
  assert.ok(whole.candidate);
  assert.ok(analyzeTurn('Jordan, can you take the upload bug?', N).reasons.includes('vocative'));
  assert.ok(!analyzeTurn('So I talked to Jordan. What do you think about it?', N).reasons.includes('vocative'), 'name near, not addressed: gate');
  assert.equal(clearVocative('Jordan Smith.', ['jordan']), null);
  assert.deepEqual(nameVotes('Thanks, Maya. Diego, can you take it?', N.others), { prev: ['maya'], next: ['diego'] });
  assert.ok(hesitant('Um.') && hesitant('So...') && hesitant("That's a good question, let me see"));
  assert.ok(!hesitant('We used a write queue with a custom retry layer in the last project'));
});

test('dedupe catches repeats', () => {
  const d = new Deduper({ windowMs: 60000, threshold: 0.6 });
  d.add('Have you used a staged rollout in production before?');
  assert.equal(d.seen('have you used a staged rollout in production before'), true);
  assert.equal(d.seen('What would you need from us to get going?'), false);
});

test('turns merge finals and close on pause and speaker change', async () => {
  const ta = new TurnAssembler({ pauseMs: 80, partialHoldMs: 300 });
  const turns = []; ta.on('turn', (t) => turns.push(t));
  ta.final({ speaker: 'them', seg: 0, t0: 1, t1: 2, text: 'Hello there.' });
  ta.partial({ speaker: 'them', seg: 1, t0: 2.05, t1: 2.5, text: 'how are' });
  ta.final({ speaker: 'them', seg: 1, t0: 2.05, t1: 3, text: 'How are you?' });
  assert.equal(turns.length, 0);
  ta.final({ speaker: 'me', seg: 0, t0: 3.2, t1: 4, text: 'Good.' });
  assert.equal(turns.length, 1);
  assert.equal(turns[0].text, 'Hello there. How are you?');
  assert.equal(turns[0].reason, 'speaker_change');
  await sleep(150);
  assert.equal(turns.length, 2);
  assert.equal(turns[1].reason, 'pause');
});

test('a partial holds the turn open while the speaker keeps talking', async () => {
  const ta = new TurnAssembler({ pauseMs: 60, partialHoldMs: 400 });
  const turns = []; ta.on('turn', (t) => turns.push(t));
  ta.final({ speaker: 'them', seg: 0, t0: 0, t1: 1, text: 'First part.' });
  await sleep(40);
  ta.partial({ speaker: 'them', seg: 1, t0: 1.2, t1: 1.5, text: 'and then' });
  await sleep(90);
  assert.equal(turns.length, 0, 'held by partial');
  ta.final({ speaker: 'them', seg: 1, t0: 1.05, t1: 2, text: 'And then the second.' });
  await sleep(120);
  assert.equal(turns.length, 1);
  assert.equal(turns[0].text, 'First part. And then the second.');
});

test('empty finals never make a turn; a late overlapping "me" final does not split "them"', async () => {
  const ta = new TurnAssembler({ pauseMs: 400, partialHoldMs: 300 });
  const turns = []; ta.on('turn', (t) => turns.push(t));
  ta.final({ speaker: 'me', seg: 1, t0: 0, t1: 1, text: '', dropped: 'echo' });
  ta.final({ speaker: 'them', seg: 1, t0: 10, t1: 12, text: 'So the plan is.' });
  ta.final({ speaker: 'me', seg: 2, t0: 11, t1: 11.4, text: 'Yeah.' }); // arrives late, overlaps
  assert.equal(turns.length, 0, 'them turn not split');
  ta.final({ speaker: 'them', seg: 2, t0: 12.3, t1: 14, text: 'Jordan takes the retry.' });
  await sleep(600);
  assert.deepEqual(turns.map((t) => t.speaker), ['them', 'me']);
  assert.equal(turns[0].text, 'So the plan is. Jordan takes the retry.');
});

test('an audio-time pause splits a turn even when the timer was held', () => {
  const ta = new TurnAssembler({ pauseMs: 1200, partialHoldMs: 3000 });
  const turns = []; ta.on('turn', (t) => turns.push(t));
  ta.final({ speaker: 'them', seg: 1, t0: 0, t1: 2, text: 'First thought.' });
  ta.final({ speaker: 'them', seg: 2, t0: 3.5, t1: 5, text: 'Second, after a pause.' });
  assert.equal(turns.length, 1);
  assert.equal(turns[0].text, 'First thought.');
  ta.reset();
});

test('timeline: dominant speaker, nearest, split of a final at a change (min 1 s or 3 words)', () => {
  const tl = new Timeline();
  tl.add({ t0: 0, t1: 3, spk: 'S1' }); tl.add({ t0: 3.2, t1: 6, spk: 'S2' });
  assert.equal(tl.labelAt(0.5, 2.5).spk, 'S1');
  assert.equal(tl.labelAt(2, 5).spk, 'S2', 'S2 covers more');
  assert.equal(tl.labelAt(10, 11), null);
  const W = [...words(0, 3, 'I can take the upload ticket.'), ...words(3.3, 5.5, 'Sounds good to me.')];
  const ps = splitFinal({ t0: 0, t1: 5.5, text: 'x', words: W }, tl);
  assert.deepEqual(ps.map((p) => p.spk), ['S1', 'S2']);
  assert.equal(ps[0].text, 'I can take the upload ticket.');
  assert.equal(ps[1].text, 'Sounds good to me.');
  // A one-word, 0.3 s tail of another speaker stays with the dominant one.
  const tl2 = new Timeline(); tl2.add({ t0: 0, t1: 3, spk: 'S1' }); tl2.add({ t0: 3, t1: 3.4, spk: 'S2' });
  const W2 = [...words(0, 3, 'We ship on Friday then.'), [3.05, 3.35, 'Yeah.']];
  assert.equal(splitFinal({ t0: 0, t1: 3.4, text: 'x', words: W2 }, tl2).length, 1);
  // No words: no split, dominant label.
  assert.equal(splitFinal({ t0: 0, t1: 5.5, text: 'x' }, tl)[0].spk, 'S1');
});

test('turns: a known other speaker closes the "them" turn; a late label splits the open turn', () => {
  const ta = new TurnAssembler({ pauseMs: 5000, partialHoldMs: 6000 });
  const got = []; ta.on('turn', (t) => got.push(t));
  ta.final({ speaker: 'them', seg: 1, t0: 0, t1: 2, text: 'First idea.', spk: 'S1' });
  ta.final({ speaker: 'them', seg: 2, t0: 2.2, t1: 4, text: 'Second idea.', spk: 'S1' });
  ta.final({ speaker: 'them', seg: 3, t0: 4.2, t1: 6, text: 'I disagree.', spk: 'S2' });
  assert.equal(got.length, 1); assert.equal(got[0].reason, 'speaker_change'); assert.equal(got[0].spk, 'S1');
  assert.equal(got[0].text, 'First idea. Second idea.');
  // Labels unknown at final time, then they arrive.
  ta.final({ speaker: 'them', seg: 4, t0: 6.2, t1: 8, text: 'Still me.' });
  const tl = new Timeline(); tl.add({ t0: 4.2, t1: 6.1, spk: 'S2' }); tl.add({ t0: 6.1, t1: 8.2, spk: 'S3' });
  assert.ok(ta.relabel((a, b) => tl.labelAt(a, b)?.spk ?? null));
  assert.equal(got.length, 2); assert.equal(got[1].spk, 'S2'); assert.equal(got[1].text, 'I disagree.');
  assert.equal(ta.open.them.spk, 'S3'); assert.equal(ta.open.them.texts.join(' '), 'Still me.');
  // Late labels re-split a final with word times.
  const W = [...words(10, 13, 'I can take the upload ticket.'), ...words(13.3, 15.5, 'Sounds good to me.')];
  ta.final({ speaker: 'them', seg: 5, t0: 10, t1: 15.5, text: 'I can take the upload ticket. Sounds good to me.', words: W });
  tl.add({ t0: 10, t1: 13.1, spk: 'S3' }); tl.add({ t0: 13.2, t1: 15.6, spk: 'S1' });
  ta.relabel((a, b) => tl.labelAt(a, b)?.spk ?? null, (p) => splitFinal(p, tl));
  assert.equal(got.at(-1).text, 'Still me. I can take the upload ticket.');
  assert.equal(ta.open.them.spk, 'S1'); assert.equal(ta.open.them.texts.join(' '), 'Sounds good to me.');
  ta.reset();
});

test('buttons load from files with front matter, sorted, eight shipped, all in English', () => {
  const cfg = loadConfig();
  const b = loadButtons(cfg.paths.buttons);
  assert.deepEqual(b.map((x) => x.id), ['answer', 'say', 'followup', 'recap', 'explain', 'context', 'deep', 'actions']);
  assert.deepEqual(b.map((x) => x.hotkey), ['1', '2', '3', '4', '5', '6', '7', '8']);
  assert.deepEqual(b.map((x) => x.label), ['Answer', 'What do I say?', 'Follow-ups', 'Recap', 'Explain', 'Context', 'Go deeper', 'My tasks']);
  assert.equal(b.find((x) => x.id === 'context').lane, 'deep');
  assert.match(render('Q: {{question}} S: {{selection}}', { question: 'why?' }), /Q: why\? S: \(none\)/);
});

test('notes digest: listed files first, under the cap; no notes folder, no digest', () => {
  const cfg = loadConfig();
  const d = buildDigest(cfg.notes);
  assert.deepEqual(d.files, ['about-me.md', 'projects/atlas.md', 'projects/fieldbook.md']);
  assert.ok(d.approxTokens <= cfg.notes.maxTokens);
  const small = buildDigest({ ...cfg.notes, maxTokens: 2000 });
  assert.ok(small.skipped.includes('projects/fieldbook.md'), JSON.stringify(small.skipped));
  assert.deepEqual(buildDigest({ ...cfg.notes, root: null }).files, []);
  assert.equal(cfg.profile.name, USER);
});

test('capture message validation', () => {
  assert.equal(validate({ type: 'final', speaker: 'them', seg: 1, t0: 0, t1: 1, text: 'x' }), null);
  assert.ok(validate({ type: 'final', speaker: 'bob', text: 'x' }));
  assert.ok(validate({ type: 'nope' }));
  assert.ok(validate(null));
  assert.ok(validate({ type: 'spk', speaker: 'them', t0: 2, t1: 1, spk: 'S1' }), 't1 before t0');
  const bad = { type: 'final', speaker: 'them', text: 'x', words: [[0, 1]] };
  assert.equal(validate(bad), null, 'bad word timings never cost the final');
  assert.equal(bad.words, undefined);
});
