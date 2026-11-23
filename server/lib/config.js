import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { expandHome, normalizeLocale } from './util.js';

export const SERVER_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const DEFAULT_STATE_DIR = '~/.earpiece';

// Where `claude` usually lives when it is not on the PATH of the process
// that started the server (a LaunchAgent, an app, a minimal shell).
export const CLAUDE_FALLBACKS = ['/opt/homebrew/bin/claude', '/usr/local/bin/claude', '~/.local/bin/claude', '~/.claude/local/claude'];

const isObj = (v) => !!v && typeof v === 'object' && !Array.isArray(v);

export function deepMerge(a, b) {
  for (const [k, v] of Object.entries(b || {})) {
    if (isObj(v) && isObj(a[k])) deepMerge(a[k], v);
    else a[k] = v;
  }
  return a;
}

// The user's config file: EARPIECE_CONFIG, else ~/.earpiece/config.json.
export function userConfigPath(env = process.env) {
  return path.resolve(expandHome(env.EARPIECE_CONFIG || path.join(DEFAULT_STATE_DIR, 'config.json')));
}

function readJson(file, { required = false } = {}) {
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch (e) {
    if (!required && e.code === 'ENOENT') return {};
    throw new Error(`cannot read ${file}: ${e.message}`);
  }
  if (!text.trim()) return {};
  try { return JSON.parse(text); } catch (e) { throw new Error(`${file} is not valid JSON: ${e.message}`); }
}

export function readUserConfig(env = process.env) {
  return readJson(userConfigPath(env), { required: !!env.EARPIECE_CONFIG });
}

// Deep-merges `patch` into the user's config file and writes it atomically.
// A null value removes the key (back to the default). Returns {file, config}.
export function saveUserConfig(patch, env = process.env) {
  const file = userConfigPath(env);
  const current = readJson(file);
  const merged = deepMerge(current, patch || {});
  const prune = (o) => { for (const [k, v] of Object.entries(o)) { if (v === null) delete o[k]; else if (isObj(v)) prune(v); } };
  prune(merged);
  // It may hold a name and notes about the user: owner-only, like the state dir.
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, `${JSON.stringify(merged, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(tmp, file);
  try { fs.chmodSync(file, 0o600); } catch {}
  return { file, config: merged };
}

function onPath(bin, env) {
  for (const dir of String(env.PATH || '').split(':').filter(Boolean)) {
    const p = path.join(dir, bin);
    try { fs.accessSync(p, fs.constants.X_OK); return p; } catch {}
  }
  return null;
}

// `claude` on PATH, then the usual install places. Null when none exists.
export function findClaude(env = process.env) {
  const hit = onPath('claude', env);
  if (hit) return hit;
  for (const f of CLAUDE_FALLBACKS) {
    const p = expandHome(f);
    try { fs.accessSync(p, fs.constants.X_OK); return p; } catch {}
  }
  return null;
}

// The ingest port has no authentication: the server only ever listens on
// 127.0.0.1, the address the CLI, the app and the panel's Host check use.
export const HOST = '127.0.0.1';
export const isAllowedHost = (h) => h === HOST;

export const systemTimezone = () => Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';

// server/config.json (defaults), deep-merged with the user's config file,
// then env vars (they exist so tests and the demo never touch real folders).
// Paths under ~/.earpiece follow the state dir when it moves
// (EARPIECE_STATE_DIR), unless their own env var says otherwise.
//   seedVocab: copy vocab.example.json to the vocabulary source on first run.
export function loadConfig({ seedVocab = true, env = process.env } = {}) {
  const cfg = JSON.parse(fs.readFileSync(path.join(SERVER_DIR, 'config.json'), 'utf8'));
  deepMerge(cfg, readUserConfig(env));
  const e = env;
  if (e.EARPIECE_OUTPUT_DIR) cfg.outputDir = e.EARPIECE_OUTPUT_DIR;
  if (e.EARPIECE_REPLAY_OUTPUT_DIR) cfg.replayOutputDir = e.EARPIECE_REPLAY_OUTPUT_DIR;
  if (e.EARPIECE_STATE_DIR) cfg.stateDir = e.EARPIECE_STATE_DIR;
  if (e.EARPIECE_HTTP_PORT) cfg.httpPort = Number(e.EARPIECE_HTTP_PORT);
  if (e.EARPIECE_INGEST_PORT) cfg.ingestPort = Number(e.EARPIECE_INGEST_PORT);
  if (e.EARPIECE_CLAUDE_BIN) cfg.llm.claudeBin = e.EARPIECE_CLAUDE_BIN;
  if (e.EARPIECE_AUTO) cfg.auto.mode = e.EARPIECE_AUTO;

  const defaultState = path.resolve(expandHome(DEFAULT_STATE_DIR));
  cfg.stateDir = path.resolve(expandHome(cfg.stateDir || DEFAULT_STATE_DIR));
  // "~/.earpiece/x" -> "<stateDir>/x" when the state dir moved.
  const statePath = (p, fallback) => {
    const abs = path.resolve(expandHome(p || fallback));
    const rel = path.relative(defaultState, abs);
    return cfg.stateDir !== defaultState && !rel.startsWith('..') && !path.isAbsolute(rel) ? path.join(cfg.stateDir, rel) : abs;
  };
  cfg.outputDir = statePath(cfg.outputDir, '~/Documents/Earpiece');
  cfg.replayOutputDir = statePath(cfg.replayOutputDir, path.join(DEFAULT_STATE_DIR, 'replays'));

  cfg.timezone = cfg.timezone || systemTimezone();
  const locale = normalizeLocale(cfg.locale || 'en-US');
  if (!locale) throw new Error(`locale "${cfg.locale}" is not a language-region tag (examples: en-US, pt-BR, es-MX)`);
  cfg.locale = locale;

  const P = cfg.profile || {};
  cfg.profile = {
    name: typeof P.name === 'string' ? P.name.replace(/\s+/g, ' ').trim() : '',
    about: typeof P.about === 'string' ? P.about.trim() : '',
    assistLanguage: typeof P.assistLanguage === 'string' && P.assistLanguage.trim() ? P.assistLanguage.trim() : null,
    recapLanguage: typeof P.recapLanguage === 'string' && P.recapLanguage.trim() ? P.recapLanguage.trim() : 'English',
  };

  const N = cfg.notes || {};
  const root = N.root ? path.resolve(expandHome(N.root)) : null;
  cfg.notes = { maxTokens: 40000, bytesPerToken: 2.15, ...N, root, files: Array.isArray(N.files) ? N.files : [], dirs: Array.isArray(N.dirs) ? N.dirs : [] };

  cfg.paths = {
    server: SERVER_DIR,
    prompts: path.join(SERVER_DIR, 'prompts'),
    buttons: path.join(SERVER_DIR, 'prompts', 'buttons'),
    public: path.join(SERVER_DIR, 'public'),
    fixtures: path.join(SERVER_DIR, 'fixtures'),
    run: path.join(cfg.stateDir, 'run'),
  };

  cfg.llm.claudeBin = cfg.llm.claudeBin ? path.resolve(expandHome(cfg.llm.claudeBin)) : findClaude(e);
  cfg.llm.cwd = cfg.llm.cwd ? path.resolve(expandHome(cfg.llm.cwd)) : (root || cfg.stateDir);

  // Vocabulary: one editable source, the base list shipped with the server,
  // the recognizer list the capture app reads, and the review file for
  // new-term candidates. EARPIECE_VOCAB keeps tests off the real source.
  const v = cfg.vocab || {};
  cfg.vocab = {
    minSim: 1, watchMs: 1000, ...v,
    source: e.EARPIECE_VOCAB ? path.resolve(expandHome(e.EARPIECE_VOCAB)) : statePath(v.source, path.join(DEFAULT_STATE_DIR, 'vocab.json')),
    base: path.resolve(SERVER_DIR, expandHome(v.base || 'vocab.base.txt')),
    file: statePath(v.file, path.join(DEFAULT_STATE_DIR, 'vocab.txt')),
    candidates: statePath(v.candidates, path.join(DEFAULT_STATE_DIR, 'vocab-candidates.md')),
  };
  if (seedVocab && !e.EARPIECE_VOCAB) seedVocabFile(cfg.vocab.source);

  // Voice bank (biometric data of other people: mode 600, never inside the
  // notes folder) and the call recording.
  cfg.voices = { path: path.join(DEFAULT_STATE_DIR, 'voices.json'), minSim: 0.5, minMargin: 0.1, minLearnSec: 3, learnInReplay: false, ...(cfg.voices || {}) };
  cfg.voices.path = e.EARPIECE_VOICES ? path.resolve(expandHome(e.EARPIECE_VOICES)) : statePath(cfg.voices.path);
  cfg.record = { enabled: false, dir: path.join(DEFAULT_STATE_DIR, 'audio'), ...(cfg.record || {}) };
  cfg.record.dir = e.EARPIECE_RECORD_DIR ? path.resolve(expandHome(e.EARPIECE_RECORD_DIR)) : statePath(cfg.record.dir);
  cfg.post = { enabled: true, cmd: null, timeoutMs: 120000, ...(cfg.post || {}) };
  if (e.EARPIECE_POST_CMD) cfg.post.cmd = JSON.parse(e.EARPIECE_POST_CMD);
  cfg.speakers = { relabelSec: 60, voteExpireSec: 90, ...(cfg.speakers || {}) };
  cfg.answerStyle = ['bullets', 'script', 'both'].includes(cfg.answerStyle) ? cfg.answerStyle : 'script';
  return cfg;
}

// First run: the vocabulary source starts as a copy of the example.
export function seedVocabFile(file) {
  if (fs.existsSync(file)) return false;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.copyFileSync(path.join(SERVER_DIR, 'vocab.example.json'), file, fs.constants.COPYFILE_EXCL);
    return true;
  } catch { return false; }
}
