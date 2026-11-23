import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { EventEmitter } from 'node:events';

// Child env from an allowlist: never inherit ANTHROPIC_API_KEY (it would
// silently switch billing to the API) nor parent Claude Code session vars.
// PATH: the CLI's own folder and this Node's folder first, since a `claude`
// installed with npm is a Node script that looks up `node` on the PATH.
const KEEP = ['HOME', 'USER', 'LOGNAME', 'LANG', 'TMPDIR', 'TERM', 'SHELL'];
export function childEnv(bin = null) {
  const env = {};
  for (const k of KEEP) if (process.env[k]) env[k] = process.env[k];
  env.LANG ||= 'en_US.UTF-8';
  const dirs = [bin && path.isAbsolute(bin) ? path.dirname(bin) : null, path.dirname(process.execPath), '/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin'];
  env.PATH = [...new Set(dirs.filter(Boolean))].join(':');
  env.CLAUDE_CODE_DISABLE_CLAUDE_MDS = '1';
  env.CLAUDE_CODE_DISABLE_AUTO_MEMORY = '1';
  env.DISABLE_AUTOUPDATER = '1';
  for (const k of Object.keys(process.env)) if (k.startsWith('FAKE_CLAUDE_')) env[k] = process.env[k]; // test double knobs
  for (const k of Object.keys(env)) if (/^(ANTHROPIC_|CLAUDE_CODE_OAUTH|CLAUDECODE|CLAUDE_CODE_ENTRYPOINT|CLAUDE_CODE_CHILD|CLAUDE_EFFORT)/.test(k)) delete env[k];
  return env;
}

// The file tools a worker may get, all read-only. Anything else in
// llm.<role>.tools is dropped.
export const READ_TOOLS = ['Read', 'Grep', 'Glob'];

// Claude Code flags that give the read-only tools access to one folder only.
// `--tools` makes them available; the single allow rule `Read(//<root>/**)`
// (Read rules also govern Grep and Glob) pre-approves reads under the
// folder; `dontAsk` denies every other read without prompting. Claude Code
// lets a session read its working directory without any rule, so the worker
// must also run with `cwd` = the folder (Llm.spawn does that). The real path
// is allowed too when it differs (/tmp vs /private/tmp, a symlinked folder).
// Without a folder or a read tool: no tools at all.
export function toolArgs(tools, root, maxTurns = 4) {
  const list = String(tools || '').split(/[\s,]+/).filter((t) => READ_TOOLS.includes(t));
  if (!root || !list.length) return ['--tools', ''];
  const roots = [path.resolve(root)];
  try { const real = fs.realpathSync(roots[0]); if (real !== roots[0]) roots.push(real); } catch {}
  const allow = roots.map((r) => `Read(/${r.replace(/\/+$/, '')}/**)`);
  return ['--tools', [...new Set(list)].join(','), '--allowedTools', ...allow, '--permission-mode', 'dontAsk', '--max-turns', String(maxTurns || 4)];
}

let seq = 0;

// One long-lived `claude -p --input-format stream-json` process.
// Requests are written one JSON line each; the CLI runs them in order and
// emits one `result` per request, so in-flight requests form a FIFO.
//
// request = { kind, text, onDelta(text, {replace}), onTool(name), onDone(r) }
export class Worker extends EventEmitter {
  constructor(o) {
    super();
    this.o = o;
    this.name = o.name;
    this.role = o.role;
    this.id = ++seq;
    this.state = 'starting'; // starting | warm | dead | stopped
    this.inflight = [];
    this.ctxTokens = 0;
    this.lastUsed = 0;
    this.stderr = '';
    this.stopping = false;
  }

  args() {
    const o = this.o;
    const a = ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose', '--include-partial-messages',
      '--model', o.model, '--effort', o.effort || 'low',
      '--setting-sources', '', '--strict-mcp-config', '--disable-slash-commands',
      '--system-prompt-file', o.systemPromptFile, '--no-session-persistence'];
    a.push(...toolArgs(o.tools, o.readRoot, o.maxTurns));
    return a;
  }

  start() {
    this.startedAt = performance.now();
    // No CLI to run: fatal (restarting would not help).
    const missing = (e) => { this.emit('log', `cannot run ${this.o.bin || 'claude'}: ${e.message}`); this.emit('fatal', 'claude_missing'); this.onExit(null, null, e); };
    if (!this.o.bin) { this.state = 'starting'; setImmediate(() => missing(new Error('claude CLI not found'))); return this; }
    const p = spawn(this.o.bin, this.args(), { cwd: this.o.cwd, env: childEnv(this.o.bin), stdio: ['pipe', 'pipe', 'pipe'] });
    this.proc = p;
    this.pid = p.pid;
    p.stdin.on('error', () => {});
    p.on('error', (e) => (e.code === 'ENOENT' || e.code === 'EACCES' ? missing(e) : this.onExit(null, null, e)));
    p.on('exit', (code, signal) => this.onExit(code, signal));
    createInterface({ input: p.stdout }).on('line', (l) => this.onLine(l));
    p.stderr.on('data', (d) => {
      const s = String(d);
      this.stderr = (this.stderr + s).slice(-4000);
      for (const line of s.split('\n')) if (line.trim() && !line.includes('unrecognized_model')) this.emit('log', line.trim());
    });
    return this;
  }

  get alive() { return this.proc && this.state !== 'dead' && this.state !== 'stopped' && !this.stopping; }
  get busy() { return this.inflight.length > 0; }
  get head() { return this.inflight[0]; }

  write(obj) {
    if (!this.proc || !this.proc.stdin.writable) return false;
    this.proc.stdin.write(JSON.stringify(obj) + '\n');
    return true;
  }

  send(req) {
    if (!this.alive) { setImmediate(() => req.onDone?.({ ok: false, error: 'worker not running', died: true })); return false; }
    Object.assign(req, { sentAt: performance.now(), acc: '', msgText: '', firstTextAt: null, worker: this });
    this.inflight.push(req);
    this.lastUsed = Date.now();
    this.write({ type: 'user', message: { role: 'user', content: req.text }, parent_tool_use_id: null });
    this.armWatchdog();
    this.emit('change');
    return true;
  }

  // Cancel a request. If it is executing, ask the CLI to interrupt the turn
  // (same control_request the Agent SDK sends for interrupt()). If it is
  // still queued, it is interrupted as soon as it starts.
  cancel(req) {
    if (!req || req.cancelled) return;
    req.cancelled = true;
    if (this.head === req) this.sendInterrupt(req);
  }

  sendInterrupt(req) {
    if (req.interruptSent) return;
    req.interruptSent = true;
    this.write({ type: 'control_request', request_id: `int-${this.id}-${Date.now()}`, request: { subtype: 'interrupt' } });
  }

  deliver(req, text) {
    if (!text) return;
    req.msgText += text;
    req.acc += text;
    if (req.cancelled) return;
    if (req.firstTextAt === null) req.firstTextAt = performance.now();
    req.onDelta?.(text, {});
  }

  onLine(line) {
    let m; try { m = JSON.parse(line); } catch { return; }
    this.armWatchdog();
    const h = this.head;
    switch (m.type) {
      case 'system':
        if (m.subtype === 'init') {
          if (m.apiKeySource && m.apiKeySource !== 'none') {
            this.emit('log', `apiKeySource=${m.apiKeySource}: refusing the worker (subscription login only)`);
            this.emit('fatal', 'api_key');
            this.kill();
            return;
          }
          this.resolvedModel = m.model;
        }
        break;
      case 'stream_event': {
        if (!h) break;
        const ev = m.event || {};
        if (ev.type === 'message_start') { h.msgText = ''; this.trackUsage(ev.message?.usage); }
        else if (ev.type === 'content_block_start') {
          const cb = ev.content_block || {};
          if (cb.type === 'tool_use') { h.acc = ''; if (!h.cancelled) { h.onDelta?.('', { replace: true }); h.onTool?.(cb.name); } }
          else if (cb.type === 'text' && cb.text) this.deliver(h, cb.text);
        } else if (ev.type === 'content_block_delta' && ev.delta?.type === 'text_delta') this.deliver(h, ev.delta.text);
        break;
      }
      case 'assistant': {
        if (!h) break;
        const content = m.message?.content || [];
        const full = content.filter((c) => c.type === 'text').map((c) => c.text).join('');
        if (full.length > h.msgText.length && full.startsWith(h.msgText)) this.deliver(h, full.slice(h.msgText.length));
        this.trackUsage(m.message?.usage);
        break;
      }
      case 'rate_limit_event':
        this.emit('ratelimit', m.rate_limit_info || {});
        break;
      case 'result': {
        const req = this.inflight.shift();
        if (this.state === 'starting') this.state = 'warm';
        if (req) {
          const ok = m.subtype === 'success' && !m.is_error;
          req.onDone?.({
            ok, subtype: m.subtype, interrupted: !!req.interruptSent || m.subtype === 'error_during_execution',
            cancelled: !!req.cancelled, text: req.acc || (ok ? '' : String(m.result || '')), usage: m.usage,
            ttftMs: req.firstTextAt ? req.firstTextAt - req.sentAt : null, totalMs: performance.now() - req.sentAt,
            error: ok ? null : (m.subtype || 'error'),
          });
        }
        const next = this.head;
        if (next && next.cancelled) this.sendInterrupt(next);
        if (!this.busy) clearTimeout(this.watchdog);
        this.emit('change');
        this.emit('result', req);
        break;
      }
      default: break;
    }
  }

  trackUsage(u) {
    if (!u) return;
    const n = (u.input_tokens || 0) + (u.cache_read_input_tokens || 0) + (u.cache_creation_input_tokens || 0);
    if (n > 0) this.ctxTokens = n;
  }

  armWatchdog() {
    clearTimeout(this.watchdog);
    if (!this.busy || !this.o.timeoutMs) return;
    this.watchdog = setTimeout(() => {
      this.emit('log', `no output for ${this.o.timeoutMs} ms: killing the worker`);
      this.kill();
    }, this.o.timeoutMs);
    this.watchdog.unref();
  }

  onExit(code, signal, err) {
    if (this.state === 'dead' || this.state === 'stopped') return;
    clearTimeout(this.watchdog);
    const expected = this.stopping;
    this.state = expected ? 'stopped' : 'dead';
    const pending = this.inflight; this.inflight = [];
    for (const r of pending) r.onDone?.({ ok: false, died: !expected, error: expected ? 'stopped' : 'worker crashed', text: r.acc || '' });
    this.exitInfo = { code, signal, err: err?.message, stderr: this.stderr.slice(-600) };
    this.emit('exit', { expected, code, signal, err });
    this.emit('change');
  }

  stop(graceMs = 2500) {
    if (!this.proc || this.state === 'dead' || this.state === 'stopped') return Promise.resolve();
    this.stopping = true;
    return new Promise((resolve) => {
      const done = () => { clearTimeout(t1); clearTimeout(t2); resolve(); };
      this.proc.once('exit', done);
      for (const r of this.inflight) if (!r.cancelled) this.cancel(r);
      try { this.proc.stdin.end(); } catch {}
      const t1 = setTimeout(() => { try { this.proc.kill('SIGTERM'); } catch {} }, graceMs);
      const t2 = setTimeout(() => { try { this.proc.kill('SIGKILL'); } catch {} resolve(); }, graceMs + 2500);
    });
  }

  kill() { try { this.proc?.kill('SIGKILL'); } catch {} }
}
