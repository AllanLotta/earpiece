#!/usr/bin/env node
// Builds capture fixtures (hello, partials, finals, speaker segments, levels,
// status, bye) from a short script of utterances, with realistic timing.
// Each line has an extra "at" (seconds since start) used by replay pacing;
// replay and fake-capture strip it before handling the message.
//   node server/tools/make-fixture.mjs   -> writes fixtures/demo.jsonl and fixtures/smoke.jsonl
//
// The demo (`earpiece demo`) is a fictional mobile team call: Maya (PM) and
// Diego (backend) ask Jordan, the user the replay plays, about a crash spike,
// a fix without a full release, and an estimate for offline mode.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'fixtures');

// [speaker, start second, text]. "them:S1" = another person on the system
// audio, with the speaker label the capture app's diarization would give.
const DEMO = [
  ['them:S1', 2.0, "Okay, looks like we're all here. Thanks for jumping on, this should be quick."],
  ['them:S1', 8.0, "Two things today. The crash spike from Tuesday's release, and whether offline mode can make the next one."],
  ['them:S2', 17.0, 'On the crash, crash-free sessions dropped from 99.6 to 97.8 percent on Android after 4.2 went out.'],
  ['them:S2', 26.5, 'Almost all of it is one stack trace in the image cache, on devices with low memory.'],
  ['them:S1', 34.5, 'Jordan, you looked at the cache code last sprint. What do you think is going on?'],
  ['me', 45.0, 'I think the new prefetch loads full size images. On low memory phones that can blow up fast.'],
  ['them:S1', 53.5, 'Got it. Jordan, can we ship a fix without a full app release, or does it need a new build?'],
  ['me', 64.0, "If it's in the JavaScript layer, we can push an over the air update today."],
  ['them:S2', 71.0, 'One thing to watch. The cache is a native module, so that part needs a new build.'],
  ['them:S1', 79.0, "Okay. Let's do the quick mitigation over the air and the real fix in 4.2.1."],
  ['them:S1', 86.5, 'Now, offline mode. Sales keeps asking for it, and field teams lose signal all the time.'],
  ['them:S2', 95.0, 'The sync API is ready on my side. It takes batched writes and returns conflicts per record.'],
  ['them:S1', 104.0, 'So Jordan, honest question. How long would offline mode take on the app side? A rough estimate is fine.'],
  ['me', 115.5, 'Um, let me think.'],
  ['me', 120.0, 'For reads, maybe two weeks. Writes with conflict handling are the hard part, so probably four to five weeks total.'],
  ['them:S2', 131.0, 'Jordan, how would you handle conflicts? Last write wins, or something smarter?'],
  ['me', 140.5, "I'd start with last write wins per field, and show a banner when we drop someone's change."],
  ['them:S1', 149.5, 'I like that. Would you be okay shipping read only offline first, behind a feature flag?'],
  ['me', 159.0, 'Yes, that works. Reads first, writes in the release after.'],
  ['them:S1', 165.0, 'Great. So Diego owns the image cache fix for 4.2.1, and Jordan sends the over the air mitigation today and writes up the offline plan by Friday.'],
  ['them:S2', 178.0, "Sounds good. Thanks, Maya. I'll share the crash dashboard in the channel."],
  ['them:S1', 185.5, 'Thanks, Diego. Thanks, Jordan. Talk tomorrow.'],
  ['me', 191.0, 'Thanks, bye.'],
];

const SMOKE = [
  ['them', 1.5, 'Hey Jordan, welcome back. Quick one before we start.'],
  ['me', 7.0, 'Hey, sure.'],
  ['them', 9.5, 'We ship most fixes as over the air updates. Have you used a staged rollout before?'],
  ['me', 19.0, 'Uh, let me think.'],
  ['them', 23.5, 'Okay cool, no rush.'],
];

let seed = 7;
const rnd = () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648);
const r2 = (x) => Math.round(x * 100) / 100;
const volatile = (words) => words.join(' ').toLowerCase().replace(/[.,?!]/g, '');

// hello: extra fields for the hello line (a replay may set title, user, participants).
function build(script, { locale = 'en-US', tail = 4, hello = {} } = {}) {
  const lines = [];
  const speaking = { me: [], them: [] };
  const seg = { me: 0, them: 0 };
  const hasSpk = script.some(([who]) => who.includes(':'));
  lines.push({ at: 0, type: 'hello', v: 2, mode: 'live', locale, streams: ['me', 'them'], ...(hasSpk ? { features: ['spk'] } : {}), ...hello });
  lines.push({ at: 0.2, type: 'status', level: 'info', code: 'ready', message: `speech recognizer ready (${locale})` });
  let end = 0; let prevWho = null;
  for (const [who, start0, text] of script) {
    const [sp, spk] = who.split(':');
    const rate = sp === 'me' ? 2.3 : 2.7; // words per second
    const sentences = text.split(/(?<=[.?!])\s+/);
    // Keep a real pause between utterances: 1.7 s when the same person keeps
    // talking, 0.7 s when someone else answers.
    const start = Math.max(start0, end + (who === prevWho ? 1.7 : 0.7));
    prevWho = who;
    let t = start;
    for (const s of sentences) {
      const words = s.split(/\s+/);
      const dur = words.length / rate;
      const t0 = t; const t1 = t + dur;
      const n = seg[sp]++;
      for (let k = 0.5; k < dur; k += 0.45 + rnd() * 0.15) {
        const upto = Math.max(1, Math.floor((k / dur) * words.length));
        lines.push({ at: r2(t0 + k + 0.15), type: 'partial', speaker: sp, seg: n, t0: r2(t0), t1: r2(t0 + k), text: volatile(words.slice(0, upto)) });
      }
      // The speaker segment closes just before the final arrives.
      if (spk) lines.push({ at: r2(t1 + 0.2), type: 'spk', speaker: 'them', t0: r2(t0 - 0.05), t1: r2(t1 + 0.1), spk, conf: 0.9, src: 'diar' });
      lines.push({ at: r2(t1 + 0.25 + rnd() * 0.15), type: 'final', speaker: sp, seg: n, t0: r2(t0), t1: r2(t1), text: s });
      speaking[sp].push([t0, t1]);
      t = t1 + 0.3;
    }
    end = Math.max(end, t);
  }
  const total = end + tail;
  for (let t = 0.5; t < total; t += 0.5) {
    for (const sp of ['me', 'them']) {
      const on = speaking[sp].some(([a, b]) => t >= a && t <= b + 0.1);
      const rms = on ? 0.03 + rnd() * 0.05 : 0.001 + rnd() * 0.003;
      lines.push({ at: r2(t + (sp === 'me' ? 0.01 : 0.02)), type: 'level', speaker: sp, rms: Math.round(rms * 10000) / 10000 });
    }
  }
  lines.push({ at: r2(total), type: 'bye' });
  lines.sort((a, b) => a.at - b.at);
  return lines.map((l) => {
    const { at, ...rest } = l;
    return JSON.stringify({ at, ...rest });
  }).join('\n') + '\n';
}

fs.mkdirSync(DIR, { recursive: true });
fs.writeFileSync(path.join(DIR, 'demo.jsonl'), build(DEMO, { hello: { title: 'Demo: crash spike and offline mode', user: 'Jordan Lee', participants: ['Maya', 'Diego'] } }));
fs.writeFileSync(path.join(DIR, 'smoke.jsonl'), build(SMOKE, { tail: 3, hello: { title: 'Smoke test', user: 'Jordan Lee' } }));
for (const f of ['demo.jsonl', 'smoke.jsonl']) {
  const ls = fs.readFileSync(path.join(DIR, f), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  console.log(`${f}: ${ls.length} lines, ${ls.at(-1).at} s, ${ls.filter((l) => l.type === 'final').length} finals`);
}
