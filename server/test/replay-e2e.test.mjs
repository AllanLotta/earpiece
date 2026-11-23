// End to end: the real server (fake claude) replays capture fixtures over
// its HTTP API. Temp dirs only; ports 4527/4528 and 4537/4538.
import { TMP, SERVER, FIXTURES, FAKE_CLAUDE, sleep, vec, readJsonl } from './helpers.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';

async function startServer(name, { http, ingest, voices = null, overlay = {} }) {
  const T = fs.mkdtempSync(path.join(TMP, `${name}-`));
  fs.copyFileSync(path.join(FIXTURES, 'vocab.json'), path.join(T, 'vocab.json'));
  if (voices) fs.writeFileSync(path.join(T, 'voices.json'), JSON.stringify(voices));
  fs.writeFileSync(path.join(T, 'config.json'), JSON.stringify({ profile: { name: 'Jordan Lee' }, ...overlay }));
  const env = {
    ...process.env, EARPIECE_CONFIG: path.join(T, 'config.json'), EARPIECE_STATE_DIR: path.join(T, 'state'),
    EARPIECE_OUTPUT_DIR: path.join(T, 'calls'), EARPIECE_REPLAY_OUTPUT_DIR: path.join(T, 'replays'),
    EARPIECE_VOCAB: path.join(T, 'vocab.json'), EARPIECE_VOICES: path.join(T, 'voices.json'), EARPIECE_RECORD_DIR: path.join(T, 'audio'),
    EARPIECE_CLAUDE_BIN: FAKE_CLAUDE, EARPIECE_HTTP_PORT: String(http), EARPIECE_INGEST_PORT: String(ingest),
    FAKE_CLAUDE_TTFT_MS: '60', FAKE_CLAUDE_WORD_MS: '5',
  };
  const out = fs.openSync(path.join(T, 'server.log'), 'w');
  const srv = spawn(process.execPath, [path.join(SERVER, 'index.js')], { env, stdio: ['ignore', out, out] });
  const base = `http://127.0.0.1:${http}`;
  const api = async (p, body) => {
    const r = await fetch(base + p, body === undefined ? {} : { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    return r.json();
  };
  let up = false;
  for (let i = 0; i < 50 && !up; i++) { await sleep(200); up = await api('/api/state').then((s) => s.app === 'earpiece').catch(() => false); }
  const stop = async () => {
    if (process.env.KEEP_LOG) fs.copyFileSync(path.join(T, 'server.log'), process.env.KEEP_LOG);
    await api('/api/shutdown', {}).catch(() => {});
    for (let i = 0; i < 60 && srv.exitCode === null; i++) await sleep(100);
    if (srv.exitCode === null) srv.kill('SIGKILL');
  };
  if (!up) { await stop(); assert.fail(`server did not start:\n${fs.readFileSync(path.join(T, 'server.log'), 'utf8')}`); }
  const closed = async (tries = 200) => { for (let i = 0; i < tries; i++) { await sleep(150); const s = await api('/api/state'); if (!s.meeting.open && s.meeting.last) return s.meeting.last; } return null; };
  return { T, api, stop, closed };
}

test('replay with three voices: names in the panel API, the .md and the voice bank', { timeout: 60000 }, async () => {
  const bank = { version: 1, people: { 'maya chen': { who: 'Maya Chen', model: 'wespeaker', dim: 16, centroid: vec([[0, 1], [5, 0.15]]), seconds: 40, samples: [] } } };
  const s = await startServer('speakers', { http: 4528, ingest: 4527, voices: bank, overlay: { voices: { learnInReplay: true } } });
  try {
    // Started without the CLI: the state dir and run/ are still private.
    const mode = (p) => fs.statSync(p).mode & 0o777;
    assert.equal(mode(path.join(s.T, 'state')), 0o700, 'state dir 700');
    assert.equal(mode(path.join(s.T, 'state', 'run')), 0o700, 'run/ 700');
    const r = await s.api('/api/replay', { path: path.join(FIXTURES, 'speakers.jsonl'), speed: 4, participants: 'Priya, Maya' });
    assert.ok(r.ok, JSON.stringify(r));
    // Click in the middle of the call: S2 is Diego.
    let named = null;
    for (let i = 0; i < 100 && !named; i++) {
      await sleep(100);
      const sp = await s.api('/api/speakers');
      if (sp.clusters.some((c) => c.spk === 'S2')) named = await s.api('/api/speaker/name', { spk: 'S2', who: 'Diego' });
    }
    assert.ok(named?.ok, JSON.stringify(named));
    const runs = fs.readdirSync(path.join(s.T, 'state', 'run'));
    assert.ok(runs.length, 'a run folder for the meeting (prompts with the profile)');
    for (const f of ['system-fast.md', 'system-deep.md', 'system-gate.md']) assert.equal(mode(path.join(s.T, 'state', 'run', runs[0], f)), 0o600, `${f} 600`);
    const last = await s.closed();
    assert.ok(last, 'replay ended and the meeting closed');
    const md = fs.readFileSync(last.mdPath, 'utf8');
    assert.match(md, /- Participants: Jordan, Priya Nair, Maya Chen, Diego Ramos/);
    assert.match(md, /- Unnamed voices: Them 3/);
    // (No partials in the fixture: the wall-clock pause closes each final as its own turn.)
    assert.match(md, /\*\*\[\d\d:\d\d\] Maya:\*\* Okay, let's get started with the release plan\.\n\n\*\*\[\d\d:\d\d\] Maya:\*\* We ship the partner app build on Friday\./);
    assert.match(md, /\*\*\[\d\d:\d\d\] Diego:\*\* I can take the upload retry ticket this sprint\.\n/, 'split final, first half');
    assert.match(md, /\*\*\[\d\d:\d\d\] Them 3:\*\* Sounds good, that works for me\.\n/, 'split final, second half');
    assert.match(md, /\*\*\[\d\d:\d\d\] Them 3:\*\* Jordan, what do you think about the OTA policy/);
    assert.match(md, /\*\*\[\d\d:\d\d\] Me:\*\* I'd keep runtime version/);
    assert.match(md, /\*\*\[\d\d:\d\d\] Diego:\*\* Sure, I'll paste it in the channel\./, 'late label');
    assert.match(md, /### \[\d\d:\d\d\] Answer \(auto\)\n> .*OTA policy/);
    assert.match(md, /_Understood as: /);
    const jl = readJsonl(last.jsonlPath);
    assert.ok(jl.filter((l) => l.type === 'voice').every((l) => !('emb' in l)));
    assert.ok(jl.some((l) => l.type === 'speaker_name' && l.spk === 'S1' && l.src === 'voice' && l.who === 'Maya Chen'));
    const saved = JSON.parse(fs.readFileSync(path.join(s.T, 'voices.json'), 'utf8'));
    assert.ok(saved.people['diego ramos'], 'Diego learned from the click');
    assert.equal((fs.statSync(path.join(s.T, 'voices.json')).mode & 0o777).toString(8), '600');
    assert.ok(last.speakers.some((c) => c.spk === 'S3' && !c.who));
    assert.ok(!JSON.stringify(await s.api('/api/speakers')).includes('centroid'));
  } finally { await s.stop(); }
});

test('the demo fixture: cards for the questions to Jordan, a fictional user, the meeting closes', { timeout: 90000 }, async () => {
  // The user's own name is someone else: the demo plays Jordan anyway.
  const s = await startServer('demo', { http: 4538, ingest: 4537, overlay: { profile: { name: 'Alex Kim' } } });
  try {
    const r = await s.api('/api/replay', { path: 'demo.jsonl', speed: 12 });
    assert.ok(r.ok, JSON.stringify(r));
    assert.ok(r.durationSec > 10 && r.durationSec < 20, `about 3 minutes at speed 12 (${r.durationSec} s)`);
    let st = null;
    for (let i = 0; i < 40 && !(st && st.meeting.open); i++) { await sleep(100); st = await s.api('/api/state'); }
    assert.equal(st.meeting.title, 'Demo: crash spike and offline mode');
    assert.equal(st.meeting.user, 'Jordan Lee');
    const last = await s.closed(400);
    assert.ok(last, 'closed at the end of the replay');
    assert.ok(last.mdPath.includes(path.join(s.T, 'replays')), 'demo output stays out of the calls folder');
    const md = fs.readFileSync(last.mdPath, 'utf8');
    assert.match(md, /- Participants: Jordan, Maya( Chen)?, Diego( Ramos)?/);
    const autos = (md.match(/### \[\d\d:\d\d\] Answer \(auto\)/g) || []).length;
    assert.ok(autos >= 4 && autos <= 6, `one auto answer per question to Jordan (${autos})`);
    const asked = [...md.matchAll(/### \[\d\d:\d\d\] Answer \(auto\)\n> (.*)/g)].map((m) => m[1]);
    assert.equal(new Set(asked).size, asked.length, `no question answered twice: ${JSON.stringify(asked)}`);
    assert.match(md, /How long would offline mode take|offline mode/);
    assert.ok(!/Alex/.test(md), 'the real profile name never shows in the demo');
    assert.ok(!fs.existsSync(path.join(s.T, 'calls')) || !fs.readdirSync(path.join(s.T, 'calls')).length);
  } finally { await s.stop(); }
});
