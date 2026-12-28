import fs from 'node:fs';
import path from 'node:path';
import { Bus } from './bus.js';
import { CaptureHub } from './ingest.js';
import { TurnAssembler } from './turns.js';
import { Llm } from './llm.js';
import { Meeting } from './meeting.js';
import { EchoText } from './echotext.js';
import { analyzeRecent, endsAsk, Deduper, similar, nameVotes, hesitant } from './detect.js';
import { loadButtons, render, readPrompt, profileVars, notePrefix } from './prompts.js';
import { log, ensureDir, normalizeLocale } from './util.js';
import { Vocab, writeVocab } from './vocab.js';
import { Speakers, splitFinal } from './speakers.js';
import { VoiceDb } from './voices.js';
import { parseOffset } from './meeting.js';
import { postCommand, runPost, namePostClusters, postLines, postTimeline } from './postcall.js';

// Answer format (cfg.answerStyle), added to the auto answer and the "Answer"
// button. "script" is the system prompt's own format (nothing added).
const STYLE = {
  script: '',
  bullets: 'Format for this answer: instead of sentences to read out, give 2 to 4 short `- ` bullets with the key points the user should make (each under 12 words), then the note line if useful.',
  both: 'Format for this answer: first 1 or 2 short sentences the user can say out loud, then 2 or 3 short `- ` bullets with supporting points, then the note line if useful.',
};
const parts = (t) => (t.parts && t.parts.length ? t.parts : [{ t0: t.t0, t1: t.t1, text: t.text }]);

const WARN_TEXT = {
  them_silent: {
    level: 'warn',
    text: "Can't hear the other side (no system audio since the capture started).",
    fix: 'System Settings › Privacy & Security › Screen & System Audio Recording › turn on Earpiece under "System Audio Recording Only". Then reopen the app.',
    pane: 'screen',
  },
  mic_denied: {
    level: 'error',
    text: 'No microphone access: your voice is not being transcribed.',
    fix: 'System Settings › Privacy & Security › Microphone › turn on Earpiece. Then reopen the app.',
    pane: 'mic',
  },
  disconnected: {
    level: 'warn',
    text: 'The capture dropped mid-call. The meeting stays open and picks up again when the app reconnects.',
    fix: "If it doesn't come back in a few seconds, run earpiece start in a terminal.",
  },
  error: { level: 'error', text: 'Capture error.', fix: 'See earpiece logs.' },
};

// The app's them_silent message says how long it waited ("... in 30 s ...",
// its --silent-window): the warning quotes that, not a number of its own.
export function silenceText(message) {
  const sec = /\bin (\d+(?:\.\d+)?) ?s\b/.exec(String(message || ''))?.[1];
  return sec ? `Can't hear the other side (system audio has been silent for ${Math.round(Number(sec))} s).` : WARN_TEXT.them_silent.text;
}

// A fix, from the capture app (audio vocabulary check) or the server's
// corrector, stored as {from, to, term?, via}.
const normFix = (f) => (f && typeof f === 'object' ? { from: f.from ?? '', to: f.to ?? '', ...(f.term ? { term: f.term } : {}), via: f.via || 'capture' } : null);
const first = (s) => String(s || '').trim().split(/\s+/)[0] || '';

export class Copilot {
  constructor(cfg) {
    this.cfg = cfg;
    this.bus = new Bus();
    this.hub = new CaptureHub({ host: cfg.host, port: cfg.ingestPort });
    this.turns = new TurnAssembler(cfg.turns);
    // Second echo barrier (text), see echotext.js.
    this.echoText = new EchoText(cfg.echoText || {}, { partial: () => this.turns.partials.them?.text || '', speed: () => this.hub.session?.speed || 1 });
    this.userOverride = null; // a replay can play a fictional user (see onMessage 'hello')
    this.vocab = new Vocab(cfg, { me: () => this.user() });
    try { this.vocab.load(); } catch (e) { log(`[vocab] ${cfg.vocab.source} is invalid (${e.message}): base list only until it is fixed`); }
    this.names = this.vocab.names();
    this.vocabStats = { n: 0, ms: 0, maxMs: 0, fixes: 0 };
    this.llm = new Llm(cfg, this.bus, this.vocab);
    this.dedupe = new Deduper({ windowMs: cfg.auto.dedupeWindowMs, threshold: cfg.auto.dedupeJaccard });
    this.meeting = null;
    this.autoMode = cfg.auto.mode;
    this.locale = cfg.locale;
    this.chips = [];
    this.lastQuestion = '';
    this.lastAutoAt = 0;
    this.lastChipsAt = 0;
    this.turnsSinceChips = 0;
    this.lastMeTurnAt = 0;
    this.lastMeLongAt = 0;
    this.pendingAuto = null;
    this.spec = null;        // speculative auto answer in flight (see onThemFinal)
    this.specFires = [];     // when speculation fired (rate cap)
    this.themLoudAt = 0;     // last "them" level above speech (performance.now())
    this.themLevels = [];    // recent "them" levels with their window end time {t, rms}
    this.live = { me: '', them: '' };
    // Who spoke inside "them", the voice bank, the stuck-user trigger.
    this.speakers = new Speakers();
    this.voices = new VoiceDb({ file: cfg.voices.path, guardRoot: cfg.notes.root });
    this.lastAsk = null;     // last "them" candidate question {question, at, answered}
    this.meShort = [];       // the user's short/hesitant finals since that question
    this.stuckTimer = null;
    this.recheck = null;     // a candidate that arrived while an auto answer was running
    this.lastManualAt = 0;   // last button click (an auto card never lands on top of it right away)
    this.lastRecog = null;   // recognizer list last written (vocab_reload only when it changes)
    this.capture = { connected: false, source: null, mode: null, streams: [], levels: { me: 0, them: 0 }, warnings: {}, info: null };
    this.lastMeeting = null;

    this.hub.on('connect', (s) => this.onConnect(s));
    this.hub.on('message', (m, s) => this.onMessage(m, s));
    this.hub.on('disconnect', (s, info) => this.onDisconnect(s, info));
    this.hub.on('bad', (s, info) => this.bus.emit('status', { notice: { level: 'warn', text: `Capture line ${info.line} ignored (${info.why}).`, at: Date.now() } }));
    this.turns.on('turn', (t) => this.onTurn(t));
    this.turns.on('final', (f) => { if (f.speaker === 'them') this.onThemFinal(f); else this.onMeFinal(f); });
    this.turns.on('partial', (p) => {
      if (p.speaker === 'them' && this.spec && !this.spec.closed && p.text && p.seg > this.spec.seg) this.spec.continued = true;
      if (p.speaker === 'me' && p.text) this.cancelStuck(); // the user is talking again
    });
    this.turns.on('live', ({ speaker, text }) => { this.live[speaker] = text; this.bus.emit('transcript.partial', { speaker, text }); });
    this.llm.on('card', (c) => this.meeting?.addCard(c));
    // Hot reload: the corrector and the names switch at once; the workers get
    // the changed lines on their next request (Llm.vocabDelta).
    this.vocab.on('change', ({ version, why }) => {
      this.updateNames();
      this.vocabReloadCapture();
      if (!this.meeting) return;
      this.meeting.jsonl({ type: 'vocab', version, why, terms: this.vocab.active().length });
      this.bus.emit('status', { vocab: this.vocab.summary(), notice: { level: 'info', text: `Vocabulary updated (${this.vocab.active().length} terms).`, at: Date.now() } });
    });
    this.vocab.on('problem', ({ message }) => this.llm.notice(message, 'warn'));
    this.llm.on('chips', (items) => this.addChips(items));
    // An auto answer ended (or was discarded): a candidate that came in meanwhile gets its turn now.
    this.llm.on('autoEnd', () => this.runRecheck());
  }

  // The user's name (profile.name, or the fictional user of a replay); '' = unknown.
  user() { return this.userOverride ?? this.cfg.profile?.name ?? ''; }

  // Names the question detector knows: the user's, and everyone else's from
  // the vocabulary plus this meeting's participants (first names).
  updateNames() {
    const n = this.vocab.names(this.user());
    const extra = (this.meeting?.participants || []).map((p) => first(p).toLowerCase()).filter((w) => /^[\p{L}'’-]{2,}$/u.test(w) && !n.me.includes(w));
    this.names = { me: n.me, others: [...new Set([...n.others, ...extra])] };
    return this.names;
  }

  // The recognizer list changed on a hot reload: rewrite vocab.txt and tell
  // a live capture to re-read it.
  vocabReloadCapture() {
    const s = this.hub.session;
    if (!s || !s.alive || s.source !== 'tcp') return false;
    const terms = this.vocab.recognizerLines();
    const k = terms.join('\n');
    if (k === this.lastRecog) return false;
    writeVocab(this.cfg, this.vocab);
    this.lastRecog = k;
    this.hub.send({ type: 'vocab_reload' });
    log(`[vocab] recognizer list rewritten (${terms.length} terms): vocab_reload sent to the capture`);
    return true;
  }

  buttons() { return loadButtons(this.cfg.paths.buttons); }

  // ---------------- meeting ----------------

  // record: true records this meeting's audio even when record.enabled is off
  // (`earpiece start --record`).
  startMeeting({ title, agenda, participants, source = 'manual', outputDir, type, user, record } = {}) {
    if (this.meeting) return { error: 'A meeting is already open.', status: 409, meeting: this.meetingInfo() };
    if (this.recoverable) {
      // `earpiece start` after a crash: same (or no) title continues the call.
      if (source !== 'replay' && (!title || String(title).trim() === this.recoverable.title)) return this.resumeMeeting(this.hub.session);
      this.closeRecoverable('another meeting started');
    }
    this.userOverride = source === 'replay' && typeof user === 'string' && user.trim() ? user.replace(/\s+/g, ' ').trim().slice(0, 60) : null;
    try { this.vocab.load(); } catch (e) { log(`[vocab] ${e.message}: kept the previous vocabulary`); }
    // Participants: resolved to the vocabulary's people when they match.
    const people = this.resolvePeople(participants);
    const m = new Meeting({
      title, participants: people, type, source, locale: this.locale, timezone: this.cfg.timezone, stateDir: this.cfg.stateDir,
      outputDir: outputDir || this.cfg.outputDir, user: this.user(),
    }).open();
    m.recordAudio = !!this.cfg.record.enabled || record === true;
    // Keep the invite description in memory only. The transcript retains
    // the usual title and participant fields, including on crash recovery.
    if (typeof agenda === 'string') m.agenda = agenda.slice(0, 1500);
    this.meeting = m;
    this.vocab.setParticipants(m.participants || []);
    this.updateNames();
    this.vocabStats = { n: 0, ms: 0, maxMs: 0, fixes: 0 };
    writeVocab(this.cfg, this.vocab); // the app re-reads it on set_locale; the launcher passes it at launch
    this.lastRecog = this.vocab.recognizerLines().join('\n');
    this.resetAutoState();
    this.turns.reset();
    this.echoText.reset();
    this.dedupe.clear();
    this.chips = []; this.lastQuestion = ''; this.lastAutoAt = 0; this.lastChipsAt = Date.now(); this.turnsSinceChips = 0;
    this.pendingAuto = null;
    this.dropSpec('new meeting'); this.specFires = []; this.themLevels = [];
    const s = this.hub.session;
    if (s && s.alive) s.meetingOffset = (s.originPerf ?? performance.now()) - m.startPerf;
    log(`[meeting] open: "${m.title}" -> ${m.mdPath}${m.participants ? ` (with ${m.participants.join(', ')})` : ''}`);
    this.llm.start(m, this.llmCtx());
    if (s && s.alive && s.hello) this.maybeRecord(s);
    this.bus.emit('meeting', this.meetingInfo());
    this.bus.emit('chips', { items: [] });
    return { ok: true, meeting: this.meetingInfo() };
  }

  async stopMeeting({ recap = true, timeoutMs, stopCapture = true, reason = 'stop' } = {}) {
    if (this.stopping) return this.stopping;
    if (!this.meeting) return { error: 'No meeting is open.', status: 409 };
    const m = this.meeting;
    this.stopping = (async () => {
      log(`[meeting] closing (${reason})`);
      this.bus.emit('meeting', { ...this.meetingInfo(), closing: true });
      // Ask the app to stop first: it finalizes the sentence being spoken and
      // sends it before `bye`. Closing the files first would drop that sentence.
      const s = this.hub.session;
      if (stopCapture && s && s.alive && s.source === 'tcp') {
        await new Promise((resolve) => {
          const done = () => { clearTimeout(t); this.hub.off('disconnect', done); resolve(); };
          const t = setTimeout(done, 2000);
          this.hub.on('disconnect', done);
          this.hub.send({ type: 'stop' });
        });
      }
      this.echoText.flush();
      this.turns.flushAll('stop');
      clearTimeout(this.pendingAuto?.timer); this.pendingAuto = null;
      this.dropSpec('meeting ended');
      this.cancelStuck(); this.recheck = null;
      const vocabEnd = this.vocabAtStop(m);
      // The post-call pass runs (a child process) while the recap is written.
      const postP = this.postPass(m, timeoutMs ? Math.min(timeoutMs, this.cfg.post.timeoutMs) : undefined).catch((e) => { log(`[post-call] error: ${e.message}`); return null; });
      let text = null; let note = null;
      if (recap && m.turns.length) {
        text = await this.llm.finalRecap(timeoutMs ?? this.cfg.llm.recapTimeoutMs).catch((e) => { log(`[recap] error: ${e.message}`); return null; });
        if (!text) note = 'Final recap not generated (the AI did not answer in time).';
      } else note = m.turns.length ? 'Final recap not generated: the server was shut down.' : 'Nothing was transcribed.';
      await this.llm.stop().catch((e) => log(`[llm] stop failed: ${e.message}`));
      const post = await postP;
      try { this.rewriteTranscript(m, post); } catch (e) { log(`[meeting] could not rewrite the .md (${e.message}): the live one stays`); }
      m.close(text, note);
      if (stopCapture) this.hub.send({ type: 'stop' });
      this.meeting = null;
      this.userOverride = null;
      this.updateNames();
      this.lastMeeting = { title: m.title, mdPath: m.mdPath, jsonlPath: m.jsonlPath, turns: m.turns.length, cards: m.cards.length, recap: text, vocab: vocabEnd, speakers: this.speakers.list().map(({ spk, label, who, src }) => ({ spk, label, who, src })), post: !!post };
      log(`[meeting] closed: ${m.mdPath} (${m.turns.length} turns, ${m.cards.length} cards)`);
      this.bus.emit('meeting', this.meetingInfo());
      return { ok: true, ...this.lastMeeting };
    })();
    try { return await this.stopping; } finally { this.stopping = null; }
  }

  // ---------------- resume after a server crash ----------------

  // index.js hands over a meeting the previous server left open. If a capture
  // connects (or `earpiece start` runs) within `windowMs`, the same files go on.
  setRecoverable(p, windowMs) {
    this.recoverable = p;
    log(`[meeting] "${p.title}" was open when the server went down (${Math.round(p.ageMs / 1000)} s ago): it continues if the capture comes back within ${Math.round(windowMs / 60000)} min`);
    this.recoverTimer = setTimeout(() => this.closeRecoverable('the capture did not come back'), Math.max(0, windowMs - p.ageMs));
    this.recoverTimer.unref?.();
  }

  closeRecoverable(why) {
    if (!this.recoverable) return;
    clearTimeout(this.recoverTimer);
    this.recoverable = null;
    const md = Meeting.recover(this.cfg.stateDir);
    if (md) log(`[meeting] not resumed (${why}): closed ${md}`);
  }

  resumeMeeting(s) {
    const p = this.recoverable;
    clearTimeout(this.recoverTimer);
    this.recoverable = null;
    const m = Meeting.resume(p, { timezone: this.cfg.timezone, stateDir: this.cfg.stateDir, user: this.user() });
    m.recordAudio = !!this.cfg.record.enabled || !!m.rec; // a meeting that was recording keeps its recording
    this.meeting = m;
    writeVocab(this.cfg, this.vocab);
    this.turns.reset();
    this.echoText.reset();
    this.dedupe.clear();
    this.chips = []; this.lastQuestion = ''; this.lastAutoAt = 0; this.lastChipsAt = Date.now(); this.turnsSinceChips = 0;
    this.pendingAuto = null;
    this.dropSpec(null); this.specFires = []; this.themLevels = [];
    if (s && s.alive) {
      s.autoStarted = p.source === 'capture';
      s.meetingOffset = (s.originPerf ?? performance.now()) - m.startPerf;
      s.alignOnFirstFinal = true; // the app's clock may have kept running: align on its first final
    }
    log(`[meeting] resumed after a server crash: "${m.title}" -> ${m.mdPath} (${m.turns.length} turns before)`);
    this.resetAutoState();
    this.vocab.setParticipants(m.participants || []);
    this.updateNames();
    for (const n of m.speakerNames || []) { const c = this.speakers.cluster(n.spk); c.who = n.who; c.src = n.src; }
    this.llm.start(m, this.llmCtx(), { resumed: true });
    this.llm.notice(`Meeting resumed after a server crash (down for ~${m.recovered.downSec} s). Same file: ${path.basename(m.mdPath)}`, 'warn');
    this.bus.emit('meeting', this.meetingInfo());
    this.bus.emit('chips', { items: [] });
    return { ok: true, resumed: true, meeting: this.meetingInfo() };
  }

  // Speakers, the stuck-user trigger, the recheck queue and the manual hold.
  resetAutoState() {
    this.speakers.reset();
    this.lastAsk = null; this.meShort = []; this.cancelStuck();
    this.recheck = null; this.lastManualAt = 0;
  }

  // What the workers need from the copilot: live text, labels, locale, clock.
  llmCtx() {
    return {
      liveText: (sp) => this.turns.liveText(sp),
      liveLabel: (sp) => (sp === 'me' ? 'Me' : this.speakers.display(this.turns.open.them?.spk)),
      label: (t) => (t.speaker === 'me' ? 'Me' : this.speakers.display(t.spk)),
      speakerChanges: () => this.speakers.changes,
      speakerVersion: () => this.speakers.version,
      participants: () => this.meeting?.participants || [],
      user: () => this.user(),
      locale: () => this.locale,
      nowSec: () => this.nowSec(),
    };
  }

  // "Maya, Diego" -> vocabulary people ("Maya Chen", "Diego Ramos") when
  // one first name or full name matches; unknown names stay as typed.
  resolvePeople(participants) {
    const list = Array.isArray(participants) ? participants : participants == null ? [] : String(participants).split(/[,;\n]/);
    const people = this.vocab.active().filter((t) => t.kind === 'person');
    const out = [];
    for (const raw of list) {
      const n = String(raw).replace(/\s+/g, ' ').trim();
      if (!n || n.length > 60) continue;
      const k = n.toLowerCase();
      const hit = people.find((t) => t.term.toLowerCase() === k) || people.find((t) => first(t.term).toLowerCase() === k || t.spoken.some((f) => f.toLowerCase() === k));
      out.push(hit ? hit.term : n);
    }
    return out.length ? [...new Set(out)].slice(0, 20) : null;
  }

  // Meeting clock in transcript time (replays at speed N run N times faster).
  nowSec() {
    const m = this.meeting; if (!m) return 0;
    const s = this.hub.session;
    if (s && s.alive && s.meetingOffset != null && s.originPerf != null) {
      return Math.max(0, s.meetingOffset / 1000 + ((performance.now() - s.originPerf) / 1000) * (s.speed || 1));
    }
    return m.elapsedSec();
  }

  meetingInfo() {
    const m = this.meeting;
    if (!m) return { open: false, last: this.lastMeeting };
    return { open: true, id: m.id, title: m.title, startedAt: m.startedAt.toISOString(), elapsedSec: m.elapsedSec(), mdPath: m.mdPath, source: m.source, turns: m.turns.length, recovered: m.recovered || null, participants: m.participants || null, recording: !!m.rec, recordAudio: !!m.recordAudio, user: this.user() || null };
  }

  // ---------------- capture ----------------

  onConnect(s) {
    Object.assign(this.capture, { connected: true, source: s.source, mode: null, streams: [], levels: { me: 0, them: 0 } });
    delete this.capture.warnings.disconnected;
    s.originPerf = performance.now();
    this.turns.setSpeed(s.speed || 1);
    if (s.source === 'replay' && !s.title) s.title = `Replay ${path.basename(s.file, '.jsonl')}`;
    this.emitCapture();
  }

  onMessage(m, s) {
    switch (m.type) {
      case 'hello': {
        s.hello = m; s.originPerf = performance.now();
        Object.assign(this.capture, { mode: m.mode || null, streams: m.streams || [], features: Array.isArray(m.features) ? m.features : [] });
        if (m.locale !== undefined) {
          const locale = normalizeLocale(m.locale);
          if (locale) this.locale = locale;
          else log(`[capture] hello with an invalid locale ${JSON.stringify(m.locale).slice(0, 40)}: keeping ${this.locale}`);
        }
        // A replay file may set the scene: its title, who is in it, and the
        // fictional user it plays (the demo). Ignored from a live capture.
        if (s.source === 'replay') {
          if (typeof m.title === 'string' && m.title.trim()) s.title = m.title.trim().slice(0, 80);
          if (m.participants && !s.participants) s.participants = m.participants;
          if (typeof m.user === 'string') s.user = m.user;
        }
        const helloPerf = s.originPerf;
        const prev = this.lastCapture; this.lastCapture = null;
        if (!this.meeting && this.recoverable && s.source === 'tcp') {
          this.resumeMeeting(s);
        } else if (!this.meeting) {
          // The meeting this capture opened closes when the capture ends,
          // even if part of the start failed (the AI, a file) after it opened.
          try {
            this.startMeeting({ title: s.title || 'Call', participants: s.participants, user: s.user, source: s.source === 'replay' ? 'replay' : 'capture', outputDir: s.source === 'replay' ? this.cfg.replayOutputDir : undefined });
          } catch (e) { log(`[meeting] start failed: ${e.stack || e.message}`); }
          if (this.meeting) s.autoStarted = true;
        } else if (prev && s.source === 'tcp' && Date.now() - prev.at < 35000) {
          // Reconnect of the same app after a drop: its clock (t0/t1) kept
          // running, so keep the old offset. The first final tells if the
          // clock restarted after all (a new app process), see 'final'.
          Object.assign(s, { meetingOffset: prev.offset, originPerf: prev.originPerf, autoStarted: prev.autoStarted, clockCheck: { lastT1: prev.lastT1, helloPerf, prevSess: prev.sessId } });
        } else s.meetingOffset = s.originPerf - this.meeting.startPerf;
        this.maybeRecord(s);
        this.emitCapture();
        break;
      }
      case 'spk':
        if (!this.meeting) return;
        this.onSpk(m);
        break;
      case 'voice':
        if (!this.meeting) return;
        this.onVoice(m);
        break;
      case 'partial':
        if (!this.meeting) return;
        this.turns.partial(this.fixText(m));
        if (m.speaker === 'them') this.echoText.pump(); // a growing partial may now hold a waiting echo
        break;
      case 'final':
        if (!this.meeting) return this.dropNoMeeting();
        if (s.clockCheck) {
          const restarted = typeof m.t0 === 'number' && m.t0 < s.clockCheck.lastT1 - 1;
          if (restarted) { s.originPerf = s.clockCheck.helloPerf; s.meetingOffset = s.originPerf - this.meeting.startPerf; }
          // Same app process (clock kept running): its turns share the recording's clock (post-call pass).
          else if (this.meeting.rec?.sessions?.includes(s.clockCheck.prevSess)) this.meeting.rec.sessions.push(s.id);
          s.clockCheck = null;
        }
        if (s.alignOnFirstFinal && typeof m.t1 === 'number') {
          // Resumed after a crash: map this final to "about now" in meeting time,
          // never before the last turn written before the crash.
          s.alignOnFirstFinal = false;
          const speed = s.speed || 1;
          const lastAt = this.meeting.turns.at(-1)?.at ?? 0;
          const offSec = Math.max(this.meeting.elapsedSec() - m.t1 - 1, lastAt - (m.t0 ?? m.t1));
          s.meetingOffset = offSec * 1000;
          s.originPerf = performance.now() - ((m.t1 + 1) * 1000) / speed;
        }
        if (typeof m.t1 === 'number') s.lastT1 = m.t1;
        if (m.speaker === 'them' && this.capture.warnings.them_silent && m.text) { delete this.capture.warnings.them_silent; this.emitCapture(); }
        for (const part of this.splitThem(m)) {
          const fm = this.fixText(part, true);
          if (fm.spk) fm.who = this.speakers.display(fm.spk);
          if (fm.speaker === 'me') { this.echoText.onMe(fm, (x) => this.acceptFinal(x), (x, r) => this.dropEcho(x, r)); continue; }
          this.acceptFinal(fm);
          this.echoText.onThem(fm);
        }
        break;
      case 'level': {
        this.capture.levels[m.speaker] = Number(m.rms) || 0;
        if (m.speaker === 'them') {
          if (m.rms >= this.specCfg().quietRms) this.themLoudAt = performance.now();
          // With the window end time (capture clock), quiet can be judged
          // against the end of the question itself: see quietAfter().
          if (typeof m.t === 'number') { this.themLevels.push({ t: m.t, rms: Number(m.rms) || 0 }); if (this.themLevels.length > 12) this.themLevels.shift(); }
        }
        if (m.speaker === 'them' && this.capture.warnings.them_silent && m.rms > 0.003) { delete this.capture.warnings.them_silent; this.emitCapture(); }
        const now = Date.now();
        if (now - (this.lastLevelEmit || 0) > 200) { this.lastLevelEmit = now; this.bus.emit('status', { levels: this.capture.levels }); }
        break;
      }
      case 'status': this.onCaptureStatus(m); break;
      default: break;
    }
  }

  acceptFinal(fm) {
    if (!this.meeting) return;
    this.meeting.final(fm);
    this.turns.final(fm);
  }

  // A "me" final that repeats what "them" was saying at that moment: the
  // loudspeaker leaking into the mic. It never becomes a turn; the .jsonl keeps it.
  dropEcho(fm, ratio) {
    if (!this.meeting) return;
    log(`[echo] mic final dropped as echo (${Math.round(ratio * 100)}% of its words were said by "them"): "${fm.text.slice(0, 80)}"`);
    this.meeting.jsonl({ type: 'echo_text', seg: fm.seg, t0: fm.t0, t1: fm.t1, text: fm.text, overlap: Math.round(ratio * 100) / 100 });
    this.turns.final({ ...fm, text: '' }); // clears the live "me" partial
  }

  // Post-recognition correction (correct.js): the .md, the detection and the
  // AI all get the fixed text; the .jsonl final keeps `raw` and `fixes`.
  // A capture that already checked the vocabulary in the audio sends `raw`
  // (the recognizer's text) and its own `fixes`; ours are added.
  fixText(m0, isFinal = false) {
    const capFixes = Array.isArray(m0.fixes) ? m0.fixes.map(normFix).filter(Boolean) : null;
    const m = capFixes ? { ...m0, fixes: capFixes } : m0;
    if (!m.text) return m;
    let r;
    const t0 = performance.now();
    try { r = this.vocab.correct(m.text, { prev: this.turns.liveText(m.speaker) }); } catch (e) { log('[vocab] correction failed:', e.message); return m; }
    if (isFinal) {
      const ms = performance.now() - t0;
      const st = this.vocabStats; st.n++; st.ms += ms; st.maxMs = Math.max(st.maxMs, ms); st.fixes += r.fixes.length;
      if (r.fixes.length) log(`[vocab] ${r.fixes.map((f) => `"${f.from}" -> "${f.to}" (${f.via})`).join(', ')}`);
    }
    if (!r.fixes.length) return m;
    return { ...m, raw: m.raw ?? m.text, text: r.text, fixes: [...(capFixes || []), ...r.fixes] };
  }

  // ---------------- speakers ----------------

  // A "them" final, split at a speaker change when it has word times; each
  // piece carries its speaker. Without any spk event: the final as it came.
  splitThem(m) {
    if (m.speaker !== 'them' || !m.text || !this.speakers.active) return [m];
    const ps = splitFinal(m, this.speakers.timeline, { minSec: this.cfg.turns.splitMinSec ?? 1, minWords: this.cfg.turns.splitMinWords ?? 3 });
    if (ps.length === 1) return [{ ...m, spk: ps[0].spk || undefined }];
    log(`[speakers] final ${m.seg} split in ${ps.length} (${ps.map((p) => p.spk).join(' -> ')})`);
    // The capture's own fixes stay with the piece that holds the fixed word.
    return ps.map((p, i) => {
      const fixes = Array.isArray(m.fixes) ? m.fixes.filter((f) => f && typeof f.to === 'string' && p.text.includes(f.to)) : [];
      return { type: 'final', speaker: 'them', seg: m.seg, t0: p.t0, t1: p.t1, text: p.text, words: p.words, spk: p.spk || undefined, part: i, ...(fixes.length ? { fixes } : {}) };
    });
  }

  onSpk(m) {
    const { seg, isNew } = this.speakers.segment(m);
    this.meeting.jsonl({ type: 'spk', t0: seg.t0, t1: seg.t1, spk: seg.spk, conf: m.conf ?? null, src: seg.src });
    if (isNew) { log(`[speakers] new speaker ${seg.spk} (${this.speakers.display(seg.spk)})`); this.emitSpeakers(); }
    // A label may arrive after its final: the open turn and the recent closed ones.
    const label = (a, b) => this.speakers.timeline.labelAt(a, b)?.spk ?? null;
    const opts = { minSec: this.cfg.turns.splitMinSec ?? 1, minWords: this.cfg.turns.splitMinWords ?? 3 };
    this.turns.relabel(label, (p) => splitFinal(p, this.speakers.timeline, opts));
    this.relabelClosed();
  }

  relabelClosed() {
    const m = this.meeting; const span = this.cfg.speakers.relabelSec ?? 60;
    const lastT1 = m.turns.reduce((x, t) => (typeof t.t1 === 'number' ? Math.max(x, t.t1) : x), 0);
    for (let i = m.turns.length - 1; i >= 0 && i >= m.turns.length - 20; i--) {
      const t = m.turns[i];
      if (t.speaker !== 'them' || typeof t.t0 !== 'number' || t.t1 < lastT1 - span) continue;
      const l = this.speakers.timeline.labelAt(t.t0, t.t1);
      if (!l || l.spk === t.spk) continue;
      m.relabel(t, l.spk, this.speakers.display(l.spk));
      log(`[speakers] turn ${t.idx} relabeled: ${t.who}`);
      this.bus.emit('transcript.turn', { ...t, update: true });
    }
  }

  onVoice(m) {
    const c = this.speakers.cluster(m.spk);
    c.emb = m.emb; c.voiceDur = +Number(m.dur).toFixed(1); c.model = m.model || null;
    const V = this.cfg.voices;
    let d = { accepted: false, best: null, sim: null, margin: null };
    let learned = null;
    if (c.src === 'click') learned = this.learnVoice(c);
    else {
      d = this.voices.decide(m.emb, c.model, { minSim: V.minSim, minMargin: V.minMargin });
      if (d.accepted && this.isMe(d.best)) d = { ...d, accepted: false, refused: 'user' };
      if (d.accepted && (c.who !== d.best || c.src !== 'voice')) {
        this.speakers.setName(m.spk, d.best, 'voice', { sim: d.sim, margin: d.margin });
        log(`[speakers] ${m.spk} recognized by voice: ${d.best} (sim ${d.sim}, margin ${d.margin})`);
        this.meeting.jsonl({ type: 'speaker_name', spk: m.spk, who: d.best, src: 'voice', sim: d.sim, margin: d.margin });
        this.namesChanged();
      }
    }
    this.meeting.jsonl({ type: 'voice', spk: m.spk, dur: c.voiceDur, model: c.model, who: c.who, src: c.src, sim: d.sim, margin: d.margin, accepted: !!d.accepted, ...(learned ? { learned: true } : {}) });
    this.emitSpeakers();
  }

  // Is this name the user (full name or first name)?
  isMe(who) {
    const me = this.user().toLowerCase();
    const k = String(who || '').trim().toLowerCase();
    return !!k && !!me && (k === me || first(k) === first(me));
  }

  // Learn only from a name confirmed by a click and from enough speech.
  learnVoice(c) {
    if (!c.emb || c.src !== 'click' || !c.who || c.noLearn || this.isMe(c.who)) return null;
    if (c.voiceDur < (this.cfg.voices.minLearnSec ?? 3)) return null;
    if (this.meeting?.source === 'replay' && !this.cfg.voices.learnInReplay) return null;
    try {
      const key = `${this.meeting.id}:${c.spk}`;
      this.voices.unlearn(key, c.who);
      const r = this.voices.learn(c.who, c.emb, c.voiceDur, { model: c.model, sampleKey: key });
      log(`[voices] ${c.who}: voice saved (${r.seconds} s in ${r.samples} samples)`);
      return r;
    } catch (e) { log(`[voices] not learned: ${e.message}`); this.llm.notice(`Voice bank: ${e.message}`, 'warn'); return null; }
  }

  // POST /api/speaker/name {spk, who}: the user says who this voice is. Empty who clears it.
  nameSpeaker({ spk, who } = {}) {
    if (!this.meeting) return { error: 'No meeting is open.', status: 409 };
    if (typeof spk !== 'string' || !this.speakers.clusters.has(spk)) return { error: 'unknown speaker', status: 404 };
    const name = String(who ?? '').replace(/\s+/g, ' ').trim();
    if (name.length > 60 || (name && !/^[\p{L}][\p{L}'’. -]*$/u.test(name))) return { error: 'invalid name', status: 400 };
    if (name && this.isMe(name)) return { error: 'That is you: your voice comes from the microphone ("Me"), never from the other side.', status: 400 };
    const c = this.speakers.cluster(spk);
    const key = `${this.meeting.id}:${spk}`;
    if (!name) {
      this.speakers.setName(spk, null, null);
      try { this.voices.unlearn(key); } catch {}
    } else {
      // A name from the vocabulary keeps its full form ("Maya" -> "Maya Chen").
      const full = this.resolvePeople([name])?.[0] || name;
      this.speakers.setName(spk, full, 'click', { sim: null, margin: null, noLearn: false });
    }
    this.meeting.jsonl({ type: 'speaker_name', spk, who: c.who, src: c.src || null });
    const learned = name ? this.learnVoice(c) : null;
    log(`[speakers] ${spk} named by click: ${c.who || '(no name)'}${learned ? ` (voice: ${learned.seconds} s)` : c.emb ? '' : ' (no voice yet: learns it when it arrives)'}`);
    this.namesChanged();
    this.emitSpeakers();
    return { ok: true, speaker: this.speakers.list().find((x) => x.spk === spk), learned: !!learned };
  }

  // POST /api/voices/forget {who}: delete a person's voice. Names given by
  // voice in this meeting go; a name given by click stays, without learning.
  forgetVoice({ who } = {}) {
    const name = String(who ?? '').trim();
    if (!name || name.length > 60) return { error: 'who is required', status: 400 };
    let removed = false;
    try { removed = this.voices.forget(name); } catch (e) { return { error: e.message, status: 500 }; }
    const fn = first(name).toLowerCase();
    for (const c of this.speakers.clusters.values()) {
      if (!c.who || first(c.who).toLowerCase() !== fn) continue;
      if (c.src === 'voice') this.speakers.setName(c.spk, null, null);
      else c.noLearn = true;
    }
    if (this.meeting) { this.meeting.jsonl({ type: 'voice_forget', who: name, removed }); this.namesChanged(); }
    this.emitSpeakers();
    log(`[voices] forget ${name}: ${removed ? 'deleted' : 'was not in the bank'}`);
    return { ok: true, removed };
  }

  // Names changed: past turns get the new label in the panel (it recomputes
  // from the cluster names); workers get a "Speaker update" on their next request.
  namesChanged() {
    const m = this.meeting; if (!m) return;
    for (const t of m.turns) if (t.spk) t.who = this.speakers.display(t.spk);
  }

  speakersState() {
    const people = this.vocab.active().filter((t) => t.kind === 'person' && !this.isMe(t.term)).map((t) => t.term);
    const inCall = this.meeting?.participants || [];
    const order = [...inCall.filter((p) => !this.isMe(p)), ...people.filter((p) => !inCall.includes(p))];
    let voices = []; try { voices = this.voices.list(); } catch {}
    return { active: this.speakers.active, clusters: this.speakers.list(), people: order, participants: inCall, voices, file: this.cfg.voices.path };
  }

  emitSpeakers() {
    clearTimeout(this._spkEmit);
    this._spkEmit = setTimeout(() => this.bus.emit('speakers', this.speakersState()), 30);
  }

  // Weak name votes from vocatives (only suggestions in the panel, never a name).
  voteNames(t) {
    const S = this.speakers; if (!S.active || !t.spk) return;
    const others = (this.names.others || []).filter((n) => /^\p{Ll}{3,}$/u.test(n));
    const now = typeof t.t1 === 'number' ? t.t1 : 0;
    // Earlier "next speaker" votes: the first other voice after them.
    const exp = this.cfg.speakers.voteExpireSec ?? 90;
    S.pendingNext = S.pendingNext.filter((p) => now - p.at <= exp);
    for (const p of [...S.pendingNext]) if (p.from !== t.spk) { if (S.vote(t.spk, p.name)) log(`[speakers] suggestion: ${S.display(t.spk)} may be ${p.name}`); S.pendingNext.splice(S.pendingNext.indexOf(p), 1); }
    const v = nameVotes(t.text, others);
    const cap = (n) => n.charAt(0).toUpperCase() + n.slice(1);
    if (v.prev.length) {
      const prev = [...this.meeting.turns].reverse().find((x) => x !== t && x.speaker === 'them' && x.spk && x.spk !== t.spk);
      for (const n of v.prev) if (prev && S.vote(prev.spk, cap(n))) log(`[speakers] suggestion: ${S.display(prev.spk)} may be ${cap(n)}`);
    }
    for (const n of v.next) S.pendingNext.push({ name: cap(n), from: t.spk, at: now });
    if (v.prev.length || v.next.length) this.emitSpeakers();
  }

  // ---------------- recording + post-call pass ----------------

  // After the hello of a live capture (never a replay or file mode), once per
  // meeting, when recording is on (record.enabled, or --record for this one).
  maybeRecord(s) {
    const m = this.meeting;
    // EARPIECE_RECORD_FILE=1 (tests): also record a file-mode capture, to exercise the post-call pass end to end.
    const liveLike = s?.hello?.mode === 'live' || (process.env.EARPIECE_RECORD_FILE === '1' && s?.hello?.mode === 'file');
    if (!m || !m.recordAudio || m.rec || !s || s.source !== 'tcp' || !liveLike) return false;
    ensureDir(this.cfg.record.dir);
    try { fs.chmodSync(this.cfg.record.dir, 0o700); } catch {}
    const base = path.join(this.cfg.record.dir, path.basename(m.mdPath, '.md'));
    m.rec = { base, offset: null, sessions: [s.id] };
    m.jsonl({ type: 'record', base });
    this.hub.send({ type: 'record', base });
    log(`[recording] asked the capture to record: ${base}.them.m4a / .me.m4a`);
    return true;
  }

  async postPass(m, timeoutMs) {
    const P = this.cfg.post;
    if (!m.rec || !P.enabled) return null;
    const audio = `${m.rec.base}.them.m4a`;
    if (!fs.existsSync(audio)) { log(`[post-call] no ${audio}: keeping the live .md`); m.jsonl({ type: 'post', ok: false, error: 'no audio' }); return null; }
    if (typeof m.rec.offset !== 'number') { log('[post-call] the capture sent no rec_started (offset): keeping the live .md'); m.jsonl({ type: 'post', ok: false, error: 'no offset' }); return null; }
    const { bin, args } = postCommand(this.cfg, audio);
    log(`[post-call] running ${path.basename(bin)} ${args.join(' ')}`);
    const r = await runPost({ bin, args, timeoutMs: timeoutMs ?? P.timeoutMs });
    if (!r.ok) { log(`[post-call] failed (${r.error}) in ${r.ms} ms: keeping the live .md`); m.jsonl({ type: 'post', ok: false, error: r.error, ms: r.ms }); return null; }
    const tl = postTimeline(r.segs, m.rec.offset);
    const names = namePostClusters({ timeline: tl, live: this.speakers, voices: r.voices, voiceDb: this.voices, rule: { minSim: this.cfg.voices.minSim, minMargin: this.cfg.voices.minMargin }, isMe: (w) => this.isMe(w) });
    for (const sg of r.segs) m.jsonl({ type: 'spk', t0: sg.t0 + m.rec.offset, t1: sg.t1 + m.rec.offset, spk: sg.spk, conf: sg.conf, src: 'post' });
    for (const v of r.voices) m.jsonl({ type: 'voice', spk: v.spk, dur: v.dur, model: v.model, src: 'post', who: names.get(v.spk)?.who || null, sim: names.get(v.spk)?.sim ?? null });
    const summary = [...names.entries()].map(([spk, n]) => ({ spk, label: n.label, who: n.who, src: n.src, from: n.from }));
    m.jsonl({ type: 'post', ok: true, ms: r.ms, segments: r.segs.length, speakers: summary });
    log(`[post-call] ${r.segs.length} segments, ${names.size} speakers in ${r.ms} ms: ${summary.map((x) => `${x.spk}=${x.label}`).join(', ')}`);
    return { timeline: tl, names, sessions: m.rec.sessions || null };
  }

  // The final .md: definitive names, and the post-call speakers when they ran.
  rewriteTranscript(m, post) {
    if (!this.speakers.active && !post) return false;
    const opts = { minSec: this.cfg.turns.splitMinSec ?? 1, minWords: this.cfg.turns.splitMinWords ?? 3 };
    const lines = (t) => {
      if (t.speaker === 'me') return [{ at: t.at, label: 'Me', text: t.text }];
      // Only turns in the recording's clock (a restarted app has another one).
      if (post && (!post.sessions || t.sess == null || post.sessions.includes(t.sess)) && typeof t.t0 === 'number') return postLines(t, post.timeline, post.names, opts);
      return [{ at: t.at, label: t.spk ? this.speakers.display(t.spk) : 'Them', text: t.text }];
    };
    const labels = post ? [...post.names.values()] : this.speakers.list().map((c) => ({ label: c.label, who: c.who }));
    const named = [...new Set(labels.filter((x) => x.who).map((x) => x.who))];
    const unnamed = [...new Set(labels.filter((x) => !x.who).map((x) => x.label))];
    const n = m.rewrite(lines, { named, unnamed });
    log(`[meeting] .md rewritten with the final names (${n} lines${post ? ', post-call pass' : ''})`);
    return true;
  }

  // End of a meeting: correction cost, and new-term candidates for review.
  vocabAtStop(m) {
    const st = this.vocabStats;
    const out = { finals: st.n, fixes: st.fixes, avgMs: st.n ? +(st.ms / st.n).toFixed(3) : 0, maxMs: +st.maxMs.toFixed(3) };
    if (m.source !== 'replay') {
      try { const c = this.vocab.writeCandidates(m); out.candidates = c.candidates.length; out.candidatesFile = c.file; } catch (e) { log('[vocab] candidates:', e.message); }
    }
    log(`[vocab] correction: ${out.fixes} fixes in ${out.finals} finals, avg ${out.avgMs} ms, max ${out.maxMs} ms${out.candidates ? `; ${out.candidates} candidates in ${out.candidatesFile}` : ''}`);
    m.jsonl({ type: 'vocab_stats', ...out });
    return out;
  }

  vocabState() { return { ...this.vocab.summary(), stats: this.vocabStats, last: this.lastMeeting?.vocab || null }; }
  vocabReload() { return this.vocab.reload('api'); }
  vocabFix(b) { return this.vocab.fix(b || {}); }

  dropNoMeeting() {
    const now = Date.now();
    if (now - (this.lastDropLog || 0) > 30000) { this.lastDropLog = now; log('[capture] speech with no meeting open: ignored'); }
  }

  onCaptureStatus(m) {
    const code = m.code || m.level;
    this.meeting?.jsonl({ type: 'status', level: m.level, code: m.code, message: m.message });
    log(`[capture] status ${m.level}/${m.code}: ${m.message || ''}`);
    if (WARN_TEXT[code] && code !== 'disconnected') {
      this.capture.warnings[code] = { code, ...WARN_TEXT[code], ...(code === 'them_silent' ? { text: silenceText(m.message) } : {}), detail: m.message || '' };
    } else if (code === 'ready') {
      this.capture.info = null;
      delete this.capture.warnings.error;
    } else if (code === 'asset_download') {
      this.capture.info = `Downloading the speech model… ${m.message || ''}`.trim();
    } else if (code === 'them_ok') {
      delete this.capture.warnings.them_silent;
    } else if (code === 'mic_fallback') {
      this.bus.emit('status', { notice: { level: 'info', text: 'Microphone: switched to the fallback capture mode.', at: Date.now() } });
    } else if (code === 'tap_rebuilt') {
      this.bus.emit('status', { notice: { level: 'info', text: 'The audio output changed: capture rebuilt.', at: Date.now() } });
    } else if (code === 'rec_started') {
      // The recording's t=0 is capture time `offset`.
      const off = parseOffset(m.message);
      if (this.meeting?.rec) { this.meeting.rec.offset = off; log(`[recording] started (offset ${off} s)`); }
    } else if (code === 'rec_error') {
      if (this.meeting?.rec) this.meeting.rec.error = m.message || 'error';
      this.bus.emit('status', { notice: { level: 'warn', text: `The call recording failed: ${m.message || ''}. The live transcript keeps going.`, at: Date.now() } });
    } else if (code === 'diar_unavailable' || code === 'vocabfix_unavailable') {
      this.bus.emit('status', { notice: { level: 'info', text: code === 'diar_unavailable' ? 'Voice separation unavailable: everyone else shows as "Them".' : 'Vocabulary check in the audio unavailable.', at: Date.now() } });
    } else if (m.level === 'error') {
      this.capture.warnings.error = { code: 'error', ...WARN_TEXT.error, detail: m.message || code };
    }
    this.emitCapture();
  }

  onDisconnect(s, { bye, why }) {
    this.echoText.flush(); this.echoText.reset(); // a new app process restarts the clock
    this.turns.flushAll('disconnect');
    this.lastCapture = !bye && this.meeting && s.source === 'tcp' && s.meetingOffset != null
      ? { offset: s.meetingOffset, originPerf: s.originPerf, lastT1: s.lastT1 ?? 0, autoStarted: s.autoStarted, at: Date.now(), sessId: s.id } : null;
    this.capture.connected = false;
    this.capture.levels = { me: 0, them: 0 };
    // A replay always ends its own meeting; a live capture ends the meeting it
    // opened when it says bye (a drop keeps it open for the reconnect).
    const autoStop = this.meeting && ((s.source === 'replay' && this.meeting.source === 'replay') || (s.autoStarted && (bye || s.source === 'replay')));
    if (!bye && this.meeting && !autoStop) this.capture.warnings.disconnected = { code: 'disconnected', ...WARN_TEXT.disconnected, detail: why };
    this.emitCapture();
    if (autoStop) this.stopMeeting({ stopCapture: false, reason: s.source === 'replay' ? 'replay ended' : 'capture ended (bye)' }).catch((e) => log(`[meeting] close failed: ${e.stack || e.message}`));
  }

  emitCapture() { this.bus.emit('status', { capture: this.capture }); }

  // ---------------- turns and auto mode ----------------

  onTurn(turn) {
    const m = this.meeting; if (!m) return;
    const s = this.hub.session;
    const offset = s?.meetingOffset != null ? s.meetingOffset / 1000 : 0;
    turn.at = Math.max(0, (typeof turn.t0 === 'number' ? turn.t0 : m.elapsedSec()) + offset);
    if (s && s.meetingOffset == null) turn.at = m.elapsedSec();
    // The turn's speaker: the timeline over its whole span (labels that came late included).
    if (turn.speaker === 'them' && this.speakers.active && typeof turn.t0 === 'number') {
      const l = this.speakers.timeline.labelAt(turn.t0, turn.t1);
      if (l) turn.spk = l.spk;
    }
    const label = turn.speaker === 'me' ? 'Me' : this.speakers.display(turn.spk);
    const t = m.addTurn(turn, label);
    Object.defineProperty(t, 'sess', { value: s?.id ?? null, enumerable: false, writable: true });
    this.bus.emit('transcript.turn', t);
    this.turnsSinceChips++;
    if (t.speaker === 'me') this.lastMeTurnAt = performance.now();
    else { this.voteNames(t); this.autoCheck(t, turn.closedAt); }
    this.maybeChips();
  }

  autoPaused() {
    const u = this.llm.usage;
    return u && u.fiveHour != null && u.fiveHour >= this.cfg.auto.pauseAtUtilization;
  }

  // The decision reads the turn's last finals, not the whole turn.
  analyze(t) { return analyzeRecent(parts(t), this.names, this.cfg.auto.window); }

  autoCheck(t, closedAt) {
    const a = this.analyze(t);
    if (this.autoMode === 'off') {
      this.dropSpec('auto off');
      // No automatic answer, but button 1 ("Answer") still needs the question.
      if (a.candidate) { this.prevQuestion = this.lastQuestion; this.lastQuestion = a.question; }
      return;
    }
    if (this.specAtTurnClose(t, a)) return;
    if (!a.candidate) { if (a.score > 0) log(`[auto] ignored (${a.reasons.join(',')}): "${t.text.slice(-70)}"`); return; }
    if (this.dedupe.seen(a.question)) { log(`[auto] repeated: "${a.question.slice(0, 70)}"`); this.noteAsk(a, t, true); return; }
    this.noteAsk(a, t);
    this.prevQuestion = this.lastQuestion;
    this.lastQuestion = a.question;
    if (this.autoPaused()) {
      if (!this.warnedPause) { this.warnedPause = true; this.llm.notice('Plan usage is high: automatic answers are paused. The buttons still work.', 'warn'); }
      return;
    }
    log(`[auto] question (${a.reasons.join(',')}): "${a.question.slice(0, 90)}"`);
    this.scheduleAuto(t, a, closedAt);
  }

  // Min gap after the last auto answer, and a hold after a manual click
  // (an auto card never lands on top of what the user just asked for).
  autoWait() {
    const speed = this.hub.session?.speed || 1; // replays run faster: scale the gap
    const gap = this.lastAutoAt + this.cfg.auto.minGapMs / speed - Date.now();
    const hold = this.lastManualAt + (this.cfg.auto.manualHoldMs ?? 5000) / speed - Date.now();
    return Math.max(gap, hold);
  }

  scheduleAuto(t, a, closedAt, { recheck = false } = {}) {
    const skipGap = !!this.skipGapOnce;
    const wait = skipGap ? 0 : this.autoWait();
    this.skipGapOnce = false;
    if (wait > 0) {
      clearTimeout(this.pendingAuto?.timer);
      const p = { t, a, closedAt, at: recheck ? (this.recheckAskedAt ?? performance.now()) : performance.now(), recheck };
      p.timer = setTimeout(() => {
        if (this.pendingAuto !== p) return;
        this.pendingAuto = null;
        // The user spoke meanwhile: they are answering. A recheck (a question
        // that came while another answer was on screen) survives short replies only.
        if (p.recheck ? this.lastMeLongAt > p.at : this.lastMeTurnAt > p.at) return log('[auto] deferred and dropped: the user already spoke');
        if (this.dedupe.seen(a.question)) return log('[auto] deferred and dropped: already answered');
        this.fireAuto(t, a, performance.now()); // latency is measured from when it actually fires
      }, wait);
      this.pendingAuto = p;
      log(`[auto] deferred ${Math.round(wait)} ms (${this.lastManualAt + (this.cfg.auto.manualHoldMs ?? 5000) > Date.now() ? 'recent click' : 'min gap'})`);
      return;
    }
    this.fireAuto(t, a, closedAt, { skipGap });
  }

  // Is a fast-lane answer streaming (an auto one, hidden or shown, or a manual one)?
  autoBusy() {
    const id = this.llm.active?.fast;
    const c = id && this.llm.cards?.get(id);
    return c && c.status === 'streaming' ? c : null;
  }

  // At most maxPerMinute automatic answers of any kind (speculative, turn close, recheck, stuck).
  rateOk() {
    const c = this.specCfg();
    const speed = this.hub.session?.speed || 1;
    const now = Date.now();
    this.specFires = this.specFires.filter((x) => now - x < 60000 / speed);
    return this.specFires.length < c.maxPerMinute;
  }

  answerTask(question, { auto = false } = {}) {
    const b = this.buttons().find((x) => x.id === 'answer');
    let task = b ? render(b.body, { ...this.promptVars(), question, selection: '', input: '' }) : `Answer this question aimed at the user: ${question}`;
    const style = STYLE[this.cfg.answerStyle] || '';
    if (style) task += `\n\n${style}`;
    if (auto) { try { task += `\n\n${readPrompt(this.cfg.paths.prompts, 'auto-answer.md')}`; } catch {} }
    return task;
  }

  fireAuto(t, a, closedAt, { gate = true, label: cardLabel, skipGap = false } = {}) {
    if (!this.meeting) return;
    // One automatic answer at a time: a question that arrives while another
    // answer streams is rechecked when that one ends.
    // skipGap: the turn ended on a second question right after a shown card;
    // it goes as soon as that card ends, without the min gap.
    const busy = this.autoBusy();
    if (busy && !(busy.auto && similar(busy.question || '', a.question, 0.75))) {
      this.setRecheck(t, a, `answer ${busy.id} streaming`, { skipGap });
      return;
    }
    const b = this.buttons().find((x) => x.id === 'answer');
    const gated = gate && this.cfg.auto.gate && !a.reasons.includes('vocative');
    // Gated answers stream hidden until the gate says YES: a NO never flashes a card.
    const card = this.llm.ask({ lane: 'fast', kind: 'auto', button: 'answer', label: cardLabel || b?.label || 'Answer', task: this.answerTask(a.question, { auto: true }), question: a.question, t0: closedAt, at: t?.at, hidden: gated });
    if (!card) return this.setRecheck(t, a, 'manual answer streaming', { skipGap });
    this.dedupe.add(a.question);
    // The same question may also wait as a deferred answer or a recheck (two
    // paths saw it): this card answers it for all of them.
    if (this.pendingAuto && similar(this.pendingAuto.a.question, a.question, 0.75)) { clearTimeout(this.pendingAuto.timer); this.pendingAuto = null; }
    if (this.recheck && similar(this.recheck.a.question, a.question, 0.75)) this.recheck = null;
    this.specFires.push(Date.now());
    if (this.lastAsk && similar(this.lastAsk.question, a.question, 0.75)) this.lastAsk.answered = true;
    const prevAutoAt = this.lastAutoAt;
    const firedAt = this.lastAutoAt = Date.now();
    if (gated) {
      this.llm.check((a.window || t.text).slice(-600), this.speakers.display(t?.spk)).then((v) => {
        if (v === false) {
          log(`[auto] gate said NO: discarding ${card.id}`);
          this.llm.discard(card, 'gate');
          if (this.lastAsk && similar(this.lastAsk.question, a.question, 0.75)) { this.lastAsk.answered = false; this.lastAsk.gateNo = true; }
          // Not for the user: the "Answer" button must not answer it either.
          if (this.lastQuestion === a.question) this.lastQuestion = this.prevQuestion || '';
          // A discarded answer must not hold the next real question behind the min gap.
          if (this.lastAutoAt === firedAt) this.lastAutoAt = prevAutoAt;
          this.specFires = this.specFires.filter((x) => x !== firedAt);
          this.runRecheck();
        } else this.llm.reveal(card);
      });
    }
  }

  // ---------------- recheck: two questions in a row ----------------

  setRecheck(t, a, why, { skipGap = false } = {}) {
    if (this.recheck && similar(this.recheck.a.question, a.question, 0.75)) { if (t && !this.recheck.t) this.recheck.t = t; return; }
    this.recheck = { t, a, at: performance.now(), askedAt: Date.now(), skipGap };
    log(`[auto] question kept for later (${why}): "${a.question.slice(0, 80)}"`);
  }

  // Event-driven: an answer ended (done, discarded, interrupted). No timer of its own.
  runRecheck() {
    const r = this.recheck; if (!r || !this.meeting) return;
    if (this.autoBusy() || this.pendingAuto || (this.spec && !this.spec.revealed && !this.spec.closed)) return; // still busy: the next end tries again
    this.recheck = null;
    if (this.autoMode === 'off' || this.autoPaused()) return;
    if (Date.now() - r.askedAt > 30000 / (this.hub.session?.speed || 1)) return log('[auto] kept question expired');
    if (this.dedupe.seen(r.a.question)) return;
    if (this.lastMeLongAt > r.at) return log('[auto] kept question dropped: the user already answered');
    if (!this.rateOk()) return log('[auto] kept question: per-minute limit');
    log(`[auto] rechecking the kept question: "${r.a.question.slice(0, 80)}"`);
    this.noteAsk(r.a, r.t);
    this.prevQuestion = this.lastQuestion; this.lastQuestion = r.a.question;
    this.recheckAskedAt = r.at;
    if (r.skipGap) this.skipGapOnce = true;
    const t = r.t || { spk: r.spk || null, text: r.a.window || r.a.question };
    this.scheduleAuto(t, r.a, performance.now(), { recheck: true });
  }

  // ---------------- stuck user ----------------
  //
  // "Them" asked, the user started with short or hesitant lines ("um",
  // "so...", "let me think") and went quiet: offer the answer, unless a card
  // already answered that question. One-shot timer armed by the user's final;
  // any new speech (their partial, a "them" final) cancels it.

  stuckCfg() { return { enabled: true, maxChars: 24, maxWords: 8, minShort: 1, silenceMs: 4000, windowMs: 25000, ...(this.cfg.auto.stuck || {}) }; }

  noteAsk(a, t, answered = false) {
    if (this.lastAsk && similar(this.lastAsk.question, a.question, 0.75)) { if (answered) this.lastAsk.answered = true; return; }
    this.lastAsk = { question: a.question, a, t, at: performance.now(), answered, gateNo: false };
    this.meShort = [];
    this.cancelStuck();
  }

  cancelStuck() { clearTimeout(this.stuckTimer); this.stuckTimer = null; }

  onMeFinal(f) {
    const c = this.stuckCfg();
    const short = hesitant(f.text, c);
    if (!short) this.lastMeLongAt = performance.now();
    this.cancelStuck();
    const q = this.lastAsk;
    const speed = this.hub.session?.speed || 1;
    if (!c.enabled || this.autoMode === 'off' || !q || q.answered || performance.now() - q.at > c.windowMs / speed) return;
    if (!short) { q.engaged = true; this.meShort = []; return; } // a real answer: not stuck
    if (q.engaged) return;
    this.meShort.push(f.text);
    if (this.meShort.length < c.minShort) return;
    this.stuckTimer = setTimeout(() => this.fireStuck(q), c.silenceMs / speed);
    this.stuckTimer.unref?.();
  }

  fireStuck(q) {
    this.stuckTimer = null;
    if (!this.meeting || this.lastAsk !== q || q.answered || q.engaged || this.autoMode === 'off' || this.autoPaused()) return;
    if (this.turns.speaking('me', -1) || this.autoBusy() || this.pendingAuto) return;
    if (this.autoWait() > 0 || !this.rateOk()) { log('[auto] stuck, but inside the min gap or the per-minute limit'); return; }
    log(`[auto] the user is stuck (${this.meShort.map((x) => `"${x}"`).join(', ')}): offering the answer to "${q.question.slice(0, 80)}"`);
    q.answered = true;
    this.lastQuestion = q.question;
    // The user's own hesitation is the evidence that the question was for them: no gate.
    const b = this.buttons().find((x) => x.id === 'answer');
    this.fireAuto(q.t, q.a, performance.now(), { gate: false, label: `${b?.label || 'Answer'} (stuck)` });
  }

  // ---------------- speculative auto answers ----------------
  //
  // The turn-close path waits for the 1.2 s pause before it even starts the
  // model. Here a "them" final that ends a question aimed at the user starts
  // the answer as soon as the speaker is quiet (their level below `quietRms`
  // for `quietMs`, no newer partial), hidden. The card is shown when the gate
  // said YES (or the user was named) and the speaker has still not continued.
  //   - The speaker continues with another question: cancelled, and the new
  //     final may speculate again.
  //   - The speaker continues with anything else ("Honestly, no."): held
  //     unseen; at the turn close the gate re-reads the whole turn and the
  //     card is shown (instantly, it has streamed) or discarded.
  //   - Gate NO: discarded unseen.
  // At most `maxPerMinute` speculations a minute; past that, the turn-close path.

  specCfg() { return { enabled: true, maxPerMinute: 6, settleMs: 80, quietSec: 0.35, tailSec: 0.3, quietMs: 600, quietRms: 0.004, ...(this.cfg.auto.speculative || {}) }; }

  // Has "them" stayed silent since the question ended (capture time t1)?
  // Levels carry the end time of their 0.5 s window: a loud window that starts
  // `tailSec` or more after t1 means the speaker went on, and the windows
  // received must reach `quietSec` past t1. Earlier windows hold the fading
  // end of the question itself (t1 is where the recognizer put the last word;
  // the voice trails on ~0.2 s) and prove nothing. A quick restart inside
  // that tail shows up as a partial in the same batch as the final (see
  // TurnAssembler.speaking). Without window times (old capture, replays): no
  // loud level for `quietMs` of wall time.
  quietAfter(t1) {
    const c = this.specCfg();
    const lv = this.themLevels;
    if (typeof t1 === 'number' && lv.length && lv[lv.length - 1].t != null) {
      const after = lv.filter((l) => l.t - 0.5 >= t1 + c.tailSec);
      if (after.some((l) => l.rms >= c.quietRms)) return false;
      return lv[lv.length - 1].t >= t1 + c.quietSec;
    }
    const speed = this.hub.session?.speed || 1;
    return performance.now() - this.themLoudAt >= c.quietMs / speed;
  }

  onThemFinal(f) {
    this.cancelSpecWait();
    this.cancelStuck(); // the other side is talking: the user is not stuck
    const sp = this.spec;
    if (sp && !sp.closed) {
      sp.continued = true;
      if (!sp.revealed) {
        const a = analyzeRecent(f.parts, this.names, this.cfg.auto.window);
        // A new question sentence replaces the one being answered.
        if (endsAsk(f.text) && a.candidate && !similar(a.question, sp.question, 0.75)) this.dropSpec('new question');
      }
    }
    // A candidate that arrives while another automatic answer streams is kept
    // for the recheck when that one ends.
    const busy = this.autoBusy();
    if (busy && busy.auto && this.autoMode !== 'off') {
      const a = analyzeRecent(f.parts, this.names, this.cfg.auto.window);
      if (a.candidate && endsAsk(f.text) && !similar(a.question, busy.question || '', 0.75) && !this.dedupe.seen(a.question)) this.setRecheck(null, a, `answer ${busy.id} streaming`);
    }
    if (this.recheck && !this.recheck.t && f.spk) this.recheck.spk = f.spk;
    this.maybeSpeculate(f);
  }

  cancelSpecWait() { if (this.specWait) { clearInterval(this.specWait.timer); this.specWait = null; } }

  maybeSpeculate(f) {
    const c = this.specCfg();
    if (!c.enabled || this.autoMode === 'off' || !this.meeting || this.autoPaused()) return;
    if ((this.spec && !this.spec.revealed) || this.pendingAuto) return;
    // Any final whose recent window (this final and the ones right before it)
    // holds a question for the user ("Jordan, did you use X? We're moving
    // away from Y."). The gate reads the same window.
    const a = analyzeRecent(f.parts, this.names, this.cfg.auto.window);
    if (!a.candidate || this.dedupe.seen(a.question)) return;
    if (this.autoWait() > 0) return; // min gap or a recent click: the turn-close path defers it
    if (this.autoBusy()) return;      // one at a time: the recheck takes it
    const speed = this.hub.session?.speed || 1;
    // Fire once the speaker is quiet; give up if they keep talking (a newer
    // partial or final) or the turn closes first.
    // settleMs: a partial of the next sentence often arrives a few ms after
    // the final, in the same batch from the recognizer.
    const w = { f, a, at: performance.now(), notBefore: performance.now() + c.settleMs / speed };
    const check = () => {
      if (this.specWait !== w) return;
      if (performance.now() < w.notBefore) return;
      if (this.turns.speaking('them', f.seg)) return this.cancelSpecWait();
      if (!this.quietAfter(f.t1)) return;
      this.cancelSpecWait();
      this.fireSpec(f, a);
    };
    this.specWait = w;
    w.timer = setInterval(check, 20);
    w.timer.unref?.();
    check();
  }

  fireSpec(f, a) {
    const c = this.specCfg();
    const now = Date.now();
    if (!this.rateOk()) { log(`[auto] speculation: limit of ${c.maxPerMinute}/min, waiting for the turn to close`); return; }
    const b = this.buttons().find((x) => x.id === 'answer');
    const card = this.llm.ask({ lane: 'fast', kind: 'auto', button: 'answer', label: b?.label || 'Answer', task: this.answerTask(a.question, { auto: true }), question: a.question, t0: f.at, hidden: true });
    if (!card) return;
    this.specFires.push(now);
    this.noteAsk(a, null);
    // Only a clear vocative to the user skips the gate; a name nearby does not.
    const named = a.reasons.includes('vocative');
    const spec = { card, a, question: a.question, seg: f.seg, t1: f.t1, spk: f.spk || null, firedAt: performance.now(), named, gate: named || !this.cfg.auto.gate ? true : null, continued: false, revealed: false, closed: false };
    this.spec = spec;
    log(`[auto] speculating ${card.id} (${a.reasons.join(',')}), ${Math.round(spec.firedAt - f.at)} ms after the final: "${a.question.slice(0, 90)}"`);
    if (spec.gate === null) this.specGate(spec, a.window || f.turnText);
    spec.timer = setInterval(() => this.tryReveal(), 40);
    spec.timer.unref?.();
    this.tryReveal();
  }

  specGate(spec, text) {
    spec.gate = null;
    this.llm.check(text.slice(-600), this.speakers.display(spec.spk)).then((v) => {
      if (this.spec !== spec) return;
      if (v === false) {
        log(`[auto] gate said NO: speculation ${spec.card.id} discarded unseen`);
        if (this.lastAsk && similar(this.lastAsk.question, spec.question, 0.75)) this.lastAsk.gateNo = true;
        this.dropSpec(null, 'gate');
        this.runRecheck();
        return;
      }
      spec.gate = true; // YES, or no answer in time (same as the turn-close path)
      this.tryReveal();
    });
  }

  tryReveal() {
    const sp = this.spec;
    if (!sp || sp.revealed) return;
    const card = sp.card;
    if (card.status !== 'streaming' && card.status !== 'done') return this.dropSpec(`card ${card.status}`);
    if (sp.gate !== true) return;
    if (!sp.closed && (sp.continued || this.turns.speaking('them', sp.seg) || !this.quietAfter(sp.t1))) return;
    if (!this.llm.reveal(card)) return this.dropSpec('could not show it');
    sp.revealed = true;
    clearInterval(sp.timer);
    this.prevQuestion = this.lastQuestion;
    this.lastQuestion = sp.question;
    this.dedupe.add(sp.question);
    this.lastAutoAt = Date.now();
    if (this.lastAsk && similar(this.lastAsk.question, sp.question, 0.75)) this.lastAsk.answered = true;
    log(`[auto] speculation ${card.id} shown ${Math.round(performance.now() - card.t0)} ms after the final${sp.closed ? ' (at turn close)' : ''}`);
  }

  // Cancel an unrevealed speculation (its card is never shown). why=null keeps
  // the log quiet; reason goes to the .jsonl.
  dropSpec(why, reason = 'speculation') {
    this.cancelSpecWait();
    const sp = this.spec; if (!sp) return;
    this.spec = null;
    clearInterval(sp.timer);
    if (sp.revealed) return;
    if (why) log(`[auto] speculation ${sp.card.id} cancelled (${why})`);
    this.llm.discard(sp.card, reason);
  }

  // Turn closed: adopt the speculation if it answered this turn's question.
  // Returns true when the turn needs nothing else.
  specAtTurnClose(t, a) {
    const sp = this.spec;
    // A turn closed early by a speaker change that does not hold the
    // speculated final is someone else's: leave the speculation alone.
    if (sp && t.parts && t.parts.length && !t.parts.some((p) => p.seg === sp.seg)) return false;
    this.cancelSpecWait();
    if (!sp) return false;
    const same = a.candidate && similar(a.question, sp.question, 0.75);
    if (sp.revealed) {
      this.spec = null;
      // The turn ended on another question (the card answered a first part):
      // answer the whole turn now, without waiting for the min gap.
      if (!same) this.skipGapOnce = true;
      return same;
    }
    if (!same) { this.dropSpec('the turn ended on another question'); return false; }
    sp.closed = true;
    // The speaker went on after the question ("Honestly, no."): the gate
    // judges the whole turn now, as the turn-close path would.
    if (sp.continued && !sp.named && this.cfg.auto.gate) { log(`[auto] speculation ${sp.card.id}: the speaker went on, the gate re-reads the end of the turn`); this.specGate(sp, a.window || t.text); }
    this.tryReveal();
    return true;
  }

  maybeChips() {
    if (this.autoMode !== 'proactive' || !this.meeting || this.autoPaused()) return;
    if (this.turnsSinceChips < this.cfg.auto.proactiveEveryTurns) return;
    if (Date.now() - this.lastChipsAt < this.cfg.auto.proactiveMinGapMs) return;
    if (this.llm.chips(render(readPrompt(this.cfg.paths.prompts, 'chips.md'), this.promptVars()))) { this.turnsSinceChips = 0; this.lastChipsAt = Date.now(); }
  }

  addChips(items) {
    const seen = new Set();
    this.chips = [...items, ...this.chips].filter((x) => { const k = x.toLowerCase(); if (seen.has(k)) return false; seen.add(k); return true; }).slice(0, 5);
    this.bus.emit('chips', { items: this.chips });
  }

  // ---------------- user actions ----------------

  // Variables for button and task prompts ({{user_language}}, {{note}}...).
  promptVars() { return profileVars(this.cfg, { user: this.user() }); }

  action({ button, selection, input } = {}) {
    if (!this.meeting) return { error: 'No meeting is open. Click Start.', status: 409 };
    const b = this.buttons().find((x) => x.id === button);
    if (!b) return { error: `Unknown button: ${button}`, status: 404 };
    const t0 = performance.now();
    const sel = String(selection || '').trim().slice(0, 2000);
    const inp = String(input || '').trim().slice(0, 2000);
    const lastQ = this.lastQuestion || this.findLastQuestion();
    const task = render(b.body, { ...this.promptVars(), selection: sel, input: inp, question: lastQ });
    const question = sel || inp || (['answer', 'deep'].includes(b.id) ? lastQ : '');
    if (this.pendingAuto) { clearTimeout(this.pendingAuto.timer); this.pendingAuto = null; }
    this.lastManualAt = Date.now();
    // The answer button gets the chosen answer format too.
    const style = b.id === 'answer' ? STYLE[this.cfg.answerStyle] || '' : '';
    const card = this.llm.ask({ lane: b.lane, kind: 'manual', button: b.id, label: b.label, task: style ? `${task}\n\n${style}` : task, question, t0 });
    if (card && ['answer', 'deep'].includes(b.id) && this.lastAsk) this.lastAsk.answered = true;
    return { ok: true, card: card && this.llm.publicCard(card), acceptMs: Math.round(performance.now() - t0) };
  }

  // The newest "them" turn that looks like a question for the user, else the
  // newest one ending in "?" (last 40 turns). Used when nothing was detected.
  findLastQuestion() {
    const turns = this.meeting?.turns || [];
    let fallback = '';
    for (let i = turns.length - 1; i >= Math.max(0, turns.length - 40); i--) {
      const t = turns[i];
      if (t.speaker !== 'them') continue;
      const a = this.analyze(t);
      if (a.candidate) return a.question;
      if (!fallback && /\?/.test(t.text)) fallback = a.question;
    }
    return fallback;
  }

  ask({ text, lane } = {}) {
    if (!this.meeting) return { error: 'No meeting is open. Click Start.', status: 409 };
    const q = String(text || '').trim().slice(0, 2000);
    if (!q) return { error: 'Empty text.', status: 400 };
    const t0 = performance.now();
    const task = `The user typed this to you (they did not say it in the call): ${q}\nAnswer in the usual format.`;
    this.lastManualAt = Date.now();
    const card = this.llm.ask({ lane: lane === 'deep' ? 'deep' : 'fast', kind: 'manual', button: 'ask', label: 'Question', task, question: q, t0 });
    return { ok: true, card: card && this.llm.publicCard(card) };
  }

  setAuto(mode) {
    if (!['off', 'questions', 'proactive'].includes(mode)) return { error: 'invalid mode (off, questions or proactive)', status: 400 };
    this.autoMode = mode;
    if (mode === 'proactive') this.lastChipsAt = 0;
    this.bus.emit('status', { auto: mode });
    return { ok: true, auto: mode };
  }

  // Any BCP 47 language-region tag ("en-US", "pt-BR"; see normalizeLocale):
  // the capture app says if its recognizer supports it.
  setLocale(value) {
    const locale = normalizeLocale(value);
    if (!locale) return { error: 'invalid locale (use a tag like en-US or pt-BR)', status: 400 };
    this.locale = locale;
    const sent = this.hub.send({ type: 'set_locale', locale });
    this.bus.emit('status', { locale });
    return { ok: true, locale, sentToCapture: sent };
  }

  snapshot() {
    return {
      app: 'earpiece',
      meeting: this.meetingInfo(),
      auto: this.autoMode,
      autoPaused: !!this.autoPaused(),
      locale: this.locale,
      locales: [...new Set(['en-US', this.cfg.locale, this.locale].filter(Boolean))],
      buttons: this.buttons().map(({ body, file, ...b }) => b),
      capture: this.capture,
      llm: this.llm.status(),
      usage: this.llm.usageSnapshot(),
      notices: this.llm.notices,
      chips: this.chips,
      cards: this.meeting ? this.llm.recentCards() : [],
      turns: this.meeting ? this.meeting.turns.slice(-300) : [],
      live: this.live,
      lastQuestion: this.lastQuestion,
      vocab: this.vocab.summary(),
      speakers: this.speakersState(),
      answerStyle: this.cfg.answerStyle,
      user: this.user() || null,
      notePrefix: notePrefix(this.cfg),
    };
  }
}
