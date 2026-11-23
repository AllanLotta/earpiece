import { tokens, jaccard } from './util.js';

// Cheap local rules: decide whether a closed "them" turn might be a question
// or request aimed at the user. Obvious non-questions never reach the LLM; the
// rest go to the speculative answer + LLM gate.
// `names`: { me: the user's name forms, others: everyone else's }, lowercase.
// English rules first; the Portuguese ones serve calls with --locale pt-BR.

const BACKCHANNEL = /^(ok(ay)?|yeah|yes|yep|yup|no|nope|right|cool|sure|got it|sounds good|makes sense|nice|great|perfect|awesome|thanks?( you)?|thank you|uh+|um+|hmm+|mhm+|mm+|ah+|oh+|bye|see you|beleza|certo|isso|t[aá]|ok ok|legal|show|valeu|obrigad[oa])([\s,.!]+(ok(ay)?|yeah|right|cool|sure|thanks|bye|everyone|guys))*[.!?]*$/i;

const INTERROG_EN = /^(so |and |but |okay |ok |also |then |um |uh |hey |quick one,? )*(what|what's|whats|how|how's|why|when|where|who|which|can|could|would|will|do|does|did|is|are|was|were|should|shall|have|has|any|anything|isn't|aren't|don't|didn't|won't|wouldn't)\b/i;
const INTERROG_PT = /^(e |então |entao |tipo |olha )*(o que|que|qual|quais|como|por que|porque|pq|quando|onde|quem|quanto|pode|podes|consegue|vai|voc[eê]|vc|tu|tem|t[aá] |já|ja)\b/i;

const DIRECTED = [
  /\byou\b/i, /\byour\b/i, /\byou'(re|ve|d|ll)\b/i, /\byourself\b/i,
  /\bvoc[eê]\b/i, /\bvc\b/i, /\bteu\b|\btua\b|\bseu\b|\bsua\b/i,
];
const REQUEST = [
  /\b(can|could|would|will) you\b/i, /\bwhat do you think\b/i, /\bwalk (me|us) through\b/i,
  /\btell (me|us)\b/i, /\bany (thoughts|ideas|concerns|questions|updates?|objections)\b/i,
  /\bhow about you\b/i, /\blet (me|us) know\b/i, /\bwhat('s| is) your (take|view|opinion|plan|estimate)\b/i,
  /\byour (take|thoughts|opinion)\b/i, /\bwhat would you\b/i, /\bhow would you\b/i, /\bdo you (have|want|mind|know)\b/i,
  /\b(take|own|pick up) (this|that|it|the)\b.*\?/i, /\bup for\b/i,
  // requests phrased as statements: "Jordan, I'd like you to take the upload bug"
  /\b(i'?d like|i would like|i want|i need|we need|we'd like|i'?d love) you to\b/i, /\byou('ll| will) (need to|have to)\b/i,
  /\bo que (voc[eê]|vc) acha\b/i, /\b(pode|consegue) (me |nos )?(falar|explicar|contar|pegar|ver)\b/i,
];
const GROUP = /\b(anyone|anybody|everyone|everybody|guys|folks|team|alguém|alguem|pessoal|galera)\b/i;
// Audio checks and rhetorical tag questions with nobody addressed.
const AUDIO_CHECK = /\b(can|could) (you|everyone|everybody|you all|y'all|you guys) (all )?(hear|see) (me|my screen)\b|\bam i (on )?mute(d)?\b|\bis my (audio|mic|screen) (ok|okay|working)\b/i;
// "..., right?" and, as speech-to-text often writes it, "...? Right."
const TAG_Q = /[,?]\s*(right|huh|no|eh|ok|okay)\s*[?.!]*\s*$|\bfamous last words\b/i;

function sentences(text) {
  return String(text).split(/(?<=[.?!])\s+/).map((s) => s.trim()).filter(Boolean);
}

// "This one's for Sam." / "Let's go with Priya." / "Over to Maya.": the
// next question belongs to that person (common in panels and Q&A).
function handoff(text, names) {
  for (const n of names) {
    const re = new RegExp(`\\b((this|that|the next|next|the first|the last) (one|question)('s| is| goes)?( probably| actually)?( a question)? (for|to)|question for|let'?s (go with|start with|hear from)|over to|back to you,?|what about|how about) ${n}\\b`, 'i');
    if (re.test(text)) return n;
  }
  return null;
}

function vocative(sentence, names) {
  // "Maya, can you..." / "... right, Maya?" / "Maya can you..."
  const s = sentence.toLowerCase();
  for (const n of names) {
    const re = new RegExp(`(^|[,.]\\s*)${n}\\b[,:]?|,\\s*${n}\\s*[?.!]*$|^${n}\\s+(can|could|would|will|do|did|are|is|what|how|you)\\b`, 'i');
    if (re.test(s)) return n;
  }
  return null;
}

// A name used to address someone in this sentence: "Jordan, can you...",
// "Hey Jordan, what...", "Jordan can you...", "..., Jordan?". Not "Jordan Smith."
export function clearVocative(sentence, names) {
  const s = String(sentence || '').trim();
  for (const n of names) {
    const re = new RegExp(`^(hey|so|okay|ok|and|alright|right|um|uh)?[,\\s]*${n}\\s*[,:]\\s*\\S|^${n}\\s+(can|could|would|will|do|did|are|is|what|how|why|when|you|have|any)\\b|,\\s*${n}\\s*[?.!]*$`, 'i');
    if (re.test(s)) return n;
  }
  return null;
}

// "I'd like Jordan to take it": a request to the user by name.
const requestByName = (text, me) => me.some((n) => new RegExp(`\\b(i'?d like|i would like|i want|i need|we need|we'd like|i'?d love) ${n} to\\b`, 'i').test(text));

export function analyzeTurn(text, { me = [], others = [] } = {}) {
  const clean = String(text || '').replace(/\s+/g, ' ').trim();
  const r = { candidate: false, score: 0, reasons: [], question: clean };
  if (!clean) return r;
  const words = clean.split(' ');
  if (BACKCHANNEL.test(clean)) { r.reasons.push('backchannel'); return r; }

  const ss = sentences(clean);
  // Focus on the last two sentences: a turn often ends with the question.
  const tail = ss.slice(-2);
  const qIdx = (() => { for (let i = ss.length - 1; i >= Math.max(0, ss.length - 3); i--) if (/\?\s*$/.test(ss[i])) return i; return -1; })();
  const focus = qIdx >= 0 ? ss.slice(Math.max(0, qIdx - 1), qIdx + 1) : tail;
  const focusText = focus.join(' ');
  r.question = focusText.length > 8 ? focusText : clean;

  const hasQ = qIdx >= 0;
  const interrog = focus.some((s) => INTERROG_EN.test(s) || INTERROG_PT.test(s));
  const request = REQUEST.some((re) => re.test(focusText)) || requestByName(focusText, me);
  // Real turns run to hundreds of words: a name said minutes ago does not
  // address this question. Look at the question and the 3 sentences before it.
  const end = qIdx >= 0 ? qIdx : ss.length - 1;
  const nearText = ss.slice(Math.max(0, end - 3), end + 1).join(' ');
  const named = me.some((n) => new RegExp(`\\b${n}\\b`, 'i').test(nearText));
  const directed = named || DIRECTED.some((re) => re.test(focusText));
  const group = GROUP.test(focusText);
  // "Diego, can you pair with Jordan?" is for Diego: a vocative to someone
  // else wins unless the user is also addressed directly.
  const meVocative = focus.some((s) => vocative(s, me));
  const toOther = !meVocative ? (focus.map((s) => vocative(s, others)).find(Boolean) || (handoff(nearText, me) ? null : handoff(nearText, others))) : null;

  if (hasQ) { r.score += 2; r.reasons.push('question_mark'); }
  if (interrog) { r.score += 1; r.reasons.push('interrogative'); }
  if (request) { r.score += 2; r.reasons.push('request'); }
  if (named) { r.score += 3; r.reasons.push('named'); }
  else if (directed) { r.score += 1; r.reasons.push('you'); }
  if (group) { r.score += 1; r.reasons.push('group'); }
  if (toOther) { r.score -= 4; r.reasons.push(`to:${toOther}`); }
  if (words.length < 3 && !named) { r.score -= 2; r.reasons.push('short'); }
  const audioCheck = !named && AUDIO_CHECK.test(focusText);
  const tag = !named && !DIRECTED.some((re) => re.test(focusText)) && (TAG_Q.test(clean) || focus.some((s) => TAG_Q.test(s)));
  if (audioCheck) r.reasons.push('audio_check');
  if (tag) r.reasons.push('tag_question');

  // Only a clear vocative in the question sentence itself ("Jordan, can
  // you...", "..., Jordan?") skips the gate. A name merely near the question
  // ("Jordan Smith." in an introduction) goes through the gate.
  const qSentence = qIdx >= 0 ? ss[qIdx] : ss[ss.length - 1] || '';
  if (named && clearVocative(qSentence, me) && (hasQ || interrog || request)) r.reasons.push('vocative');

  const asks = hasQ || interrog || request;
  r.candidate = asks && !toOther && !audioCheck && !tag && (named || directed || hasQ || group) && r.score >= 2;
  return r;
}

// Does this final (one recognizer segment) end on a question or a request?
// Used to start a speculative answer before the turn closes.
export function endsAsk(text) {
  const ss = sentences(String(text || '').replace(/\s+/g, ' ').trim());
  const last = ss[ss.length - 1] || '';
  if (!last) return false;
  return /\?\s*$/.test(last) || REQUEST.some((re) => re.test(last));
}

export function similar(a, b, threshold = 0.75) {
  return jaccard(tokens(a), tokens(b)) >= threshold;
}

export class Deduper {
  constructor({ windowMs = 600000, threshold = 0.6 } = {}) { this.windowMs = windowMs; this.threshold = threshold; this.items = []; }
  seen(text) {
    const now = Date.now();
    this.items = this.items.filter((x) => now - x.at < this.windowMs);
    const t = tokens(text);
    return this.items.some((x) => jaccard(x.t, t) >= this.threshold);
  }
  add(text) { this.items.push({ t: tokens(text), at: Date.now() }); }
  clear() { this.items = []; }
}

// ---------------- the recent window ----------------

// Decide on the last final and the ones right before it, not on the
// whole turn (real turns reach hundreds of words, and before speaker labels
// several people's speech lands in one turn). parts: the turn's finals
// [{t0, t1, text}] in order. The window is the last final, plus earlier
// finals until it holds `minSentences` sentences and `minWords` words (a
// closing "Thank you." keeps the question before it; the question and the
// 3 sentences before it are what analyzeTurn reads), at most `maxParts`.
export function recentWindow(parts, { minWords = 30, minSentences = 4, maxParts = 3 } = {}) {
  const ps = (parts || []).filter((p) => p && p.text);
  if (!ps.length) return '';
  const out = [ps[ps.length - 1]];
  const text = () => out.map((p) => p.text).join(' ');
  const enough = () => text().split(/\s+/).length >= minWords && sentences(text()).length >= minSentences;
  for (let i = ps.length - 2; i >= 0 && out.length < maxParts && !enough(); i--) out.unshift(ps[i]);
  return text().replace(/\s+/g, ' ').trim();
}

export function analyzeRecent(parts, names, opts) {
  const window = recentWindow(parts, opts);
  const a = analyzeTurn(window, names);
  a.window = window;
  return a;
}

// Vocatives as weak votes for a speaker's name (never a name by themselves):
// "thanks, Maya" / "thank you Maya" -> the previous speaker;
// "Maya, can you..." / "..., Maya?" / "over to Maya" -> the next speaker.
export function nameVotes(text, others) {
  const out = { prev: [], next: [] };
  const ss = sentences(String(text || '').replace(/\s+/g, ' ').trim());
  for (const n of others || []) {
    const thanks = new RegExp(`\\b(thanks|thank you|thx|cheers),?\\s+${n}\\b`, 'i');
    if (ss.some((x) => thanks.test(x))) { out.prev.push(n); continue; }
    if (ss.some((x) => clearVocative(x, [n]) && !thanks.test(x)) || handoff(ss.slice(-2).join(' '), [n])) out.next.push(n);
  }
  return out;
}

// Is this "me" final a hesitation (the start of an answer that stalls)?
const HESITATION = /^(u+m+|u+h+|hmm+|h+m+|so+|well|okay|ok|yeah|right|let me (think|see)|that'?s a (good|great|tough|fair) question|good question|i mean|you know|actually)\b/i;
export function hesitant(text, { maxChars = 24, maxWords = 8 } = {}) {
  const t = String(text || '').replace(/\s+/g, ' ').trim();
  if (!t) return false;
  if (t.length <= maxChars) return true;
  return HESITATION.test(t) && t.split(' ').length <= maxWords;
}
