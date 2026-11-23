#!/usr/bin/env node
// Test double for `Earpiece --post-diar <audio>`:
// prints `spk` lines (src "post") and one `voice` per speaker, then `bye`.
//   fake-post.mjs [--post-diar] <audio> [--events file.jsonl] [--sleep ms] [--fail]
// Without --events it prints a default 2-speaker split of the first 40 s.
import fs from 'node:fs';

const argv = process.argv.slice(2);
const opt = (k) => { const i = argv.indexOf(k); return i >= 0 ? argv[i + 1] : null; };
const audio = argv.filter((a, i) => !a.startsWith('--') && !['--events', '--sleep'].includes(argv[i - 1]))[0];
if (!audio || !fs.existsSync(audio)) { process.stderr.write(`no audio: ${audio}\n`); process.exit(2); }
if (argv.includes('--fail')) { process.stderr.write('model missing (fake)\n'); process.exit(1); }
const sleep = Number(opt('--sleep') || process.env.FAKE_POST_SLEEP_MS || 0);
const events = opt('--events') || process.env.FAKE_POST_EVENTS;
const lines = events ? fs.readFileSync(events, 'utf8').split('\n').filter(Boolean) : [
  JSON.stringify({ type: 'spk', speaker: 'them', t0: 0, t1: 20, spk: 'P1', conf: 0.9, src: 'post' }),
  JSON.stringify({ type: 'spk', speaker: 'them', t0: 20, t1: 40, spk: 'P2', conf: 0.9, src: 'post' }),
];
setTimeout(() => {
  for (const l of lines) process.stdout.write(`${l}\n`);
  process.stdout.write(`${JSON.stringify({ type: 'bye' })}\n`);
  process.exit(0);
}, sleep);
