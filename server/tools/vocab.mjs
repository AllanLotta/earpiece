#!/usr/bin/env node
// Vocabulary tools. No server needed.
//   node server/tools/vocab.mjs list [--json]        active terms
//   node server/tools/vocab.mjs block [fast|gate]    the prompt block the AI gets
//   node server/tools/vocab.mjs recognizer           the recognizer list (vocab.txt) the app gets
//   node server/tools/vocab.mjs correct < in         text lines or capture JSONL -> corrected (adds "raw" and "fixes")
//   node server/tools/vocab.mjs fp <cases.json>      false-positive / positive set: {cases: [{text, expect?}]} -> swaps
//   node server/tools/vocab.mjs confusions           candidate mishearings to probe (camel case split, spelled acronyms)
//   node server/tools/vocab.mjs seed <heard.json>    add heard forms ({term: [heard, ...]}) to the source
// EARPIECE_VOCAB=<file> works on another source.
import fs from 'node:fs';
import { createInterface } from 'node:readline';
import { loadConfig } from '../lib/config.js';
import { Vocab, parseSource, serialize } from '../lib/vocab.js';

const cfg = loadConfig();
const v = new Vocab(cfg);
const [cmd, arg] = process.argv.slice(2);

if (cmd === 'list') {
  v.load();
  if (arg === '--json') console.log(JSON.stringify(v.active(), null, 1));
  else for (const t of v.active()) console.log(`${t.kind.padEnd(9)} ${t.rule.padEnd(7)} ${t.term}${t.spoken.length ? ` (${t.spoken.join(', ')})` : ''}${t.heard.length ? ` <- ${t.heard.join(', ')}` : ''}`);
} else if (cmd === 'block') {
  console.log(v.load().promptBlock(arg || 'fast'));
} else if (cmd === 'recognizer') {
  console.log(v.load().recognizerLines().join('\n'));
} else if (cmd === 'correct') {
  v.load();
  const prev = { me: '', them: '' };
  createInterface({ input: process.stdin }).on('line', (line) => {
    if (!line.trim()) return;
    let m = null; try { m = JSON.parse(line); } catch {}
    if (!m || typeof m !== 'object') { console.log(v.correct(line).text); return; }
    if ((m.type === 'final' || m.type === 'partial') && m.text) {
      const r = v.correct(m.text, { prev: prev[m.speaker] || '' });
      if (m.type === 'final') prev[m.speaker] = `${prev[m.speaker]} ${m.text}`.slice(-300);
      if (r.fixes.length) Object.assign(m, { raw: m.text, text: r.text, fixes: r.fixes });
    }
    console.log(JSON.stringify(m));
  });
} else if (cmd === 'fp') {
  v.load();
  const cases = JSON.parse(fs.readFileSync(arg, 'utf8')).cases;
  let wrong = 0; let right = 0; let missed = 0; let ms = 0;
  for (const c of cases) {
    const t0 = performance.now();
    const r = v.correct(c.text, { prev: c.prev || '' });
    ms += performance.now() - t0;
    const want = c.expect ?? c.text;
    // A wrong swap: any fix where none was expected, or a fix to a word the expected text lacks.
    const bad = r.fixes.filter((f) => want === c.text || !want.includes(f.to));
    if (bad.length) { wrong += bad.length; console.log(`WRONG   ${c.text}\n        got  ${r.text}\n        want ${want}`); continue; }
    if (r.text === want) { if (want !== c.text) right++; continue; }
    missed++; console.log(`MISSED  ${c.text}\n        got  ${r.text}\n        want ${want}`);
  }
  const pos = cases.filter((c) => c.expect && c.expect !== c.text).length;
  console.log(`\n${cases.length} cases: ${cases.length - pos} expect no swap, ${pos} expect a swap`);
  console.log(`wrong swaps: ${wrong} · right sentences: ${right}/${pos} · incomplete: ${missed} · ${(ms / cases.length * 1000).toFixed(0)} µs per sentence`);
  process.exitCode = wrong ? 1 : 0;
} else if (cmd === 'confusions') {
  // Generated candidates to test against the real recognizer; keep only those it really produces.
  v.load();
  const out = {};
  for (const t of v.active()) {
    const c = new Set();
    for (const f of [t.term, ...t.spoken]) {
      const split = f.replace(/([a-z])([A-Z])/g, '$1 $2');
      if (split !== f) c.add(split);
      if (/^[A-Z]{2,5}$/.test(f)) c.add(f.split('').join(' '));
      if (/^[A-Z][a-z]+[A-Z]{2,}$/.test(f)) c.add(f.replace(/([a-z])([A-Z])/, '$1 $2'));
    }
    if (c.size) out[t.term] = [...c];
  }
  console.log(JSON.stringify(out, null, 1));
} else if (cmd === 'seed') {
  const add = JSON.parse(fs.readFileSync(arg, 'utf8'));
  const { terms } = parseSource(fs.readFileSync(cfg.vocab.source, 'utf8'));
  let n = 0;
  for (const [term, heard] of Object.entries(add)) {
    if (term.startsWith('_')) continue;
    const t = terms.find((x) => x.term.toLowerCase() === term.toLowerCase());
    if (!t) { console.error(`no such term: ${term}`); continue; }
    for (const h of heard) if (!t.heard.some((o) => o.toLowerCase() === h.toLowerCase())) { t.heard.push(h); n++; }
  }
  fs.writeFileSync(cfg.vocab.source, serialize(terms, cfg.profile.name));
  console.log(`${n} heard forms added to ${cfg.vocab.source}`);
} else {
  console.log(fs.readFileSync(new URL(import.meta.url), 'utf8').split('\n').slice(1, 11).map((l) => l.replace(/^\/\/ ?/, '')).join('\n'));
}
