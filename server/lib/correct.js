import fs from 'node:fs';

// Post-recognition correction. Deterministic and conservative:
// whole words only, no AI. Two ways a word gets fixed:
//   1. "heard": a known mishearing of a vocabulary term ("Myah" -> Maya,
//      "graph QL" -> GraphQL), matched as a whole phrase.
//   2. "phonetic": an unknown capitalized word, absent from the system
//      dictionary, that sounds like a person's name (phonetic key below).
// A swap needs evidence unless the term's rule is "always" AND the heard
// form is not a common English word. A common word ("cruise", "test
// flight") is never swapped without evidence, whatever the rule says.

// ---------- dictionary (macOS /usr/share/dict) ----------

let DICT = null;
// lower: words written in lowercase (common words); proper: capitalized
// entries + propernames (real names). macOS ships web2 + propernames; many
// Linux systems have /usr/share/dict/words. EARPIECE_DICT (paths joined by
// ":") overrides the list. No file at all: ok=false, and then every heard
// form counts as common (it needs evidence to be swapped) and the phonetic
// match is off.
const DICT_FILES = ['/usr/share/dict/web2', '/usr/share/dict/propernames'];
const DICT_FALLBACK = ['/usr/share/dict/words'];
export function loadDict(files) {
  if (!files) {
    const env = process.env.EARPIECE_DICT;
    files = env != null ? env.split(':').filter(Boolean) : DICT_FILES.some((f) => fs.existsSync(f)) ? DICT_FILES : DICT_FALLBACK;
  }
  if (DICT) return DICT;
  const lower = new Set(); const proper = new Set();
  let ok = false;
  for (const f of files) {
    let text = '';
    try { text = fs.readFileSync(f, 'utf8'); ok = true; } catch { continue; }
    for (const w of text.split('\n')) {
      if (!w) continue;
      if (w[0] === w[0].toLowerCase()) lower.add(w); else proper.add(w.toLowerCase());
    }
  }
  DICT = { ok, lower, proper };
  return DICT;
}

// "builders" -> builder, "routed" -> route, "updates" -> update
function stems(w) {
  const out = [w];
  if (w.endsWith('ies')) out.push(`${w.slice(0, -3)}y`);
  for (const suf of ['s', 'es', 'ed', 'd', 'ing', 'er', 'ers', 'ly']) if (w.length > suf.length + 2 && w.endsWith(suf)) out.push(w.slice(0, -suf.length));
  return out;
}

export function isCommon(word, dict = loadDict()) {
  const w = String(word).toLowerCase().replace(/['’]/g, '');
  if (!dict.ok) return true;
  return stems(w).some((s) => dict.lower.has(s));
}

// In the dictionary at all (common word or a known first name).
function isKnown(word, dict) {
  const w = String(word).toLowerCase();
  return stems(w).some((s) => dict.lower.has(s) || dict.proper.has(s));
}

// ---------- phonetic key (simplified Metaphone) ----------

const VOW = new Set(['a', 'e', 'i', 'o', 'u']);
const FRONT = new Set(['e', 'i', 'y']);

export function phoneticKey(word) {
  let w = String(word).toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^a-z]/g, '');
  if (!w) return '';
  w = w.replace(/^(kn|gn|pn|wr|ps)/, (m) => m[1]).replace(/^x/, 's').replace(/^wh/, 'w');
  let out = '';
  for (let i = 0; i < w.length; i++) {
    const c = w[i]; const n = w[i + 1] || ''; const p = w[i - 1] || '';
    if (c === p && c !== 'c') continue;
    let k = '';
    switch (c) {
      case 'a': case 'e': case 'i': case 'o': case 'u': k = i === 0 ? 'A' : ''; break;
      case 'b': k = p === 'm' && i === w.length - 1 ? '' : 'B'; break;
      case 'c':
        if (n === 'h') { k = 'X'; i++; } else if (n === 'k') { k = 'K'; i++; } else if (FRONT.has(n)) k = 'S'; else k = 'K';
        break;
      case 'd': k = n === 'g' && FRONT.has(w[i + 2] || '') ? 'J' : 'T'; break;
      case 'g':
        if (n === 'h' && !VOW.has(w[i + 2] || '')) { k = ''; i++; } else if (FRONT.has(n)) k = 'J'; else k = 'K';
        break;
      case 'h': k = VOW.has(n) && !VOW.has(p) ? 'H' : ''; break;
      case 'p': if (n === 'h') { k = 'F'; i++; } else k = 'P'; break;
      case 'q': k = 'K'; break;
      case 's':
        if (n === 'h') { k = 'X'; i++; } else if (n === 'i' && (w[i + 2] === 'o' || w[i + 2] === 'a')) k = 'X'; else k = 'S';
        break;
      case 't':
        if (n === 'h') { k = '0'; i++; } else if (n === 'i' && (w[i + 2] === 'o' || w[i + 2] === 'a')) k = 'X'; else if (n === 'c' && w[i + 2] === 'h') k = ''; else k = 'T';
        break;
      case 'v': k = 'F'; break;
      case 'w': case 'y': k = VOW.has(n) ? c.toUpperCase() : ''; break;
      case 'x': k = 'KS'; break;
      case 'z': k = 'S'; break;
      default: k = c.toUpperCase();
    }
    if (k && !out.endsWith(k)) out += k;
  }
  return out;
}

function lev(a, b) {
  const m = a.length; const n = b.length;
  if (!m || !n) return m || n;
  let prev = Array.from({ length: n + 1 }, (_, j) => j);
  for (let i = 1; i <= m; i++) {
    const cur = [i];
    for (let j = 1; j <= n; j++) cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    prev = cur;
  }
  return prev[n];
}

// 1 = same key. Keys must start alike.
export function keySimilarity(a, b) {
  if (!a || !b || a[0] !== b[0]) return 0;
  return 1 - lev(a, b) / Math.max(a.length, b.length);
}

// ---------- context words ----------

// Work talk: a swap of a common word, or of a name outside a vocative, needs
// one of these (or a vocabulary term) near it.
const WORK = new Set(`app apps build builds release releases ship shipped shipping deploy deployed update updates updated upgrade
sprint sprints ticket tickets pr prs merge merged branch repo code bug bugs crash crashes fix fixed feature features flag
roadmap dashboard data metrics api apis backend frontend endpoint endpoints mobile ios android web screen screens design designs
mockup ux ui test tests testing qa staging production prod store stores standup planning meeting estimate estimates deadline
team product pm engineer engineering customer customers user users account accounts partner partners pricing price quote
rating ratings review reviews upload uploads signup onboarding notification notifications push sdk library component components
state hook hooks query queries server schema typescript javascript react native channel thread spec docs codebase ota cluster
database migration latency outage incident offline sync cache queue`.split(/\s+/));

// A name in a "person slot": the word before or after says a person is meant.
const PERSON_PREV = new Set(['ask', 'asked', 'tell', 'told', 'ping', 'pinged', 'cc', 'with', 'to', 'for', 'from', 'and', 'or', 'by', 'thanks', 'thank', 'hey', 'hi', 'hello', 'welcome', 'meet', 'pair', 'paired', 'loop', 'tag', 'via', 'per']);
const PERSON_NEXT = new Set(['will', 'would', 'can', 'could', 'should', 'might', 'must', 'has', 'had', 'have', 'is', 'was', 'are', 'said', 'says', 'mentioned', 'wants', 'wanted', 'needs', 'needed', 'asked', 'asks', 'owns', 'owned', 'knows', 'thinks', 'did', 'does', 'built', 'shipped', 'put', 'moved', 'sent', 'shared', 'made', 'wrote', 'joined', 'joins', 'and', 'from', 'suggested', 'approved', 'reviewed', 'took', 'takes', 'gave', 'agreed', 'left', 'leads', 'runs', 'handles', 'owns']);
// A sentence that addresses someone: "Myah, what would you use...?"
const ADDRESS = /\?|\b(you|your|you're|you've|you'd|you'll|please|thanks|thank|can|could|would|will|let's|let us)\b/i;
const GREET = new Set(['hey', 'hi', 'hello', 'thanks', 'thank', 'welcome', 'morning', 'ok', 'okay']);

// ---------- tokens ----------

const WORD = /[\p{L}\p{N}]+(?:['’][\p{L}]+)*/gu;

function tokenize(text) {
  const toks = [];
  for (const m of text.matchAll(WORD)) {
    const raw = m[0]; const ap = raw.search(/['’]/);
    toks.push({ s: m.index, e: m.index + raw.length, raw, norm: raw.toLowerCase().replace(/['’]/g, ''), core: (ap > 0 ? raw.slice(0, ap) : raw).toLowerCase(), suf: ap > 0 ? raw.slice(ap) : '' });
  }
  for (let i = 0; i < toks.length; i++) {
    const before = text.slice(i ? toks[i - 1].e : 0, toks[i].s);
    toks[i].sentStart = i === 0 ? !/\S/.test(before.replace(/^["'“(\s]+/, '')) || /[.?!]/.test(before) : /[.?!]/.test(before);
    toks[i].gapBefore = before; // text between the previous token and this one
  }
  return toks;
}

const upperFirst = (s) => s.charAt(0).toUpperCase() + s.slice(1);
const isCap = (s) => /^\p{Lu}/u.test(s);

// ---------- corrector ----------

// terms: [{term, kind, rule, spoken[], heard[], near?, avoid?}] (active only).
export class Corrector {
  constructor(terms, { dict = loadDict(), minSim = 1 } = {}) {
    this.dict = dict;
    this.minSim = minSim;
    this.byFirst = new Map(); // first token of a heard form -> [{toks, term, form, common}]
    this.domain = new Set(WORK);
    this.persons = []; // phonetic targets: {term, form, key}
    this.known = new Set(); // every token of every term form: never "unknown"
    for (const t of terms) {
      const forms = [t.term, ...(t.spoken || [])];
      for (const f of forms) {
        for (const tok of tokenize(f)) {
          this.known.add(tok.norm);
          if (t.kind === 'person' || !isCommon(tok.norm, dict)) this.domain.add(tok.norm);
        }
      }
      if (t.rule === 'never') continue;
      for (const heard of t.heard || []) {
        const toks = tokenize(heard);
        if (!toks.length) continue;
        const entry = { toks: toks.map((x) => x.norm), term: t, form: closestForm(heard, forms), common: toks.every((x) => isCommon(x.norm, dict)) };
        const k = entry.toks[0];
        if (!this.byFirst.has(k)) this.byFirst.set(k, []);
        this.byFirst.get(k).push(entry);
      }
      if (t.kind === 'person') {
        for (const f of forms) {
          const ft = tokenize(f);
          if (ft.length !== 1) continue;
          const key = phoneticKey(f);
          if (key.length >= 3) this.persons.push({ term: t, form: f, key });
        }
      }
    }
    for (const list of this.byFirst.values()) list.sort((a, b) => b.toks.length - a.toks.length);
  }

  // Returns {text, fixes: [{from, to, term, via}]}. prev: earlier text of the
  // same turn (context only, never changed).
  correct(text, { prev = '' } = {}) {
    const src = String(text || '');
    if (!src) return { text: src, fixes: [] };
    const toks = tokenize(src);
    const ctx = tokenize(String(prev || '')).slice(-12).map((x) => x.norm);
    const edits = [];
    for (let i = 0; i < toks.length; i++) {
      const hit = this.matchHeard(src, toks, i) || this.matchPhonetic(toks, i);
      if (!hit) continue;
      const { j, term, form, via, needEvidence } = hit;
      if (needEvidence && !this.evidence(src, toks, i, j, term, ctx, hit.common)) continue;
      const first = toks[i]; const last = toks[j - 1];
      let out = form;
      if (/^\p{Ll}/u.test(out) && isCap(first.raw) && first.sentStart) out = upperFirst(out);
      if (hit.keepSuffix) out += last.suf;
      const heard = src.slice(first.s, last.e);
      if (heard === out) { i = j - 1; continue; }
      edits.push({ s: first.s, e: last.e, out, fix: { from: heard, to: out, term: term.term, via } });
      i = j - 1;
    }
    if (!edits.length) return { text: src, fixes: [] };
    let res = ''; let at = 0;
    for (const ed of edits) { res += src.slice(at, ed.s) + ed.out; at = ed.e; }
    res += src.slice(at);
    return { text: res, fixes: edits.map((x) => x.fix) };
  }

  matchHeard(src, toks, i) {
    const cands = this.byFirst.get(toks[i].norm) || (toks[i].suf ? this.byFirst.get(toks[i].core) : null);
    if (!cands) return null;
    for (const c of cands) {
      const n = c.toks.length; if (i + n > toks.length) continue;
      let ok = true; let keepSuffix = false;
      for (let k = 0; k < n && ok; k++) {
        const t = toks[i + k];
        if (k && !/^[\s-]*$/.test(t.gapBefore)) ok = false; // no punctuation inside a phrase
        else if (t.norm === c.toks[k]) continue;
        else if (k === n - 1 && t.suf && t.core === c.toks[k]) keepSuffix = true; // "Myah's" -> "Maya's"
        else ok = false;
      }
      if (!ok) continue;
      // Do not cut a longer word sequence glued with a hyphen ("e-sup" vs "e").
      if (i + n < toks.length && toks[i + n].gapBefore === '-') continue;
      const needEvidence = c.term.rule !== 'always' || c.common || !this.dict.ok;
      return { j: i + n, term: c.term, form: c.form, via: 'heard', needEvidence, keepSuffix, common: c.common };
    }
    return null;
  }

  // An unknown capitalized word that sounds like a person's name in the vocabulary.
  matchPhonetic(toks, i) {
    const t = toks[i];
    if (!this.dict.ok || !this.persons.length || !isCap(t.raw) || t.core.length < 3) return null;
    if (this.known.has(t.core) || isKnown(t.core, this.dict)) return null;
    const key = phoneticKey(t.core);
    if (key.length < 3) return null;
    let best = null; let tie = false; let tied = [];
    for (const p of this.persons) {
      const sim = keySimilarity(key, p.key);
      if (sim < this.minSim) continue;
      if (!best || sim > best.sim) { best = { ...p, sim }; tie = false; tied = [best]; } else if (sim === best.sim && p.term !== best.term) { tie = true; tied.push({ ...p, sim }); }
    }
    // A tie between people is broken by who is in this meeting (only one of them).
    if (best && tie && this.priority?.size) {
      const inCall = tied.filter((p) => this.priority.has(String(p.term.term).toLowerCase()));
      if (new Set(inCall.map((p) => p.term)).size === 1) { best = inCall[0]; tie = false; }
    }
    if (!best || tie) return null;
    return { j: i + 1, term: best.term, form: best.form, via: 'phonetic', needEvidence: true, keepSuffix: !!t.suf };
  }

  evidence(src, toks, i, j, term, ctx, common = false) {
    const isPerson = term.kind === 'person';
    // A common word heard for a product or tool ("cube" for kube) needs its
    // neighbour right next to it ("the cube cluster"), not anywhere in the
    // turn ("an ice cube, then we fixed the cluster").
    const reach = common && !isPerson ? 3 : 10;
    const window = [];
    for (let k = Math.max(0, i - reach); k < Math.min(toks.length, j + reach); k++) if (k < i || k >= j) window.push(toks[k].norm);
    const around = common && !isPerson ? window : [...ctx, ...window];
    const avoid = new Set((term.avoid || []).map((w) => w.toLowerCase()));
    if (avoid.size && (toks.some((x) => avoid.has(x.norm)) || ctx.some((x) => avoid.has(x)))) return false;
    const near = new Set((term.near || []).map((w) => w.toLowerCase()));
    // Terms with their own neighbour list use only that list ("cube" -> kube
    // needs cluster/pods/..., not any work word).
    const domainNear = near.size ? around.some((w) => near.has(w)) : around.some((w) => this.domain.has(w));
    // A common word heard for a term ("test flight", "century") is a work word
    // itself, so any work word nearby proves nothing: only the term's own
    // neighbours do. Without "near" it is never swapped (the AI still knows it).
    if (!isPerson) return common && !near.size ? false : domainNear;

    const prevTok = toks[i - 1]; const nextTok = toks[j];
    // A common word heard for a name ("Mire" -> Maya): the recognizer
    // capitalizes it when it hears a name, so lowercase is the word itself
    // ("stuck in the mire").
    if (common && !isCap(toks[i].raw)) return false;
    // "Gordon Ramsay", "Maya Angelou": another surname follows.
    if (nextTok && isCap(nextTok.raw) && !nextTok.sentStart && /^\s+$/.test(nextTok.gapBefore) && !this.known.has(nextTok.norm) && !PERSON_NEXT.has(nextTok.norm)) return false;
    if (this.vocative(src, toks, i, j)) return true;
    const slot = !!toks[j - 1].suf || (prevTok && PERSON_PREV.has(prevTok.norm)) || (nextTok && PERSON_NEXT.has(nextTok.norm));
    return slot && domainNear;
  }

  // "Myah, what would you use...?" / "Hey Myah, ..." / "..., Myah?" / "Great, Myah, can you..."
  vocative(src, toks, i, j) {
    const after = src.slice(toks[j - 1].e, j < toks.length ? toks[j].s : src.length);
    const before = toks[i].gapBefore;
    const sentEnd = (() => { let k = j; while (k < toks.length && !toks[k].sentStart) k++; return k; })();
    const sentence = src.slice(toks[i].s, sentEnd < toks.length ? toks[sentEnd].s : src.length);
    const startsSentence = toks[i].sentStart || (i > 0 && toks[i - 1].sentStart && GREET.has(toks[i - 1].norm) && /^\s*,?\s*$/.test(before));
    if (startsSentence && /^\s*,/.test(after) && ADDRESS.test(sentence)) return true;
    if (/,\s*$/.test(before) && /^\s*([.?!]|$)/.test(after)) return true;
    // "Great, Myah, I'd like you to..." (between commas, in a sentence that addresses someone)
    if (/,\s*$/.test(before) && /^\s*,/.test(after) && ADDRESS.test(sentence)) return true;
    return false;
  }
}

// The written form to use for a heard one: the closest-sounding of the term
// and its spoken forms ("cube" -> "kube", "Myah" -> "Maya").
export function closestForm(heard, forms) {
  const hk = phoneticKey(heard.replace(/\s+/g, ''));
  let best = forms[0]; let bestD = Infinity;
  for (const f of forms) {
    const d = lev(hk, phoneticKey(f.replace(/\s+/g, '')));
    if (d < bestD) { bestD = d; best = f; }
  }
  return best;
}
