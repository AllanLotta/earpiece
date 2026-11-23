// Shared test setup. Importing this module points every Earpiece path at a
// fresh temp dir (config, state, calls, vocabulary, voices, audio) and the
// AI at the fake CLI, so no test ever touches ~/.earpiece, ~/Documents or the
// real `claude`. Import it before anything that calls loadConfig().
//   node --test server/test/*.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const HERE = path.dirname(fileURLToPath(import.meta.url));
export const SERVER = path.resolve(HERE, '..');
export const FIXTURES = path.join(HERE, 'fixtures');
export const FAKE_CLAUDE = path.join(SERVER, 'tools', 'fake-claude.mjs');
export const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'earpiece-test-'));

export const USER = 'Jordan Lee';
export const NOTES = path.join(TMP, 'notes');
fs.mkdirSync(path.join(NOTES, 'projects'), { recursive: true });
fs.writeFileSync(path.join(NOTES, 'about-me.md'), '# About me\n\nMobile engineer on the Fieldbook team. Six years of React Native.\n');
fs.writeFileSync(path.join(NOTES, 'projects', 'fieldbook.md'), `# Fieldbook\n\nThe mobile app for field teams. Offline mode is the top request.\n\n${'Filler line for the digest cap. '.repeat(220)}\n`);
fs.writeFileSync(path.join(NOTES, 'projects', 'atlas.md'), '# Atlas\n\nThe internal admin dashboard.\n');

fs.copyFileSync(path.join(FIXTURES, 'vocab.json'), path.join(TMP, 'vocab.json'));
fs.writeFileSync(path.join(TMP, 'config.json'), JSON.stringify({
  profile: { name: USER, about: 'Senior mobile engineer on the Fieldbook team.' },
  notes: { root: NOTES, files: ['about-me.md'], dirs: ['projects'] },
}));

Object.assign(process.env, {
  EARPIECE_CONFIG: path.join(TMP, 'config.json'),
  EARPIECE_STATE_DIR: path.join(TMP, 'state'),
  EARPIECE_OUTPUT_DIR: path.join(TMP, 'calls'),
  EARPIECE_REPLAY_OUTPUT_DIR: path.join(TMP, 'replays'),
  EARPIECE_VOCAB: path.join(TMP, 'vocab.json'),
  EARPIECE_VOICES: path.join(TMP, 'voices.json'),
  EARPIECE_RECORD_DIR: path.join(TMP, 'audio'),
  EARPIECE_CLAUDE_BIN: FAKE_CLAUDE,
});
delete process.env.EARPIECE_POST_CMD;
delete process.env.EARPIECE_AUTO;

test.after(() => fs.rmSync(TMP, { recursive: true, force: true }));

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export const tmpDir = (name = 'x') => fs.mkdtempSync(path.join(TMP, `${name}-`));
export const readJsonl = (file) => fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
// A unit vector with the given [index, value] pairs (a fake voice embedding).
export const vec = (pairs, n = 16) => { const v = new Array(n).fill(0); for (const [i, x] of pairs) v[i] = x; const m = Math.hypot(...v); return v.map((x) => x / m); };
// Word timings spread evenly over [t0, t1].
export const words = (t0, t1, text) => { const ws = text.split(' '); const d = (t1 - t0) / ws.length; return ws.map((w, i) => [t0 + i * d, t0 + (i + 1) * d - 0.05, w]); };

export function assertInTmp(cfg) {
  for (const p of [cfg.stateDir, cfg.outputDir, cfg.replayOutputDir, cfg.vocab.source, cfg.vocab.file, cfg.vocab.candidates, cfg.voices.path, cfg.record.dir, cfg.paths.run]) {
    assert.ok(p.startsWith(TMP), `test path outside the temp dir: ${p}`);
  }
  assert.equal(cfg.llm.claudeBin, FAKE_CLAUDE, 'tests use the fake claude');
}

// loadConfig() inside the temp dir, with fast turns and no speculation (tests
// that need them turn them back on).
export async function testConfig(over = {}) {
  const { loadConfig } = await import('../lib/config.js');
  const cfg = loadConfig();
  assertInTmp(cfg);
  cfg.turns = { ...cfg.turns, pauseMs: 300, partialHoldMs: 600 };
  cfg.auto = { ...cfg.auto, minGapMs: 0, manualHoldMs: 0, speculative: { ...cfg.auto.speculative, enabled: false }, ...(over.auto || {}) };
  return Object.assign(cfg, { ...over, auto: cfg.auto });
}

// A Copilot with a stub LLM (no processes) and a real Meeting in the temp dir.
export async function setup(over = {}) {
  const { Copilot } = await import('../lib/copilot.js');
  const cfg = await testConfig(over);
  const cp = new Copilot(cfg);
  const log = { asks: [], shown: [], discarded: [], gates: [], sent: [], checks: [] };
  let seq = 0;
  Object.assign(cp.llm, {
    start() { this.running = true; }, async stop() { this.running = false; }, notice() {}, finalRecap: async () => null,
    ask(o) {
      const card = { id: `c${++seq}`, hidden: !!o.hidden, status: 'streaming', question: o.question, text: '', t0: performance.now(), lane: 'fast', auto: o.kind === 'auto', label: o.label, task: o.task };
      log.asks.push(card); if (!card.hidden) log.shown.push(card);
      this.active.fast = card.id; this.cards.set(card.id, card);
      return card;
    },
    reveal(c) { if (!c.hidden || c.status !== 'streaming') return false; c.hidden = false; log.shown.push(c); return true; },
    discard(c, why) { c.status = 'discarded'; log.discarded.push({ c, why }); if (this.active.fast === c.id) this.active.fast = null; },
    check(line, label) { log.checks.push({ line, label }); return new Promise((resolve) => log.gates.push(resolve)); },
  });
  const finish = (c) => { c.status = 'done'; if (cp.llm.active.fast === c.id) cp.llm.active.fast = null; cp.llm.emit('autoEnd', c); };
  const s = { id: 7, source: 'tcp', alive: true, speed: 1, send: (o) => log.sent.push(o) };
  cp.hub.session = s;
  const send = (m) => cp.onMessage(m, s);
  const seg = { me: 0, them: 0 };
  const fin = (speaker, t0, t1, text, extra = {}) => send({ type: 'final', speaker, seg: ++seg[speaker], t0, t1, text, ...extra });
  const spk = (t0, t1, id) => send({ type: 'spk', speaker: 'them', t0, t1, spk: id, conf: 0.9, src: 'diar' });
  return { cp, cfg, log, s, send, fin, spk, finish };
}

export const hello = (send, mode = 'live', extra = {}) => send({ type: 'hello', v: 2, mode, locale: 'en-US', streams: ['me', 'them'], features: ['spk', 'voice', 'words', 'rec'], ...extra });

// A fake worker for Llm tests: records what it is sent.
export function fakeWorker(name = 'fast-1', role = 'fast') {
  return { name, role, alive: true, cursor: { turn: 0, card: 0 }, busy: false, inflight: [], sent: [], cancelled: [], send(req) { this.sent.push(req); Object.assign(req, { worker: this, sentAt: performance.now() }); return true; }, cancel(req) { this.cancelled.push(req); } };
}
