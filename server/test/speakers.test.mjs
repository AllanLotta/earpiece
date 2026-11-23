// Who spoke inside "them": speaker labels, the voice bank, naming by click,
// the post-call pass and the final .md rewrite. Stub LLM, temp dirs.
import { TMP, SERVER, sleep, readJsonl, vec, words, setup, hello, tmpDir } from './helpers.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { VoiceDb } from '../lib/voices.js';
import { runPost, postCommand, DEFAULT_APP_BIN } from '../lib/postcall.js';

test('voice bank: decide with min similarity and margin, learn by sample, unlearn, forget, guard', () => {
  const dir = tmpDir('vb');
  const file = path.join(dir, 'voices.json');
  const db = new VoiceDb({ file, guardRoot: path.join(dir, 'notes') });
  assert.equal(db.decide(vec([[0, 1]]), 'm').accepted, false, 'empty bank');
  db.learn('Maya Chen', vec([[0, 1], [1, 0.1]]), 12, { model: 'm', sampleKey: 'a:S1' });
  db.learn('Priya Nair', vec([[2, 1]]), 15, { model: 'm', sampleKey: 'a:S2' });
  assert.equal((fs.statSync(file).mode & 0o777).toString(8), '600');
  let d = db.decide(vec([[0, 1], [1, 0.2]]), 'm');
  assert.equal(d.accepted, true); assert.equal(d.best, 'Maya Chen');
  d = db.decide(vec([[0, 1], [2, 1]]), 'm'); // halfway between two people: no margin
  assert.equal(d.accepted, false);
  assert.equal(db.decide(vec([[5, 1]]), 'm').accepted, false, 'unknown voice');
  assert.equal(db.decide(vec([[0, 1]]), 'other-model').best, null, 'other model never compared');
  db.learn('Maya Chen', vec([[0, 1], [1, 0.12]]), 20, { model: 'm', sampleKey: 'a:S1' }); // same cluster: replaces
  assert.equal(db.list().find((p) => p.who === 'Maya Chen').samples, 1);
  assert.equal(db.list().find((p) => p.who === 'Maya Chen').seconds, 20);
  assert.ok(!JSON.stringify(db.list()).includes('centroid'), 'list has no vectors');
  db.unlearn('a:S2'); assert.equal(db.list().length, 1, 'only sample removed: person gone');
  assert.equal(db.forget('Maya'), true); assert.equal(db.list().length, 0);
  const inside = new VoiceDb({ file: path.join(dir, 'notes', 'voices.json'), guardRoot: path.join(dir, 'notes') });
  assert.throws(() => inside.learn('X', vec([[0, 1]]), 5, { sampleKey: 'k' }), /refused/);
});

test('speakers end to end: labels, split, voice name, click name (learns), the user refused, votes, final .md', async () => {
  const { cp, cfg, log, send, fin, spk } = await setup();
  // Maya is in the bank already.
  new VoiceDb({ file: cfg.voices.path }).learn('Maya Chen', vec([[0, 1], [5, 0.15]]), 30, { model: 'wespeaker', sampleKey: 'old:S1' });
  cp.startMeeting({ title: 'Speakers', participants: 'Priya, Maya', source: 'manual', record: true });
  const m = cp.meeting;
  hello(send);
  assert.deepEqual(log.sent.find((o) => o.type === 'record'), { type: 'record', base: path.join(cfg.record.dir, path.basename(m.mdPath, '.md')) }, 'record after a live hello');
  assert.deepEqual(m.participants, ['Priya Nair', 'Maya Chen']);
  assert.match(fs.readFileSync(m.mdPath, 'utf8'), /- Participants: Jordan, Priya Nair, Maya Chen/);
  spk(1, 4.8, 'S1'); fin('them', 1, 4.6, "Okay, let's get started with the release plan.");
  send({ type: 'voice', speaker: 'them', spk: 'S1', dur: 10.4, model: 'wespeaker', emb: vec([[0, 1], [5, 0.17], [7, 0.05]]) });
  assert.equal(cp.speakers.display('S1'), 'Maya');
  spk(5, 7.1, 'S2'); spk(7.3, 9.2, 'S3');
  fin('them', 5, 9, 'I can take the upload retry ticket. Sounds good to me.', { words: [...words(5, 7, 'I can take the upload retry ticket.'), ...words(7.4, 9, 'Sounds good to me.')] });
  await sleep(400); // the pause closes the turns
  const md1 = fs.readFileSync(m.mdPath, 'utf8');
  assert.match(md1, /\*\*\[\d\d:\d\d\] Maya:\*\* Okay, let's get started/);
  assert.match(md1, /\*\*\[\d\d:\d\d\] Them 2:\*\* I can take the upload retry ticket\./);
  assert.match(md1, /\*\*\[\d\d:\d\d\] Them 3:\*\* Sounds good to me\./);
  // Click: S2 is Diego (no voice yet: learns when it comes). The user is refused.
  assert.equal(cp.nameSpeaker({ spk: 'S2', who: 'Jordan' }).status, 400);
  assert.equal(cp.nameSpeaker({ spk: 'S2', who: 'Diego' }).ok, true);
  assert.equal(cp.speakers.display('S2'), 'Diego');
  send({ type: 'voice', speaker: 'them', spk: 'S2', dur: 10.2, model: 'wespeaker', emb: vec([[2, 1], [3, 0.2]]) });
  const bank = JSON.parse(fs.readFileSync(cfg.voices.path, 'utf8'));
  assert.ok(Object.values(bank.people).some((p) => p.who === 'Diego Ramos'), 'click-confirmed voice learned, full name');
  // A voice that matches the user (if it ever got into the bank) never names a "them" cluster.
  const raw = JSON.parse(fs.readFileSync(cfg.voices.path, 'utf8'));
  raw.people['jordan lee'] = { who: 'Jordan Lee', model: 'wespeaker', dim: 16, centroid: vec([[11, 1]]), seconds: 30, samples: [] };
  fs.writeFileSync(cfg.voices.path, JSON.stringify(raw));
  send({ type: 'voice', speaker: 'them', spk: 'S3', dur: 10, model: 'wespeaker', emb: vec([[11, 1], [12, 0.05]]) });
  assert.equal(cp.speakers.display('S3'), 'Them 3', 'never named as the user');
  // "thanks, Priya" votes for the previous other voice (S3), never names it.
  spk(10, 12.1, 'S1'); fin('them', 10, 12, 'Thanks, Priya. Diego, can you share the link?');
  await sleep(400);
  const s3 = cp.speakers.list().find((c) => c.spk === 'S3');
  assert.equal(s3.who, null); assert.equal(s3.suggestion.who, 'Priya');
  assert.equal(cp.llmCtx().label(m.turns[0]), 'Maya', 'prompt lines and the gate use the names');
  // Stop: the .md is rewritten with the final names (Them 2 -> Diego).
  await cp.stopMeeting({ recap: false, stopCapture: false });
  const md = fs.readFileSync(m.mdPath, 'utf8');
  assert.match(md, /\*\*\[\d\d:\d\d\] Diego:\*\* I can take the upload retry ticket\./);
  assert.match(md, /- Participants: Jordan, Priya Nair, Maya Chen, Diego Ramos/);
  assert.match(md, /- Unnamed voices: Them 3/);
  assert.match(md, /## Earpiece/);
  const jl = readJsonl(m.jsonlPath);
  assert.ok(jl.some((l) => l.type === 'spk' && l.spk === 'S2'));
  const v = jl.filter((l) => l.type === 'voice');
  assert.ok(v.length === 3 && v.every((l) => !('emb' in l)), 'voice lines without the vector');
  assert.ok(jl.some((l) => l.type === 'final' && l.spk === 'S3' && l.part === 1), 'split final in the .jsonl');
  assert.ok(jl.some((l) => l.type === 'speaker_name' && l.who && l.src === 'click'));
});

test('no spk at all: same .md and turns (no rewrite, "Them")', async () => {
  const { cp, fin, send } = await setup();
  cp.startMeeting({ title: 'Legacy', source: 'manual' });
  const m = cp.meeting;
  hello(send, 'file');
  fin('them', 1, 3, 'Okay, quick update on the build.');
  fin('me', 4, 5, 'Sounds good.');
  await sleep(400);
  const before = fs.readFileSync(m.mdPath, 'utf8');
  assert.match(before, /- Participants: Jordan \+ others \(not identified\)/);
  assert.match(before, /\*\*\[\d\d:\d\d\] Them:\*\* Okay, quick update/);
  await cp.stopMeeting({ recap: false, stopCapture: false });
  const after = fs.readFileSync(m.mdPath, 'utf8');
  assert.ok(after.startsWith(before), 'transcript untouched, only the Earpiece section appended');
});

test('post-call pass: fake --post-diar relabels the .md with the offset; failure keeps the live .md', async () => {
  for (const mode of ['ok', 'fail', 'timeout']) {
    const { cp, cfg, send, fin, spk } = await setup();
    const ev = path.join(TMP, `post-${mode}.jsonl`);
    // Post clusters in the file's clock (offset 2 s): P1 = 0..5 (capture 2..7), P2 = 5..12 (capture 7..14).
    fs.writeFileSync(ev, [
      { type: 'spk', speaker: 'them', t0: 0, t1: 5, spk: 'P1', src: 'post' },
      { type: 'spk', speaker: 'them', t0: 5.2, t1: 12, spk: 'P2', src: 'post' },
      { type: 'voice', speaker: 'them', spk: 'P2', dur: 6, model: 'wespeaker', emb: vec([[9, 1]]) },
    ].map((x) => JSON.stringify(x)).join('\n'));
    cfg.post.cmd = [process.execPath, path.join(SERVER, 'tools/fake-post.mjs'), '--post-diar', '{audio}', '--events', ev, ...(mode === 'fail' ? ['--fail'] : []), ...(mode === 'timeout' ? ['--sleep', '3000'] : [])];
    cfg.post.timeoutMs = 800;
    new VoiceDb({ file: cfg.voices.path }).learn('Priya Nair', vec([[9, 1], [8, 0.1]]), 20, { model: 'wespeaker', sampleKey: 'x:S9' });
    cp.startMeeting({ title: `Post ${mode}`, source: 'manual', record: true });
    const m = cp.meeting;
    hello(send);
    fs.mkdirSync(path.dirname(m.rec.base), { recursive: true });
    fs.writeFileSync(`${m.rec.base}.them.m4a`, 'fake audio');
    send({ type: 'status', level: 'info', code: 'rec_started', message: 'offset=2.0' });
    assert.equal(m.rec.offset, 2);
    // Live: one voice only (S1) for both people.
    spk(2, 14, 'S1');
    fin('them', 2, 6.8, 'We should ship the build on Friday.', { words: words(2, 6.8, 'We should ship the build on Friday.') });
    fin('them', 7.2, 13.5, 'I think we need one more day for QA.', { words: words(7.2, 13.5, 'I think we need one more day for QA.') });
    await sleep(400);
    await cp.stopMeeting({ recap: false, stopCapture: false });
    const md = fs.readFileSync(m.mdPath, 'utf8');
    const post = readJsonl(m.jsonlPath).find((l) => l.type === 'post');
    if (mode === 'ok') {
      assert.equal(post.ok, true);
      assert.match(md, /\*\*\[\d\d:\d\d\] Them 1:\*\* We should ship the build on Friday\./);
      assert.match(md, /\*\*\[\d\d:\d\d\] Priya:\*\* I think we need one more day for QA\./, 'post voice matched the bank');
    } else {
      assert.equal(post.ok, false, `${mode}: logged`);
      assert.match(md, /\*\*\[\d\d:\d\d\] Them 1:\*\* We should ship the build on Friday\.\n\n\*\*\[\d\d:\d\d\] Them 1:\*\* I think we need one more day/, `${mode}: live .md kept`);
    }
  }
});

test('runPost: missing binary and bad exit never throw', async () => {
  assert.equal((await runPost({ bin: '/nonexistent/x', args: [] })).ok, false);
  assert.equal((await runPost({ bin: process.execPath, args: ['-e', 'process.exit(3)'] })).ok, false);
});

test('post-call default command: the capture binary inside app/build', () => {
  assert.equal(DEFAULT_APP_BIN, path.resolve(SERVER, '..', 'app', 'build', 'Earpiece.app', 'Contents', 'MacOS', 'Earpiece'));
  const { bin, args } = postCommand({ post: { cmd: null } }, '/tmp/a.them.m4a');
  assert.equal(bin, DEFAULT_APP_BIN);
  assert.deepEqual(args, ['--post-diar', '/tmp/a.them.m4a']);
});

test('recording is off by default: a live call is not recorded and the post-call pass is skipped cleanly', async () => {
  const { cp, cfg, log, send, fin } = await setup();
  assert.equal(cfg.record.enabled, false, 'default config');
  cp.startMeeting({ title: 'No recording', source: 'manual' });
  const m = cp.meeting;
  hello(send);
  assert.ok(!log.sent.some((o) => o.type === 'record'), 'the app is not asked to record');
  assert.ok(!m.rec);
  assert.equal(cp.meetingInfo().recording, false);
  fin('them', 1, 3, 'Can we ship the build on Friday?');
  fin('me', 4, 5, 'Yes, Friday works.');
  await sleep(400);
  const r = await cp.stopMeeting({ recap: false, stopCapture: false });
  assert.equal(r.ok, true);
  assert.equal(r.post, false);
  const jl = readJsonl(m.jsonlPath);
  assert.ok(!jl.some((l) => l.type === 'record' || l.type === 'post'), 'no record or failed post line');
  assert.match(fs.readFileSync(m.mdPath, 'utf8'), /Friday works/);
  assert.ok(!fs.existsSync(cfg.record.dir) || !fs.readdirSync(cfg.record.dir).some((f) => f.startsWith(path.basename(m.mdPath, '.md'))));
  // record.enabled turns it on for every live call.
  const b = await setup();
  b.cfg.record.enabled = true;
  b.cp.startMeeting({ title: 'Always', source: 'manual' });
  hello(b.send);
  assert.ok(b.log.sent.some((o) => o.type === 'record'));
  b.cp.turns.reset();
});

test('replay never asks to record; file mode neither', async () => {
  const { cp, log, send, s } = await setup();
  s.source = 'replay';
  cp.startMeeting({ title: 'Replay', source: 'replay', outputDir: path.join(TMP, 'replays'), record: true });
  hello(send, 'live');
  assert.ok(!log.sent.some((o) => o.type === 'record'));
  cp.turns.reset();
  const b = await setup();
  b.cp.startMeeting({ title: 'File', source: 'manual', record: true });
  hello(b.send, 'file');
  assert.ok(!b.log.sent.some((o) => o.type === 'record'));
  b.cp.turns.reset();
});
