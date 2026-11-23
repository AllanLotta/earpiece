// Config loading, the user's profile in the prompts, the claude lookup and
// the worker environment. No LLM.
import { SERVER, FAKE_CLAUDE, USER, tmpDir } from './helpers.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { loadConfig, saveUserConfig, readUserConfig, findClaude, userConfigPath, isAllowedHost, deepMerge } from '../lib/config.js';
import { profileVars, profilePrompt, languageCode, languageName, notePrefix, writeSystemPrompts } from '../lib/prompts.js';
import { Vocab } from '../lib/vocab.js';
import { childEnv } from '../lib/worker.js';

const isolated = (extra = {}) => {
  const d = tmpDir('cfg');
  return { d, env: { HOME: os.homedir(), PATH: '', EARPIECE_CONFIG: path.join(d, 'config.json'), EARPIECE_STATE_DIR: path.join(d, 'state'), ...extra } };
};

test('defaults only in server/config.json: no personal values', () => {
  const raw = JSON.parse(fs.readFileSync(path.join(SERVER, 'config.json'), 'utf8'));
  assert.deepEqual(raw.profile, { name: '', about: '', assistLanguage: null, recapLanguage: 'English' });
  assert.equal(raw.notes.root, null); assert.equal(raw.llm.claudeBin, null); assert.equal(raw.llm.cwd, null); assert.equal(raw.timezone, null);
  assert.equal(raw.outputDir, '~/Documents/Earpiece');
  assert.equal(raw.vocab.source, '~/.earpiece/vocab.json');
  assert.equal(raw.voices.path, '~/.earpiece/voices.json');
  assert.equal(raw.host, '127.0.0.1');
  assert.equal(raw.record.enabled, false, 'no audio is recorded unless the user turns it on');
});

test('the user config deep-merges over the defaults; paths under ~/.earpiece follow the state dir', () => {
  const { d, env } = isolated({ EARPIECE_CLAUDE_BIN: FAKE_CLAUDE });
  fs.writeFileSync(env.EARPIECE_CONFIG, JSON.stringify({ profile: { name: '  Jordan   Lee ' }, auto: { minGapMs: 1234 }, notes: { root: '~/notes-x' } }));
  const cfg = loadConfig({ env });
  assert.equal(cfg.profile.name, 'Jordan Lee');
  assert.equal(cfg.profile.recapLanguage, 'English', 'a default kept');
  assert.equal(cfg.auto.minGapMs, 1234); assert.equal(cfg.auto.gate, true, 'siblings kept');
  assert.equal(cfg.notes.root, path.join(os.homedir(), 'notes-x'), '~ expanded');
  assert.equal(cfg.llm.cwd, cfg.notes.root, 'cwd = notes root');
  const st = path.join(d, 'state');
  for (const p of [cfg.vocab.source, cfg.vocab.file, cfg.voices.path, cfg.record.dir, cfg.replayOutputDir, cfg.paths.run]) assert.ok(p.startsWith(st), p);
  assert.equal(cfg.voices.path, path.join(st, 'voices.json'));
  assert.equal(cfg.timezone, Intl.DateTimeFormat().resolvedOptions().timeZone, 'null = system time zone');
  // Seeded from the example on first run, and only then.
  assert.equal(fs.readFileSync(cfg.vocab.source, 'utf8'), fs.readFileSync(path.join(SERVER, 'vocab.example.json'), 'utf8'));
  fs.writeFileSync(cfg.vocab.source, '{"terms":[]}');
  loadConfig({ env });
  assert.equal(fs.readFileSync(cfg.vocab.source, 'utf8'), '{"terms":[]}', 'an existing file is never replaced');
  // No notes: cwd is the state dir.
  fs.writeFileSync(env.EARPIECE_CONFIG, '{}');
  assert.equal(loadConfig({ env }).llm.cwd, st);
});

test('a broken or missing EARPIECE_CONFIG is a clear error; a missing default file is fine', () => {
  const { env } = isolated();
  assert.throws(() => loadConfig({ env }), /cannot read/);
  fs.writeFileSync(env.EARPIECE_CONFIG, '{ nope');
  assert.throws(() => loadConfig({ env }), /not valid JSON/);
  fs.writeFileSync(env.EARPIECE_CONFIG, '');
  assert.deepEqual(readUserConfig(env), {}, 'an empty file is an empty config');
});

test('saveUserConfig merges, removes null keys, and writes owner-only', () => {
  const { env } = isolated();
  let r = saveUserConfig({ profile: { name: 'Jordan Lee', about: 'Mobile engineer.' }, notes: { root: '~/n' } }, env);
  assert.equal(r.file, userConfigPath(env));
  r = saveUserConfig({ profile: { about: null, assistLanguage: 'Portuguese' } }, env);
  assert.deepEqual(r.config, { profile: { name: 'Jordan Lee', assistLanguage: 'Portuguese' }, notes: { root: '~/n' } });
  assert.deepEqual(JSON.parse(fs.readFileSync(r.file, 'utf8')), r.config);
  assert.equal((fs.statSync(r.file).mode & 0o777).toString(8), '600');
  assert.deepEqual(deepMerge({ a: { b: 1, c: [1] } }, { a: { c: [2] } }), { a: { b: 1, c: [2] } }, 'arrays replace');
});

test('claude lookup: PATH first, then the usual install places; none = null', () => {
  const d = tmpDir('bin');
  const bin = path.join(d, 'claude');
  fs.writeFileSync(bin, '#!/bin/sh\n'); fs.chmodSync(bin, 0o755);
  assert.equal(findClaude({ PATH: `/nonexistent:${d}` }), bin);
  const { env } = isolated({ PATH: d });
  fs.writeFileSync(env.EARPIECE_CONFIG, '{}');
  assert.equal(loadConfig({ env }).llm.claudeBin, bin);
  fs.writeFileSync(env.EARPIECE_CONFIG, JSON.stringify({ llm: { claudeBin: '~/x/claude' } }));
  assert.equal(loadConfig({ env }).llm.claudeBin, path.join(os.homedir(), 'x/claude'), 'an explicit path wins');
});

test('config locale: normalized ("pt-br" -> "pt-BR"); an invalid one is a config error', () => {
  const { env } = isolated();
  fs.writeFileSync(env.EARPIECE_CONFIG, JSON.stringify({ locale: 'pt-br' }));
  assert.equal(loadConfig({ env }).locale, 'pt-BR');
  fs.writeFileSync(env.EARPIECE_CONFIG, JSON.stringify({ locale: 'portuguese' }));
  assert.throws(() => loadConfig({ env }), /locale "portuguese" is not a language-region tag/);
});

test('host must be 127.0.0.1: the server refuses anything else (no auth on the ingest port)', () => {
  assert.ok(isAllowedHost('127.0.0.1'));
  for (const h of ['::1', 'localhost', '0.0.0.0', '192.168.1.5', ' 127.0.0.1', '', null]) assert.ok(!isAllowedHost(h), String(h));
  const { env } = isolated();
  fs.writeFileSync(env.EARPIECE_CONFIG, JSON.stringify({ host: '0.0.0.0' }));
  const r = spawnSync(process.execPath, [path.join(SERVER, 'index.js')], { env: { ...process.env, ...env, EARPIECE_HTTP_PORT: '4598', EARPIECE_INGEST_PORT: '4597' }, encoding: 'utf8', timeout: 10000 });
  assert.equal(r.status, 2);
  assert.match(r.stderr, /host "0.0.0.0" is not allowed/);
});

test('profile in the prompts: the user, the about text, the note line, the recap language', () => {
  const base = loadConfig();
  const cfg = { ...base, profile: { name: USER, about: 'Senior mobile engineer.', assistLanguage: null, recapLanguage: 'English' } };
  let v = profileVars(cfg);
  assert.match(v.about, /The user is Jordan Lee \("Me" in the transcript\)\./);
  assert.match(v.about, /Senior mobile engineer\./);
  assert.equal(v.note, 'Note:'); assert.equal(v.user_language, 'English'); assert.equal(v.recap_headings_note, '');
  const sys = profilePrompt(cfg, 'system.md');
  assert.ok(!/\{\{/.test(sys), 'every variable filled');
  assert.match(sys, /starts with `Note:`/);
  assert.match(sys, /Never invent experience/);
  cfg.profile = { name: '', about: '', assistLanguage: 'Portuguese', recapLanguage: 'Spanish' };
  v = profileVars(cfg);
  assert.match(v.about, /Nothing is known about the user/);
  assert.equal(v.note, 'PT:'); assert.equal(notePrefix(cfg), 'PT'); assert.equal(v.user_language, 'Portuguese');
  assert.match(profilePrompt(cfg, 'system.md'), /starts with `PT:` and is written in Portuguese/);
  const recap = profilePrompt(cfg, 'recap-final.md');
  assert.match(recap, /in\nSpanish|in Spanish/); assert.match(recap, /translate the headings into Spanish/);
  assert.match(recap, /\*\*My action items\*\*/);
  // A replay plays its own user.
  assert.match(profileVars(cfg, { user: 'Sam Okafor' }).about, /The user is Sam Okafor/);
  assert.equal(languageCode('Portuguese'), 'PT'); assert.equal(languageCode('Japanese'), 'JA'); assert.equal(languageCode('de-DE'), 'DE');
  assert.equal(languageName('pt-BR'), 'Portuguese'); assert.equal(languageName('en-US'), 'English');
});

test('system prompt files: notes digest, vocabulary, lanes; no notes folder means the no-tools deep lane', () => {
  const cfg = loadConfig();
  const v = new Vocab(cfg).load();
  const dir = tmpDir('run');
  const r = writeSystemPrompts(cfg, dir, v);
  const fast = fs.readFileSync(r.files.fast, 'utf8');
  assert.match(fast, /# The user's notes \(source of truth\)/);
  assert.match(fast, /<file path="about-me.md">/);
  assert.match(fast, /- Maya Chen \(says "Maya"\): product manager for the mobile app\. Heard as: Myah, Mire\./);
  assert.match(fs.readFileSync(r.files.deep, 'utf8'), /You can use Read, Grep and Glob on the user's notes\s+folder,/);
  const gate = fs.readFileSync(r.files.gate, 'utf8');
  assert.match(gate, /About the user: The user is Jordan Lee/);
  assert.ok(!/\{\{/.test(fast + gate), 'no unfilled variables');
  const none = { ...cfg, notes: { ...cfg.notes, root: null } };
  const r2 = writeSystemPrompts(none, tmpDir('run'), v);
  const deep2 = fs.readFileSync(r2.files.deep, 'utf8');
  assert.ok(!/notes \(source of truth\)/.test(deep2)); assert.match(deep2, /You have no tools/);
});

test('notes root with no files or dirs reads the whole folder', async () => {
  const { buildDigest } = await import('../lib/prompts.js');
  const cfg = loadConfig();
  const d = buildDigest({ ...cfg.notes, files: [], dirs: [] });
  assert.deepEqual(d.files, ['about-me.md', 'projects/atlas.md', 'projects/fieldbook.md']);
  assert.deepEqual(buildDigest({ ...cfg.notes, files: [], dirs: ['.'] }).files, d.files, 'dirs ["."] means the same');
});

test('worker env: no API key, and the CLI and Node folders come first on PATH (an npm-installed claude needs node)', () => {
  process.env.ANTHROPIC_API_KEY = 'sk-test-not-real';
  try {
    const env = childEnv('/opt/tools/bin/claude');
    assert.equal(env.ANTHROPIC_API_KEY, undefined);
    const dirs = env.PATH.split(':');
    assert.equal(dirs[0], '/opt/tools/bin');
    assert.equal(dirs[1], path.dirname(process.execPath));
    assert.ok(dirs.includes('/usr/bin'));
  } finally { delete process.env.ANTHROPIC_API_KEY; }
});

test('note line: one rule (server, panel, island): optional bullet, then "Note:" or the announced prefix, exactly', async () => {
  const { noteText } = await import('../lib/prompts.js');
  assert.equal(noteText('PT: a short hint', 'PT'), 'a short hint');
  assert.equal(noteText('- PT: x', 'PT'), 'x');
  assert.equal(noteText('• Note: (projects/atlas.md)', 'PT'), '(projects/atlas.md)');
  assert.equal(noteText('  * Note: y'), 'y');
  for (const spoken of ['QA: signed off on Friday.', 'PR: merged this morning.', 'ES: hola', 'pt: x', 'Notes: a', 'Q: is it done?']) {
    assert.equal(noteText(spoken, 'PT'), null, spoken);
  }
  // The panel carries a copy of the same function (it cannot import server modules).
  const panel = fs.readFileSync(path.join(SERVER, 'public', 'app.js'), 'utf8');
  const body = (src) => /function noteText\([^)]*\) \{\n([\s\S]*?)\n\s*\}\n/.exec(src)?.[1].replace(/\s+/g, ' ').replace("prefix || 'Note'", 'prefix');
  assert.ok(body(panel), 'the panel has noteText');
  assert.equal(body(panel), body(fs.readFileSync(path.join(SERVER, 'lib', 'prompts.js'), 'utf8')), 'panel and server rule match');
});
