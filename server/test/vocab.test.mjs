// The vocabulary: source file, correction rules, context, hot reload, the
// fix API, the meeting files. No LLM; everything in a temp dir.
import { FIXTURES, SERVER, sleep, tmpDir, readJsonl, testConfig } from './helpers.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { Vocab, parseSource, serialize, normalizeTerm, baseTerms } from '../lib/vocab.js';
import { Corrector, phoneticKey, keySimilarity, loadDict } from '../lib/correct.js';
import { Llm } from '../lib/llm.js';
import { Copilot } from '../lib/copilot.js';
import { createHttp } from '../lib/http.js';

const NO_DICT = !loadDict().ok && 'no system dictionary (/usr/share/dict)';

// A config whose vocabulary source is a fresh copy of the test vocabulary.
async function tmpCfg() {
  const cfg = await testConfig();
  const d = tmpDir('vocab');
  const source = path.join(d, 'vocab.json');
  fs.copyFileSync(path.join(FIXTURES, 'vocab.json'), source);
  Object.assign(cfg, { outputDir: d, stateDir: d, replayOutputDir: d });
  cfg.vocab = { ...cfg.vocab, source, file: path.join(d, 'vocab.txt'), candidates: path.join(d, 'cand.md'), watchMs: 50 };
  return { cfg, d, source };
}
const T = (o) => normalizeTerm({ rule: 'context', spoken: [], heard: [], ...o });

test('source file: English keys, round trip one term per line, the user first, warnings for bad items', () => {
  const text = fs.readFileSync(path.join(FIXTURES, 'vocab.json'), 'utf8');
  const { terms } = parseSource(text);
  assert.ok(terms.length >= 10);
  const out = serialize(terms, 'Maya Chen');
  assert.match(out, /^\{\n {2}"_readme": \[/);
  const lines = out.split('\n').filter((l) => l.trim().startsWith('{"term"'));
  assert.equal(lines.length, terms.length);
  assert.match(lines[0], /^\s*\{"term":"Maya Chen","kind":"person"/, 'the user first');
  const byTerm = (a) => [...a].sort((x, y) => x.term.localeCompare(y.term));
  assert.deepEqual(byTerm(parseSource(out).terms), byTerm(terms));
  const r = parseSource(JSON.stringify({ terms: [{ term: 'A' }, { kind: 'person' }, { term: 'a' }] }));
  assert.equal(r.terms.length, 1); assert.equal(r.warnings.length, 2);
  assert.throws(() => parseSource('{"items": []}'), /missing the "terms" list/);
  assert.equal(normalizeTerm({ term: 'X', kind: 'nope', rule: 'nope' }).kind, 'technical');
});

test('the shipped example parses: generic terms, inactive example people', () => {
  const { terms } = parseSource(fs.readFileSync(path.join(SERVER, 'vocab.example.json'), 'utf8'));
  const people = terms.filter((t) => t.kind === 'person');
  assert.ok(people.length >= 3 && people.every((t) => t.active === false), 'example people never act on a real call');
  assert.ok(terms.some((t) => t.term === 'GraphQL' && t.rule === 'always'));
  assert.ok(baseTerms(path.join(SERVER, 'vocab.base.txt')).some((t) => t.term === 'Kubernetes'));
});

test('base list: added to the live vocabulary, never written to the source', async () => {
  const { cfg, source } = await tmpCfg();
  const before = fs.readFileSync(source, 'utf8');
  const v = new Vocab(cfg).load();
  assert.ok(v.find('Terraform'), 'a base term is known');
  assert.ok(v.find('Kubernetes').near, 'the source wins over the base list');
  assert.equal(fs.readFileSync(source, 'utf8'), before);
  fs.rmSync(source);
  const empty = new Vocab(cfg).load();
  assert.ok(empty.find('Terraform') && !empty.find('Maya Chen'), 'no file: base list only');
});

test('a broken file is never overwritten; the previous vocabulary stays', async () => {
  const { cfg, source } = await tmpCfg();
  const v = new Vocab(cfg).load();
  const n = v.active().length;
  fs.writeFileSync(source, '{ "terms": [ broken');
  const r = v.reload('test');
  assert.equal(r.status, 422);
  assert.equal(fs.readFileSync(source, 'utf8'), '{ "terms": [ broken', 'kept as the user left it');
  assert.equal(v.active().length, n, 'previous vocabulary still in use');
  assert.equal(v.fix({ heard: 'Myah', term: 'Maya' }).status, 422, 'no fix on a broken file');
});

test('names for detection: the user (with heard forms) and everyone else', async () => {
  const { cfg } = await tmpCfg();
  const v = new Vocab(cfg).load();
  const n = v.names();
  assert.deepEqual(n.me, ['jordan', 'jordon', 'jordyn', 'gordon']);
  for (const x of ['maya', 'diego', 'priya', 'sam', 'anneliese', 'ingrid']) assert.ok(n.others.includes(x), x);
  assert.ok(!n.others.includes('jordan'));
  assert.deepEqual(v.names('Taylor Swift').me, ['taylor'], 'a user not in the vocabulary: the first name');
  assert.deepEqual(v.names('').me, [], 'no user name: none');
});

test('phonetic key: misheard names land on the same key', () => {
  assert.equal(phoneticKey('Jordan'), phoneticKey('Jordon'));
  assert.equal(phoneticKey('Anneliese'), phoneticKey('Annalise'));
  assert.equal(phoneticKey('Ingrid'), phoneticKey('Ingred'));
  assert.equal(phoneticKey('Diego'), phoneticKey('Deago'));
  assert.ok(keySimilarity(phoneticKey('Tobias'), phoneticKey('Tobyas')) >= 0.75);
  assert.ok(keySimilarity(phoneticKey('Diego'), phoneticKey('Augusto')) === 0);
});

test('correction: rules, evidence, boundaries', { skip: NO_DICT }, () => {
  const c = new Corrector([
    T({ term: 'Jordan Lee', kind: 'person', spoken: ['Jordan'], heard: ['Jordon', 'Gordon'] }),
    T({ term: 'GraphQL', heard: ['graph QL'], rule: 'always' }),
    T({ term: 'Kubernetes', kind: 'technical', spoken: ['kube'], heard: ['cube'], near: ['cluster', 'pods'], avoid: ['rubik'] }),
    T({ term: 'TestFlight', heard: ['test flight'], rule: 'always', near: ['build', 'ios'] }),
    T({ term: 'Centauri', heard: ['century'], rule: 'always' }),
    T({ term: 'Anneliese Park', kind: 'person', spoken: ['Anneliese'] }),
  ]);
  const fx = (s) => c.correct(s).text;
  assert.equal(fx('The API exposes graph QL.'), 'The API exposes GraphQL.', 'always + not a common word: no evidence needed');
  assert.equal(fx('Our first test flight was fun.'), 'Our first test flight was fun.', 'common words need evidence even under always');
  assert.equal(fx('Ship the build to test flight.'), 'Ship the build to TestFlight.', "common words: the term's own neighbors");
  assert.equal(fx('Did century catch the crash in the build?'), 'Did century catch the crash in the build?', 'common word, no near list: never swapped');
  assert.equal(fx('Is the cube cluster healthy?'), 'Is the kube cluster healthy?', 'closest spoken form (kube)');
  assert.equal(fx('Is the cube cluster healthy? My rubik record is better.'), 'Is the cube cluster healthy? My rubik record is better.', 'avoid wins');
  assert.equal(fx('After the release I bought a cube.'), 'After the release I bought a cube.', 'own neighbors only');
  assert.equal(fx('Jordon, what would you use?'), 'Jordan, what would you use?', 'vocative');
  assert.equal(fx('Push it tonight, Jordon.'), 'Push it tonight, Jordan.', 'vocative at the end');
  assert.equal(fx("This is Jordon's first standup."), "This is Jordan's first standup.", 'possessive + work word');
  assert.equal(fx('We watched Jordon last night.'), 'We watched Jordon last night.', 'no evidence');
  assert.equal(fx('Gordon Ramsay would love this app.'), 'Gordon Ramsay would love this app.', 'another surname follows');
  assert.equal(fx('graph, QL'), 'graph, QL', 'no punctuation inside a phrase');
  assert.equal(fx('Hey Jordon, can you check the build?'), 'Hey Jordan, can you check the build?');
  assert.equal(fx('Annalise, can you share the design link?'), 'Anneliese, can you share the design link?', 'phonetic: unknown capitalized word, same key, vocative');
  assert.equal(fx('I met Annalise at the beach.'), 'I met Annalise at the beach.', 'phonetic needs evidence');
  const r = c.correct('Jordon, the graph QL schema?');
  assert.deepEqual(r.fixes.map((f) => [f.from, f.to, f.term, f.via]), [['Jordon', 'Jordan', 'Jordan Lee', 'heard'], ['graph QL', 'GraphQL', 'GraphQL', 'heard']]);
});

test('without a dictionary the corrector degrades to "evidence always", never throws', () => {
  const c = new Corrector([T({ term: 'GraphQL', heard: ['graph QL'], rule: 'always' }), T({ term: 'Jordan Lee', kind: 'person', spoken: ['Jordan'], heard: ['Jordon'] })], { dict: { ok: false, lower: new Set(), proper: new Set() } });
  assert.equal(c.correct('The API exposes graph QL.').text, 'The API exposes graph QL.', 'no dictionary: a non-person swap needs its own neighbors');
  assert.equal(c.correct('Jordon, what would you use?').text, 'Jordan, what would you use?', 'a vocative is still evidence');
  assert.equal(c.correct('I met Jordon at the beach.').text, 'I met Jordon at the beach.');
});

test('false-positive set: zero wrong swaps; positives fixed; under 1 ms per sentence', { skip: NO_DICT }, async () => {
  const { cfg } = await tmpCfg();
  const v = new Vocab(cfg).load();
  const { cases } = JSON.parse(fs.readFileSync(path.join(FIXTURES, 'vocab-fp.json'), 'utf8'));
  const wrong = []; let right = 0; let pos = 0;
  const t0 = performance.now();
  for (const k of cases) {
    const r = v.correct(k.text);
    const want = k.expect ?? k.text;
    if (want !== k.text) { pos++; if (r.text === want) right++; }
    for (const f of r.fixes) if (want === k.text || !want.includes(f.to)) wrong.push(`${k.text} -> ${r.text}`);
  }
  const per = (performance.now() - t0) / cases.length;
  assert.deepEqual(wrong, [], 'wrong swaps');
  assert.ok(pos >= 10 && right / pos >= 0.9, `positives fixed: ${right}/${pos}`);
  assert.ok(per < 1, `${per.toFixed(3)} ms per sentence`);
});

test('hot reload: an edit to the file changes the corrector and reaches running workers as a delta', { skip: NO_DICT }, async () => {
  const { cfg, source } = await tmpCfg();
  const v = new Vocab(cfg).load().watch();
  try {
    assert.equal(v.correct('Ask Zorblat about it, the API is fine.').text, 'Ask Zorblat about it, the API is fine.');
    const llm = new Llm(cfg, { emit() {} }, v);
    const w = { role: 'fast', vocabSeen: new Map(v.promptLines('fast')), vocabVersion: null };
    const g = { role: 'gate', vocabSeen: new Map(v.promptLines('gate')), vocabVersion: null };
    assert.equal(llm.vocabDelta(w), '', 'nothing new');
    const before = v.version;
    const j = JSON.parse(fs.readFileSync(source, 'utf8'));
    j.terms.push({ term: 'Zorbex', kind: 'technical', rule: 'always', spoken: [], heard: ['Zorblat'], context: 'test tool' });
    fs.writeFileSync(source, JSON.stringify(j));
    for (let i = 0; i < 60 && v.version === before; i++) await sleep(50);
    assert.ok(v.version > before, 'reloaded from disk');
    assert.equal(v.correct('Ask Zorblat about it, the API is fine.').text, 'Ask Zorbex about it, the API is fine.');
    const d = llm.vocabDelta(w);
    assert.match(d, /Vocabulary update/);
    assert.match(d, /Zorbex \[technical\]: test tool\. Heard as: Zorblat\./);
    assert.equal(d.trim().split('\n').length, 2, 'only the changed line');
    assert.equal(llm.vocabDelta(w), '', 'sent once');
    assert.equal(llm.vocabDelta(g), '', 'the gate lists people only');
  } finally { v.unwatch(); }
});

test('API: fix adds a heard form (or a new term) and applies at once; bad input refused', async () => {
  const { cfg, source } = await tmpCfg();
  const cp = new Copilot(cfg);
  assert.equal(cp.vocab.correct('Ask Pree about the roadmap.').text, 'Ask Pree about the roadmap.');
  let r = cp.vocabFix({ heard: 'Pree', term: 'Priya' });
  assert.equal(r.ok, true); assert.equal(r.term, 'Priya Nair');
  assert.equal(cp.vocab.correct('Ask Pree about the roadmap.').text, 'Ask Priya about the roadmap.');
  assert.ok(JSON.parse(fs.readFileSync(source, 'utf8')).terms.find((t) => t.term === 'Priya Nair').heard.includes('Pree'), 'saved to the source');
  r = cp.vocabFix({ heard: 'Field Kit', term: 'FieldKit Pro' });
  assert.equal(r.created, true);
  assert.equal(cp.vocabFix({ heard: 'Pree', term: 'Priya' }).already, true);
  assert.equal(cp.vocabFix({ heard: 'Maya', term: 'Jordan' }).status, 409, 'a real name is not a mishearing');
  assert.equal(cp.vocabFix({ heard: 'Terraform', term: 'Kubernetes' }).status, 409, 'nor a base term');
  assert.equal(cp.vocabFix({ heard: '', term: 'x' }).status, 400);
  assert.equal(cp.vocabFix({ heard: 'a b c d e f', term: 'x' }).status, 400);
  assert.equal(cp.vocabFix({ heard: 'x'.repeat(61), term: 'x' }).status, 400);
  // A base term fixed from the panel moves into the source, with its spelling.
  r = cp.vocabFix({ heard: 'terror form', term: 'terraform' });
  assert.equal(r.term, 'Terraform'); assert.equal(r.created, true);
  cp.vocabFix({ heard: 'Ingred', term: 'Ingrid' });
  assert.ok(cp.names.others.includes('ingrid'), 'names follow the reload');

  // HTTP: JSON only, same origin only
  const port = 40000 + Math.floor(Math.random() * 9000);
  cfg.httpPort = port;
  const srv = createHttp(cp, cfg).listen(port, '127.0.0.1');
  await new Promise((res) => srv.once('listening', res));
  const req = (p, body, headers = {}) => new Promise((resolve) => {
    const data = body == null ? null : JSON.stringify(body);
    const q = http.request({ host: '127.0.0.1', port, path: p, method: data ? 'POST' : 'GET', headers: { 'Content-Type': 'application/json', ...headers } }, (res) => { let b = ''; res.on('data', (c) => { b += c; }); res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(b || '{}') })); });
    if (data) q.write(data); q.end();
  });
  try {
    assert.equal((await req('/api/vocab')).body.file, source);
    assert.equal((await req('/api/vocab/fix', { heard: 'Deeyago', term: 'Diego' })).status, 200);
    assert.equal((await req('/api/vocab/fix', { heard: 'Evil', term: 'Jordan' }, { Origin: 'https://evil.example' })).status, 403);
    assert.equal((await req('/api/vocab/fix', { heard: 'Evil', term: 'Jordan' }, { 'Content-Type': 'text/plain' })).status, 415);
    assert.equal((await req('/api/vocab/fix', { heard: 'Evil', term: 'Jordan' }, { Host: 'evil.example:80' })).status, 403);
    assert.equal((await req('/api/vocab/reload', {})).body.ok, true);
    assert.equal((await req('/../config.json')).status, 404, 'no files outside public/');
    assert.ok(!fs.readFileSync(source, 'utf8').includes('Evil'));
  } finally { srv.close(); }
});

test('meeting: the .md and the AI get the fixed text, the .jsonl keeps raw; candidates for review', { skip: NO_DICT }, async () => {
  const { cfg, d } = await tmpCfg();
  const cp = new Copilot(cfg);
  cp.llm.start = () => {}; cp.llm.stop = async () => {}; cp.llm.notice = () => {};
  cp.startMeeting({ title: 'Vocab test' });
  const s = { source: 'tcp', alive: true, speed: 1, originPerf: performance.now(), send: () => {} };
  cp.hub.session = s;
  cp.onMessage({ type: 'hello', v: 1, mode: 'file', locale: 'en-US', streams: ['them'] }, s);
  cp.onMessage({ type: 'final', speaker: 'them', seg: 1, t0: 1, t1: 3, text: 'Myah, what would you use for state management?' }, s);
  cp.onMessage({ type: 'final', speaker: 'them', seg: 2, t0: 6, t1: 8, text: 'The Quorvo team ships Quorvo builds on Mondays, and the Quorvo preview has a QXR flag. QXR is new.' }, s);
  cp.turns.flushAll('test');
  assert.equal(cp.meeting.turns[0].text, 'Maya, what would you use for state management?');
  const stats = cp.vocabAtStop(cp.meeting);
  assert.equal(stats.fixes, 1);
  assert.ok(stats.avgMs < 1, `avg ${stats.avgMs} ms`);
  assert.ok(stats.candidates >= 2, 'Quorvo and QXR');
  const cand = fs.readFileSync(cfg.vocab.candidates, 'utf8');
  assert.match(cand, /\*\*Quorvo\*\*/); assert.match(cand, /\*\*QXR\*\*/); assert.match(cand, /# New-term candidates/);
  const m = cp.meeting; m.close(null, 'test');
  const md = fs.readFileSync(m.mdPath, 'utf8');
  assert.match(md, /Them:\*\* Maya, what would you use/);
  const fin = readJsonl(m.jsonlPath).filter((l) => l.type === 'final');
  assert.equal(fin[0].raw, 'Myah, what would you use for state management?');
  assert.equal(fin[0].text, 'Maya, what would you use for state management?');
  assert.deepEqual(fin[0].fixes.map((f) => f.to), ['Maya']);
  assert.equal(fin[1].raw, undefined, 'unchanged finals carry no raw');
  assert.ok(fs.readdirSync(d).length > 0);
});
