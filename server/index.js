#!/usr/bin/env node
// Earpiece server: TCP ingest from the capture app on 4517, HTTP + SSE panel on 4518.
import fs from 'node:fs';
import { loadConfig, isAllowedHost, HOST } from './lib/config.js';
import { Copilot } from './lib/copilot.js';
import { createHttp } from './lib/http.js';
import { Meeting } from './lib/meeting.js';
import { ensureDir, log } from './lib/util.js';
import { writeVocab } from './lib/vocab.js';

let cfg;
try { cfg = loadConfig(); } catch (e) { console.error(`Earpiece config error: ${e.message}`); process.exit(2); }
if (!isAllowedHost(cfg.host)) {
  console.error(`Earpiece config error: host "${cfg.host}" is not allowed. The server only listens on ${HOST} (the capture port has no authentication); remove "host" from your config.`);
  process.exit(2);
}
// Private, as the CLI makes them: the state dir holds the voice bank, the
// profile and transcript snippets; run/ the prompts with the profile and notes.
ensureDir(cfg.stateDir, 0o700);
ensureDir(cfg.paths.run, 0o700);

// A meeting the previous server left open: continue it if the capture comes
// back soon (same file, same title); otherwise close it as it was.
const resumeWindowMs = (cfg.resumeWindowSec ?? 300) * 1000;
const pending = Meeting.pending(cfg.stateDir, resumeWindowMs);
let recovered = null;
if (!pending) {
  recovered = Meeting.recover(cfg.stateDir);
  if (recovered) log(`[start] the previous meeting was not closed: completed ${recovered}`);
}

const cp = new Copilot(cfg);
if (pending) cp.setRecoverable(pending, resumeWindowMs);

// Vocabulary: watch the source for edits (hot reload), and write the
// recognizer list now so the launcher can hand it to the app (--vocab);
// again at each meeting start.
const vr = cp.vocab.reload('start');
if (vr.error) log(`[start] ${vr.error}`);
cp.vocab.watch();
const recog = writeVocab(cfg, cp.vocab);
log(`[start] vocabulary: ${cp.vocab.active().length} terms from ${cfg.vocab.source}; recognizer list: ${recog.length} in ${cfg.vocab.file}`);
if (!cfg.profile.name) log('[start] profile.name is not set: the AI calls you "the user" (earpiece setup)');
if (!cfg.llm.claudeBin) log('[start] the claude CLI was not found: transcription works, answers do not (install Claude Code or set llm.claudeBin)');
let shuttingDown = false;

async function shutdown(why) {
  if (shuttingDown) {
    log('[exit] second signal: exiting now');
    hardExit(1);
    return;
  }
  shuttingDown = true;
  log(`[exit] shutting down (${why})`);
  const force = setTimeout(() => { log('[exit] took too long: forcing'); hardExit(1); }, cfg.llm.shutdownRecapTimeoutMs + 10000);
  cp.closeRecoverable('server shut down');
  try {
    if (cp.meeting) await cp.stopMeeting({ recap: true, timeoutMs: cfg.llm.shutdownRecapTimeoutMs, stopCapture: true, reason: `server: ${why}` });
  } catch (e) { log('[exit] error while closing the meeting:', e.message); }
  try { await cp.llm.stop(); } catch {}
  cp.vocab.unwatch();
  await cp.hub.close().catch(() => {});
  cp.bus.close();
  httpServer.close();
  clearTimeout(force);
  log('[exit] ok');
  process.exit(0);
}

// Last resort: close the files without a recap and kill every worker.
function hardExit(code) {
  try { if (cp.meeting && !cp.meeting.closed) cp.meeting.close(null, 'Final recap not generated: the server was force-stopped.'); } catch {}
  for (const w of [...cp.llm.workers(), ...(cp.llm.retiring || [])]) w.kill();
  process.exit(code);
}

const httpServer = createHttp(cp, cfg, { shutdown });

function listenOrDie(name, port, fn) {
  return fn().catch((e) => {
    if (e.code === 'EADDRINUSE') {
      console.error(`\nPort ${port} (${name}) is already in use.\nAnother earpiece running? See: earpiece status\nWho is using it: lsof -nP -iTCP:${port} -sTCP:LISTEN\n`);
      process.exit(3);
    }
    throw e;
  });
}

await listenOrDie('ingest TCP', cfg.ingestPort, () => cp.hub.listen());
await listenOrDie('HTTP', cfg.httpPort, () => new Promise((resolve, reject) => {
  httpServer.once('error', reject);
  httpServer.listen(cfg.httpPort, cfg.host, () => { httpServer.off('error', reject); resolve(); });
}));

fs.writeFileSync(`${cfg.stateDir}/server.pid`, String(process.pid));
log(`[start] earpiece ready: panel http://${cfg.host}:${cfg.httpPort} · capture tcp ${cfg.host}:${cfg.ingestPort}`);
log(`[start] calls go to ${cfg.outputDir} (replays to ${cfg.replayOutputDir}) · auto mode: ${cfg.auto.mode}`);

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGHUP', () => shutdown('SIGHUP'));
process.on('uncaughtException', (e) => { log('[error]', e.stack || e.message); });
process.on('unhandledRejection', (e) => { log('[error]', e?.stack || e); });
process.on('exit', () => {
  for (const w of [...cp.llm.workers(), ...(cp.llm.retiring || [])]) w.kill();
  try { const p = `${cfg.stateDir}/server.pid`; if (fs.readFileSync(p, 'utf8').trim() === String(process.pid)) fs.unlinkSync(p); } catch {}
});
