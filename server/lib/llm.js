import { meetingIntro } from './invite.js';
import fs from 'node:fs';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { Worker } from './worker.js';
import { writeSystemPrompts, profilePrompt, notePrefix, noteText, languageName } from './prompts.js';
import { clock, log } from './util.js';
import { parseAnswer } from './answer.js';

const INTERRUPTIBLE = new Set(['card', 'chips']);
const isDir = (p) => { try { return fs.statSync(p).isDirectory(); } catch { return false; } };

// Owns the Claude Code workers for one meeting:
//   fast pool (Haiku, notes digest, no tools) -> buttons, auto answers, chips
//   deep (Sonnet, digest + Read/Grep/Glob)   -> deep buttons, final recap
//   gate (Haiku, tiny prompt)                -> "is this for the user?" yes/no
// Each worker keeps a cursor into the transcript and only receives what it
// has not seen yet, plus the task.

// What the CLI says when the subscription login is missing or expired.
const AUTH_RE = /failed to authenticate|oauth (session|token)|not logged in|please run \/login|invalid (api key|bearer token)|authentication_error/i;
const AUTH_TEXT = 'The AI is not logged in: the `claude` CLI has no valid login.';
const AUTH_FIX = 'In a terminal: `claude auth login`, then `earpiece stop` and `earpiece start`. The transcript keeps going meanwhile.';
const MISSING_TEXT = 'The AI is off: the Claude Code CLI (`claude`) was not found.';
const MISSING_FIX = 'Install Claude Code and log in, or set llm.claudeBin in ~/.earpiece/config.json. Then `earpiece stop` and `earpiece start`. The transcript keeps going meanwhile.';

export class Llm extends EventEmitter {
  constructor(cfg, bus, vocab = null) {
    super();
    this.cfg = cfg;
    this.bus = bus;
    this.vocab = vocab; // live vocabulary: edits reach running workers as deltas (vocabDelta)
    this.fast = [];
    this.deep = null;
    this.gate = null;
    this.running = false;
    this.cards = new Map();
    this.doneCards = [];
    this.active = { fast: null, deep: null };
    this.usage = null;
    this.deaths = [];
    this.notices = [];
    this.runningSummary = '';
    this.summaryUpTo = 0;
    this.lastShown = null;
    this.seq = 0;
  }

  // "[mm:ss] Maya: ..." (the speaker's name, or "Them 2", when known).
  line(t) { return `[${clock(t.at)}] ${t.speaker === 'me' ? 'Me' : (this.ctx?.label?.(t) || 'Them')}: ${t.text}`; }

  // ---------------- lifecycle ----------------

  start(meeting, ctx, { resumed = false } = {}) {
    this.meeting = meeting;
    this.ctx = ctx; // see Copilot.llmCtx()
    this.running = true;
    this.cards = new Map();
    this.active = { fast: null, deep: null };
    this.deaths = [];
    this.notices = [];
    this.authError = null;
    this.doneCards = [];
    this.runningSummary = '';
    this.summaryUpTo = 0;
    this.lastShown = null;
    this.compacting = null;
    const runDir = path.join(this.cfg.paths.run, meeting.id);
    const { files, digest, vocabLines } = writeSystemPrompts(this.cfg, runDir, this.vocab || undefined, { user: ctx?.user?.() });
    this.notePrefix = notePrefix(this.cfg);
    this.files = files;
    this.vocabBase = vocabLines; // what the system prompt files carry, per role
    this.digest = { files: digest.files.length, skipped: digest.skipped, approxTokens: digest.approxTokens };
    if (this.cfg.notes.root && !isDir(this.cfg.notes.root)) log(`[llm] notes folder not found: ${this.cfg.notes.root} (no notes, no tools for the deep lane)`);
    else if (this.cfg.notes.root) log(`[llm] notes digest: ${digest.files.length} files, ~${digest.approxTokens} tokens${digest.skipped.length ? `, over the cap: ${digest.skipped.join(', ')}` : ''}`);
    const n = Math.max(1, this.cfg.llm.fast.pool || 1);
    // A meeting resumed after a crash: prime with the transcript so far.
    const extra = resumed ? this.contextForNewWorker() : '';
    this.fast = [];
    for (let i = 0; i < n; i++) this.fast.push(this.spawn('fast', i, extra));
    this.deep = this.spawn('deep', 0, extra);
    if (this.cfg.auto.gate) this.gate = this.spawn('gate', 0, extra);
    this.emitStatus();
  }

  async stop() {
    this.running = false;
    for (const c of this.cards.values()) if (c.status === 'streaming') this.finishCard(c, { status: 'interrupted' });
    const all = [...this.fast, this.deep, this.gate, ...(this.retiring || [])].filter(Boolean);
    this.fast = []; this.deep = null; this.gate = null;
    await Promise.all(all.map((w) => w.stop()));
    this.emitStatus();
  }

  workers() { return [...this.fast, this.deep, this.gate].filter(Boolean); }

  spawn(role, idx, primeExtra = '') {
    const L = this.cfg.llm;
    const rc = L[role];
    // Tools read the notes folder and nothing else (worker.js toolArgs):
    // without one there is nothing to read. Claude Code reads its working
    // directory without asking, so a worker with tools runs in that folder.
    // A missing folder would make the spawn fail (as if `claude` were missing).
    const root = this.cfg.notes.root && isDir(this.cfg.notes.root) ? this.cfg.notes.root : null;
    const tools = root ? rc.tools : null;
    const cwd = tools ? root : isDir(L.cwd) ? L.cwd : this.cfg.stateDir;
    const w = new Worker({
      name: role === 'fast' ? `fast-${idx + 1}` : role, role, bin: L.claudeBin, cwd,
      model: rc.model, effort: rc.effort, tools, readRoot: root, maxTurns: rc.maxTurns,
      systemPromptFile: this.files[role], timeoutMs: L.requestTimeoutMs,
    });
    w.idx = idx;
    w.cursor = { turn: this.meeting.turns.length, card: this.doneCards.length };
    // Lines this worker carries: the seed (summary + recent turns) + what it gets later (compaction).
    w.spawnTurn = this.meeting.turns.length;
    w.seedLines = primeExtra ? Math.min(this.keepLines(), this.meeting.turns.length) : 0;
    w.spkVersion = this.ctx?.speakerVersion?.() ?? 0;
    w.vocabSeen = new Map(this.vocabBase?.[role] || []);
    w.vocabVersion = null;
    w.on('log', (l) => log(`[${w.name}] ${l}`));
    w.on('ratelimit', (info) => this.onRateLimit(info));
    w.on('change', () => this.emitStatus());
    w.on('fatal', (why) => {
      w.fatal = why;
      if (why === 'claude_missing') return this.flagAi(MISSING_TEXT, MISSING_FIX, 'ai_missing', this.cfg.llm.claudeBin || 'claude not found');
      this.notice(`Worker ${w.name} refused: ${why === 'api_key' ? 'it found an API key instead of the subscription login' : why}`, 'error');
    });
    w.on('exit', (e) => this.onExit(w, e));
    w.on('result', () => this.maybeRotate(w));
    w.start();
    log(`[llm] ${w.name} pid ${w.pid} (${rc.model})`);
    this.prime(w, primeExtra);
    return w;
  }

  prime(w, extra) {
    const intro = meetingIntro(this.meeting);
    const t0 = performance.now();
    const text = `${extra ? `${extra}\n\n` : ''}A meeting is ${extra ? 'in progress' : 'starting'}: ${intro}. You will get transcript chunks and tasks. For now reply with just: ok`;
    w.send({
      kind: 'prime', text,
      onDone: (r) => {
        w.primed = r.ok;
        w.baseCtx = w.ctxTokens;
        if (this.isAuthFailure(r)) this.flagAuth(r.text);
        log(`[llm] ${w.name} ${r.ok ? 'warm' : 'failed to warm up'} in ${Math.round(performance.now() - t0)} ms (ctx ${w.ctxTokens} tokens)`);
        this.emitStatus();
        w.emit('primed', r.ok);
      },
    });
  }

  onExit(w, e) {
    if (e.expected || !this.running) return;
    const info = w.exitInfo || {};
    log(`[llm] ${w.name} exited (code=${info.code} signal=${info.signal}) ${info.stderr ? info.stderr.replace(/\s+/g, ' ').slice(-300) : ''}`);
    if (w.fatal) { this.emitStatus(); return; }
    const now = Date.now();
    this.deaths = this.deaths.filter((t) => now - t < 60000);
    this.deaths.push(now);
    if (this.deaths.length > 4) { this.notice('The AI crashed several times in a row. Stopped restarting it: see `earpiece logs`.', 'error'); this.emitStatus(); return; }
    this.notice(`Worker ${w.name} crashed and was restarted.`, 'warn');
    const extra = this.contextForNewWorker();
    const nw = this.spawn(w.role, w.idx, extra);
    nw.cursor = { turn: this.meeting.turns.length, card: this.doneCards.length };
    this.replaceWorker(w, nw);
  }

  replaceWorker(old, nw) {
    if (old.role === 'fast') { const i = this.fast.indexOf(old); if (i >= 0) this.fast[i] = nw; else this.fast.push(nw); }
    else this[old.role] = nw;
    this.emitStatus();
  }

  keepLines() { return this.cfg.llm.compact?.keep ?? 30; }

  contextForNewWorker() {
    const recent = this.meeting.turns.slice(-this.keepLines()).map((t) => this.line(t)).join('\n');
    const parts = [];
    if (this.runningSummary) parts.push(`Summary of the meeting so far:\n${this.runningSummary}`);
    if (recent) parts.push(`Most recent transcript:\n${recent}`);
    return parts.join('\n\n');
  }

  // Lines this worker carries in its conversation.
  carried(w) { return (w.seedLines || 0) + Math.max(0, w.cursor.turn - (w.spawnTurn ?? 0)); }

  // Replace a worker (after a result, never on a timer):
  //  - compaction: it carries more than `compact.atLines`
  //    transcript lines. One fast worker folds the older lines into the
  //    running summary (one request per compaction, shared by every worker
  //    that rotates), then a fresh worker starts from summary + last `keep`.
  //  - its context passed replaceAtTokens (it writes the summary itself).
  // The files on disk never change.
  maybeRotate(w) {
    if (!this.running || w.retiringNow || !this.workers().includes(w)) return;
    const C = this.cfg.llm.compact || {};
    const byLines = C.enabled !== false && this.carried(w) >= (C.atLines || 100);
    const byTokens = w.ctxTokens >= this.cfg.llm.replaceAtTokens && w.ctxTokens - (w.baseCtx || 0) >= 8000; // the digest alone is not a reason
    if (!byLines && !byTokens) return;
    w.retiringNow = true;
    log(`[llm] ${w.name} ${byLines ? `carries ${this.carried(w)} lines` : `passed ${this.cfg.llm.replaceAtTokens} tokens (${w.ctxTokens})`}: replacing it`);
    const meeting = this.meeting;
    const swap = () => {
      if (!this.running || this.meeting !== meeting) return;
      const nw = this.spawn(w.role, w.idx, this.contextForNewWorker());
      nw.once('primed', () => {
        // Meeting ended (or a new one began) while it warmed up: never leave it running.
        if (!this.running || this.meeting !== meeting) { nw.stop(); return; }
        this.replaceWorker(w, nw);
        this.retiring = (this.retiring || []).concat(w);
        const waitIdle = () => (w.busy ? w.once('result', waitIdle) : w.stop().then(() => { this.retiring = this.retiring.filter((x) => x !== w); }));
        waitIdle();
        this.notice(`${w.name} context renewed (${byLines ? `${this.carried(w)} lines -> summary + ${this.keepLines()}` : `${Math.round(w.ctxTokens / 1000)}k tokens`}).`, 'info');
      });
    };
    if (byLines) { this.compactSummary(w).then(swap); return; }
    if (w.role === 'gate') return swap();
    w.send({
      kind: 'summary',
      text: this.message(w, 'Summarize the meeting so far for a colleague taking over: topics, decisions, owners, open questions, what the user ("Me") said they would do. Max 150 words, plain English, no note line.'),
      onDone: (r) => { if (r.ok && r.text) this.runningSummary = r.text.trim(); swap(); },
    });
  }

  // One request folds the lines older than the last `keep` into the running
  // summary. Shared: workers that rotate meanwhile wait for the same one.
  compactSummary(requester) {
    const turns = this.meeting.turns;
    const upTo = Math.max(0, turns.length - this.keepLines());
    if (upTo <= this.summaryUpTo + 10) return Promise.resolve(); // already folded (another worker asked)
    if (this.compacting) return this.compacting;
    const sw = requester.role === 'fast' && requester.alive ? requester : this.fast.find((x) => x.alive && !x.busy && !x.retiringNow);
    if (!sw) return Promise.resolve();
    const lines = turns.slice(this.summaryUpTo, upTo).map((t) => this.line(t)).join('\n');
    const text = `Compaction (not a card; the user does not see this).\n\nCURRENT SUMMARY:\n${this.runningSummary || '(none yet)'}\n\nOLDER TRANSCRIPT LINES TO FOLD IN:\n${lines}\n\nTASK: Return the updated summary of the meeting so far: topics, decisions, owners, open questions, what the user ("Me") said they would do, who is who. Max 180 words, plain English, no note line.`;
    const t0 = performance.now();
    this.compacting = new Promise((resolve) => {
      sw.send({
        kind: 'summary', text,
        onDone: (r) => {
          if (r.ok && r.text) { this.runningSummary = r.text.trim(); this.summaryUpTo = upTo; }
          log(`[llm] compaction ${r.ok ? 'done' : 'failed'} in ${Math.round(performance.now() - t0)} ms (${sw.name}): lines up to ${upTo} in the summary`);
          this.compacting = null;
          resolve();
        },
      });
    });
    return this.compacting;
  }

  // ---------------- messages ----------------

  // Vocabulary lines this worker has not seen yet (the file was edited, or a
  // word was fixed from the panel, after its system prompt was written).
  // Sent once, in front of its next request: no restart, no full resend.
  vocabDelta(w) {
    if (!this.vocab || w.vocabVersion === this.vocab.version) return '';
    w.vocabVersion = this.vocab.version;
    const now = this.vocab.promptLines(w.role);
    const seen = w.vocabSeen || new Map();
    const changed = now.filter(([k, l]) => seen.get(k) !== l).map(([, l]) => l);
    const keys = new Set(now.map(([k]) => k));
    const removed = [...seen.keys()].filter((k) => !keys.has(k));
    w.vocabSeen = new Map(now);
    if (!changed.length && !removed.length) return '';
    return `Vocabulary update (replaces the vocabulary lines for these terms; the rest stays):\n${changed.join('\n')}${removed.length ? `\nNo longer in the vocabulary: ${removed.join(', ')}.` : ''}\n\n`;
  }

  // Speaker names learned since this worker last heard: "Them 2" is Maya now.
  speakerDelta(w) {
    const v = this.ctx?.speakerVersion?.() ?? 0;
    if (w.spkVersion == null || v === w.spkVersion) { w.spkVersion = v; return ''; }
    const by = new Map();
    for (const c of this.ctx.speakerChanges().filter((x) => x.version > w.spkVersion)) {
      const e = by.get(c.spk); if (e) e.to = c.to; else by.set(c.spk, { from: c.from, to: c.to });
    }
    w.spkVersion = v;
    const list = [...by.values()].filter((x) => x.from !== x.to);
    return list.length ? `Speaker update: ${list.map((x) => `the voice labeled "${x.from}" is ${/^Them \d+$/.test(x.to) ? `unnamed again ("${x.to}")` : `"${x.to}"`}`).join('; ')}. Earlier lines used the old label.\n\n` : '';
  }

  message(w, task, { includeLive = true, lastShown = false } = {}) {
    const turns = this.meeting.turns.slice(w.cursor.turn);
    const lines = turns.map((t) => this.line(t));
    let s = this.vocabDelta(w) + this.speakerDelta(w);
    s += lines.length ? `Transcript since your last message:\n${lines.join('\n')}` : 'Transcript: nothing new since your last message.';
    // Speech not finished yet, marked so it is read as context.
    if (includeLive && this.ctx) {
      for (const sp of ['them', 'me']) {
        const live = this.ctx.liveText(sp);
        if (live) s += `\n${sp === 'me' ? 'Me' : (this.ctx.liveLabel?.(sp) || 'Them')}: [currently speaking] ${live}`;
      }
    }
    if (lastShown && this.lastShown && w.role !== 'gate') {
      s += `\n\nLast suggestion shown to the user (do not repeat or paraphrase it): "${this.lastShown.replace(/\s+/g, ' ').slice(0, 300)}"`;
    }
    const others = this.doneCards.slice(w.cursor.card).filter((c) => c.workerName !== w.name && c.text);
    if (others.length && w.role !== 'gate') {
      s += `\n\nCopilot cards the user already saw since then:\n${others.map((c) => `- [${c.label}] ${c.text.replace(/\s+/g, ' ').slice(0, 220)}`).join('\n')}`;
    }
    if (w.role !== 'gate') {
      const lang = languageName(this.ctx?.locale?.() || this.cfg.locale);
      s += `\n\nCall language: ${lang === 'English' ? 'English' : `${lang} (write the say-out-loud part in ${lang})`}.`;
    }
    s += `\n\nTASK: ${task}`;
    w.cursor = { turn: this.meeting.turns.length, card: this.doneCards.length };
    return s;
  }

  // ---------------- worker choice ----------------

  pickFast(kind) {
    const alive = this.fast.filter((w) => w.alive);
    if (!alive.length) return null;
    const idle = alive.filter((w) => !w.busy && !w.retiringNow);
    if (idle.length) return idle.sort((a, b) => b.lastUsed - a.lastUsed)[0];
    if (kind === 'chips') return null;
    // Everyone is busy: cancel interruptible work on one of them and queue there.
    const victim = alive.find((w) => w.inflight.every((r) => INTERRUPTIBLE.has(r.kind))) || alive.find((w) => w.inflight.length === 1 && INTERRUPTIBLE.has(w.head.kind)) || alive.sort((a, b) => a.inflight.length - b.inflight.length)[0];
    for (const r of victim.inflight) if (INTERRUPTIBLE.has(r.kind)) this.cancelReq(victim, r);
    return victim;
  }

  cancelReq(w, r) {
    if (r.card && r.card.status === 'streaming') this.finishCard(r.card, { status: 'interrupted' });
    w.cancel(r);
  }

  // ---------------- cards ----------------

  // opts: { lane, kind: 'manual'|'auto', button, label, task, question, t0 }
  // Returns the card, or null when an auto answer must yield to a manual one.
  ask(opts) {
    const lane = opts.lane === 'deep' ? 'deep' : 'fast';
    const manual = opts.kind !== 'auto';
    const cur = this.active[lane] && this.cards.get(this.active[lane]);
    if (cur && cur.status === 'streaming') {
      if (!manual && !cur.auto) return null; // never preempt a manual answer with an auto one
      this.finishCard(cur, { status: 'interrupted', reason: 'preempted' });
      cur.req?.worker?.cancel(cur.req);
    }
    const card = {
      id: `c${++this.seq}`, lane, auto: !manual, button: opts.button || null, label: opts.label || opts.button || 'Question',
      question: opts.question || '', text: '', status: 'streaming', createdAt: Date.now(), at: opts.at ?? this.ctx?.nowSec?.() ?? this.meeting.elapsedSec(),
      t0: opts.t0 ?? performance.now(), ttftMs: null, task: opts.task, retries: 0, tool: null,
      hidden: !!opts.hidden, // speculative: streams, but the UI sees it only after reveal()
    };
    this.cards.set(card.id, card);
    this.active[lane] = card.id;
    this.cardEvent('card.start', card, this.publicCard(card));
    this.dispatch(card);
    return card;
  }

  dispatch(card) {
    const w = card.lane === 'deep' ? (this.deep?.alive ? this.deep : null) : this.pickFast('card');
    if (!w) {
      // Either lane falls back to the other one (fast -> deep is slower but beats an error).
      const fallback = card.lane === 'deep' ? this.pickFast('card') : (this.deep?.alive ? this.deep : null);
      if (!fallback) return this.finishCard(card, { status: 'error', error: 'The AI is not ready. Start a meeting, or see `earpiece logs`.' });
      return this.sendCard(fallback, card);
    }
    if (card.lane === 'deep' && w.busy) for (const r of w.inflight) if (INTERRUPTIBLE.has(r.kind)) this.cancelReq(w, r);
    this.sendCard(w, card);
  }

  sendCard(w, card) {
    card.workerName = w.name;
    card.raw = '';
    const req = {
      kind: 'card', card,
      text: this.message(w, card.task, { lastShown: card.auto || card.button === 'say' }),
      onDelta: (text, { replace }) => {
        if (card.status !== 'streaming') return;
        if (replace) { card.text = ''; card.raw = ''; this.cardEvent('card.delta', card, { id: card.id, text: '', replace: true }); return; }
        card.raw += text;
        this.updateText(card);
      },
      onTool: (name) => { if (card.status === 'streaming') { card.tool = name; this.cardEvent('card.delta', card, { id: card.id, text: '', tool: name }); } },
      onDone: (r) => {
        if (card.status !== 'streaming') return;
        if (r.died && !card.text && card.retries < 1) {
          card.retries++;
          this.cardEvent('card.delta', card, { id: card.id, text: '', notice: 'The AI restarted; trying again…' });
          return setTimeout(() => card.status === 'streaming' && this.dispatch(card), 300);
        }
        if (r.ok) {
          this.updateText(card, true);
          // An automatic answer may be exactly "..." (nothing useful): never shown.
          if (card.auto && card.empty) { log(`[card ${card.id}] empty answer ("..."): discarded`); return this.discard(card, 'empty'); }
          this.finishCard(card, { status: 'done' });
        }
        else if (r.died) this.finishCard(card, { status: 'error', error: 'The AI crashed mid-answer. Click again.' });
        else if (this.isAuthFailure(r)) {
          // Logged out: the CLI's error arrives as the answer text. Never leave it looking like an answer.
          this.flagAuth(r.text);
          card.text = '';
          this.finishCard(card, { status: 'error', error: AUTH_TEXT });
        }
        else if (r.subtype === 'error_max_turns' && card.text) this.finishCard(card, { status: 'done' });
        else this.finishCard(card, { status: r.interrupted ? 'interrupted' : 'error', error: r.interrupted ? null : `Failed (${r.error}).` });
      },
    };
    card.req = req;
    w.send(req);
  }

  // The shown text from the raw stream (answer.js): the "Q:" line goes to the
  // card header, a label is dropped, "..." is held back. Deltas carry only
  // what is new on screen.
  updateText(card, done = false) {
    const v = parseAnswer(card.raw, { auto: card.auto, done });
    if (v.question && v.question !== card.asked) { card.asked = v.question.slice(0, 200); this.cardEvent('card.delta', card, { id: card.id, text: '', asked: card.asked }); }
    card.empty = v.empty;
    if (v.hold || v.text === card.text) return;
    if (card.ttftMs === null && v.text.trim()) {
      card.ttftMs = performance.now() - card.t0;
      log(`[card ${card.id}] ${card.label}${card.auto ? ' (auto)' : ''} first text in ${Math.round(card.ttftMs)} ms (${card.workerName}, ${Math.round(performance.now() - (card.req?.sentAt ?? card.t0))} ms after sending)`);
    }
    if (v.text.startsWith(card.text)) {
      const delta = v.text.slice(card.text.length);
      card.text = v.text;
      if (delta) this.cardEvent('card.delta', card, { id: card.id, text: delta });
    } else {
      card.text = v.text;
      this.cardEvent('card.delta', card, { id: card.id, text: '', replace: true });
      this.cardEvent('card.delta', card, { id: card.id, text: v.text });
    }
  }

  // UI events of a hidden (speculative) card are held back until reveal().
  cardEvent(name, card, data) { if (!card.hidden) this.bus.emit(name, data); }

  finishCard(card, { status, error, reason }) {
    if (card.status !== 'streaming') return;
    card.status = status;
    card.error = error || null;
    card.reason = reason || null;
    card.totalMs = performance.now() - card.t0;
    if (this.active[card.lane] === card.id) this.active[card.lane] = null;
    this.ended(card);
    if (card.hidden) return; // published by reveal(), or never (discard)
    this.publishFinish(card);
  }

  // A fast-lane answer ended: the copilot rechecks a question that waited.
  ended(card) { if (card.lane === 'fast') setImmediate(() => this.emit('autoEnd', card)); }

  publishFinish(card) {
    const { status, reason } = card;
    if (status === 'done' || (status === 'interrupted' && card.text)) {
      this.doneCards.push(card);
      if (card.text) this.lastShown = card.text.split('\n').filter((l) => !this.isNoteLine(l)).join(' ').trim() || this.lastShown;
      if (card.button === 'recap' && card.text) this.runningSummary = card.text.trim();
    }
    if (status === 'done') log(`[card ${card.id}] done in ${Math.round(card.totalMs)} ms: ${card.text.replace(/\s+/g, ' ').slice(0, 160)}`);
    this.bus.emit('card.done', { id: card.id, status, error: card.error, reason: reason || null, ttftMs: card.ttftMs != null ? Math.round(card.ttftMs) : null, totalMs: Math.round(card.totalMs) });
    this.emit('card', card);
  }

  // Show a hidden (speculative) card: what streamed so far, and its end if it
  // already finished. Returns false if the card is gone (preempted, error).
  reveal(card) {
    if (!card || !card.hidden) return false;
    if (card.status !== 'streaming' && card.status !== 'done') return false;
    if (card.status === 'done' && card.empty) return false;
    card.hidden = false;
    card.revealedAt = performance.now();
    this.bus.emit('card.start', { ...this.publicCard(card), text: '', status: 'streaming' });
    if (card.text) this.bus.emit('card.delta', { id: card.id, text: card.text });
    if (card.status !== 'streaming') this.publishFinish(card);
    return true;
  }

  discard(card, why) {
    if (!card) return;
    const wasStreaming = card.status === 'streaming';
    const wasHidden = card.hidden;
    if (wasStreaming) { card.req?.worker?.cancel(card.req); }
    card.status = 'discarded';
    card.reason = why;
    if (this.active[card.lane] === card.id) this.active[card.lane] = null;
    this.doneCards = this.doneCards.filter((c) => c !== card);
    if (!wasHidden) this.bus.emit('card.done', { id: card.id, status: 'discarded', reason: why });
    this.emit('card', card);
    if (wasStreaming || why === 'empty') this.ended(card);
  }

  publicCard(c) {
    return { id: c.id, lane: c.lane, auto: c.auto, button: c.button, label: c.label, question: c.question, asked: c.asked || null, text: c.text, status: c.status, at: c.at, createdAt: c.createdAt, ttftMs: c.ttftMs != null ? Math.round(c.ttftMs) : null, error: c.error || null, tool: c.tool };
  }

  recentCards(n = 30) { return [...this.cards.values()].filter((c) => c.status !== 'discarded' && !c.hidden).slice(-n).map((c) => this.publicCard(c)); }

  // ---------------- gate ----------------

  // Resolves true/false, or null when the gate is unavailable or slow.
  check(line, label = 'Them', timeoutMs = 8000) {
    const w = this.gate;
    if (!w || !w.alive) return Promise.resolve(null);
    return new Promise((resolve) => {
      const t0 = performance.now();
      let settled = false;
      const req = {
        kind: 'gate',
        text: this.message(w, `Line to classify (${label || 'Them'}): "${line}"\nIs the user expected to answer or act on this now? Reply with exactly YES or NO.`, { includeLive: false }),
        onDone: (r) => {
          if (settled) return; settled = true; clearTimeout(timer);
          const ans = (r.text || '').trim().toUpperCase();
          const v = r.ok ? (ans.startsWith('YES') ? true : ans.startsWith('NO') ? false : null) : null;
          log(`[gate] ${v === null ? '?' : v ? 'YES' : 'NO'} in ${Math.round(performance.now() - t0)} ms: "${line.slice(0, 80)}"`);
          resolve(v);
        },
      };
      // Too slow: answer "unknown" and drop the request, so a stuck gate does
      // not queue every later check behind it.
      const timer = setTimeout(() => { if (!settled) { settled = true; w.cancel(req); log('[gate] no answer in time'); resolve(null); } }, timeoutMs);
      w.send(req);
    });
  }

  // ---------------- chips ----------------

  chips(task) {
    if (this.active.fast) return false;
    const w = this.pickFast('chips');
    if (!w) return false;
    const t0 = performance.now();
    w.send({
      kind: 'chips', text: this.message(w, task),
      onDone: (r) => {
        if (!r.ok || r.cancelled) return;
        const items = (r.text || '').split('\n').map((l) => l.replace(/^\s*(?:[-*•]|\d+[.)])\s*/, '').trim()).filter((l) => l && !this.isNoteLine(l) && l.length < 160).slice(0, 3);
        log(`[chips] ${items.length} suggestions in ${Math.round(performance.now() - t0)} ms`);
        if (items.length) this.emit('chips', items);
      },
    });
    return true;
  }

  // ---------------- final recap ----------------

  finalRecap(timeoutMs) {
    const task = profilePrompt(this.cfg, 'recap-final.md');
    let w = this.deep?.alive ? this.deep : this.fast.find((x) => x.alive);
    if (!w) return Promise.resolve(null);
    if (this.active.deep) { const c = this.cards.get(this.active.deep); if (c) { this.finishCard(c, { status: 'interrupted' }); c.req?.worker?.cancel(c.req); } }
    return new Promise((resolve) => {
      const t0 = performance.now();
      let settled = false;
      const req = {
        kind: 'recap', text: this.message(w, task, { includeLive: false }),
        onDone: (r) => {
          if (settled) return; settled = true; clearTimeout(timer);
          log(`[recap] ${r.ok ? 'done' : 'failed'} in ${Math.round(performance.now() - t0)} ms`);
          resolve(r.ok || (r.text && r.text.length > 40) ? r.text : null);
        },
      };
      const timer = setTimeout(() => { if (!settled) { settled = true; w.cancel(req); log('[recap] timed out'); resolve(null); } }, timeoutMs);
      w.send(req);
    });
  }

  // ---------------- status ----------------

  onRateLimit(info) {
    const W = info.unifiedWindows || {};
    this.usage = {
      status: info.status || null,
      fiveHour: W.five_hour?.utilization ?? null,
      sevenDay: W.seven_day?.utilization ?? null,
      resetsAt: W.five_hour?.resetsAt ?? info.resetsAt ?? null,
      at: Date.now(),
    };
    this.bus.emit('usage', this.usageSnapshot());
  }

  // A side note line ("Note: ..." or "PT: ..."), never part of what is said.
  isNoteLine(l) { return noteText(l, this.notePrefix || notePrefix(this.cfg)) !== null; }

  usageSnapshot() { return { ...(this.usage || {}), workers: this.workers().map((w) => ({ name: w.name, ctx: w.ctxTokens })) }; }

  // The `claude` CLI is logged out (or its login expired): every request comes
  // back as a failed result whose text is the CLI's own message, so the call
  // is transcribed and nothing answers unless this is flagged.
  isAuthFailure(r) { return !!r && !r.ok && AUTH_RE.test(String(r.text || '')); }

  flagAuth(detail) { this.flagAi(AUTH_TEXT, AUTH_FIX, 'ai_login', detail); }

  // A problem no restart fixes (logged out, no CLI): pinned in the status
  // (`auth`), one notice for all workers.
  flagAi(text, fix, code, detail) {
    if (this.authError) return;
    this.authError = { code, level: 'error', text, fix, detail: String(detail || '').trim().slice(0, 200) };
    log(`[llm] ${text} ${this.authError.detail}`);
    this.notice(`${text} ${fix}`, 'error');
    this.emitStatus();
  }

  notice(text, level = 'info') {
    const n = { text, level, at: Date.now() };
    this.notices.push(n); this.notices = this.notices.slice(-5);
    log(`[notice] ${text}`);
    this.bus.emit('status', { notice: n });
  }

  status() {
    const ws = this.workers().map((w) => ({
      name: w.name, role: w.role, model: w.o.model, ctx: w.ctxTokens, pid: w.pid,
      state: w.fatal ? 'error' : !w.alive ? 'dead' : !w.primed ? 'starting' : w.busy ? 'busy' : 'warm',
    }));
    const lane = (role) => {
      const xs = ws.filter((w) => w.role === role);
      if (!this.running) return 'off';
      if (this.authError) return 'error';
      if (!xs.length || xs.every((w) => w.state === 'dead' || w.state === 'error')) return 'error';
      if (xs.some((w) => w.state === 'warm')) return 'warm';
      if (xs.some((w) => w.state === 'busy')) return 'busy';
      return 'starting';
    };
    return { running: this.running, fast: lane('fast'), deep: lane('deep'), gate: this.cfg.auto.gate ? lane('gate') : 'off', workers: ws, digest: this.digest || null, auth: this.authError };
  }

  emitStatus() {
    clearTimeout(this._st);
    this._st = setTimeout(() => this.bus.emit('status', { llm: this.status() }), 50);
  }
}
