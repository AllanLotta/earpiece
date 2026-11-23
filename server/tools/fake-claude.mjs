#!/usr/bin/env node
// Test double for `claude -p --input-format stream-json --output-format stream-json`.
// Speaks the same line protocol (init, stream_event deltas, assistant, result,
// rate_limit_event, control_request interrupt) so the server can be tested
// without spending the subscription. Knobs: FAKE_CLAUDE_TTFT_MS, FAKE_CLAUDE_WORD_MS.
import { createInterface } from 'node:readline';
import fs from 'node:fs';

const argv = process.argv.slice(2);
const arg = (k) => { const i = argv.indexOf(k); return i >= 0 ? argv[i + 1] : null; };
const model = arg('--model') || 'fake';
const sysFile = arg('--system-prompt-file');
const sysBytes = sysFile && fs.existsSync(sysFile) ? fs.statSync(sysFile).size : 0;
const TTFT = Number(process.env.FAKE_CLAUDE_TTFT_MS || 300);
const WORD = Number(process.env.FAKE_CLAUDE_WORD_MS || 40);
const session = `fake-${process.pid}`;
let ctx = Math.round(sysBytes / 2.15);
let queue = []; let running = null;

const out = (o) => process.stdout.write(JSON.stringify(o) + '\n');

function reply(text) {
  if (/Reply with exactly YES or NO/.test(text)) {
    const line = (/Line to classify \(([^)]*)\): "([\s\S]*?)"\nIs the user/.exec(text) || [])[2] || '';
    return /\b(weather|NOGATE)\b/i.test(line) ? 'NO' : 'YES';
  }
  if (/reply with just: ok/i.test(text)) return 'ok';
  if (/Suggest up to 3 short things/.test(text)) return '- Ask who owns the rollout\n- Offer to take the retry ticket\n- Ask about the runtime version policy';
  if (/final recap/.test(text)) return '**Summary:** test call.\n\n**Decisions**\n- nothing real (fake)';
  if (/Compaction \(not a card/.test(text)) return 'Summary (fake): the team discussed the release; the user owns the retry ticket.';
  const task = (/TASK: ([^\n]*)/.exec(text) || [])[1] || 'task';
  // A line with NOTHINGTOSAY gets the explicit empty answer; auto answers echo the question.
  if (/This is an automatic answer/.test(text) && /NOTHINGTOSAY/.test(text)) return '...';
  if (/Start with one line `Q: `/.test(text)) {
    const q = ((/Detected question: ([^\n]*)/.exec(text) || [])[1] || 'the question').slice(0, 60);
    return `Q: ${q}\nSure, happy to help with that, here's my take in a couple of short sentences for the call. I'd keep it simple and check the details after.\nNote: fake test answer (auto).`;
  }
  return `Sure, happy to help with that, here's my take in a couple of short sentences for the call. I'd keep it simple and check the details after.\nNote: fake test answer (${task.slice(0, 40)}).`;
}

// FAKE_CLAUDE_LOG=<file>: append every request this worker gets (tests read it).
const logFile = process.env.FAKE_CLAUDE_LOG;

function run(msg) {
  const content = typeof msg.message?.content === 'string' ? msg.message.content : JSON.stringify(msg.message?.content);
  if (logFile) fs.appendFileSync(logFile, JSON.stringify({ pid: process.pid, model, system: sysFile ? sysFile.split('/').pop() : null, text: content }) + '\n');
  ctx += Math.round(content.length / 3) + 60;
  // FAKE_CLAUDE_AUTH_FAIL=1: what the real CLI does when it is logged out.
  if (process.env.FAKE_CLAUDE_AUTH_FAIL) {
    const text = 'Failed to authenticate: OAuth session expired and could not be refreshed';
    out({ type: 'system', subtype: 'init', session_id: session, tools: [], mcp_servers: [], model, apiKeySource: 'none' });
    out({ type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } } });
    out({ type: 'result', subtype: 'success', is_error: true, result: text, usage: {}, session_id: session });
    return next();
  }
  const text = reply(content);
  const words = text.split(/(?<= )/);
  const job = { cancelled: false, timers: [] };
  running = job;
  out({ type: 'system', subtype: 'init', session_id: session, tools: [], mcp_servers: [], model, apiKeySource: process.env.FAKE_CLAUDE_APIKEY ? 'ANTHROPIC_API_KEY' : 'none' });
  const id = `msg_fake_${Date.now()}`;
  job.timers.push(setTimeout(() => {
    out({ type: 'stream_event', event: { type: 'message_start', message: { id, usage: { input_tokens: 10, cache_read_input_tokens: ctx, cache_creation_input_tokens: 0 } } } });
    out({ type: 'stream_event', event: { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } } });
  }, Math.max(0, TTFT - 20)));
  words.forEach((w, i) => job.timers.push(setTimeout(() => {
    if (job.cancelled) return;
    out({ type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: w } } });
  }, TTFT + i * WORD)));
  job.timers.push(setTimeout(() => {
    if (job.cancelled) return;
    out({ type: 'assistant', message: { id, content: [{ type: 'text', text }], usage: { input_tokens: 10, cache_read_input_tokens: ctx, cache_creation_input_tokens: 0 } } });
    out({ type: 'rate_limit_event', rate_limit_info: { status: 'allowed', unifiedWindows: { five_hour: { utilization: 0.12, resetsAt: 1795099200 }, seven_day: { utilization: 0.05 } } } });
    out({ type: 'result', subtype: 'success', is_error: false, result: text, usage: { input_tokens: 10, output_tokens: words.length }, session_id: session });
    running = null; next();
  }, TTFT + words.length * WORD + 10));
  job.finish = () => {
    job.cancelled = true; for (const t of job.timers) clearTimeout(t);
    out({ type: 'user', message: { role: 'user', content: [{ type: 'text', text: '[Request interrupted by user]' }] } });
    out({ type: 'result', subtype: 'error_during_execution', is_error: true, usage: {}, session_id: session });
    running = null; next();
  };
}

function next() { if (!running && queue.length) run(queue.shift()); }

createInterface({ input: process.stdin }).on('line', (line) => {
  let m; try { m = JSON.parse(line); } catch { return; }
  if (m.type === 'control_request' && m.request?.subtype === 'interrupt') {
    out({ type: 'control_response', response: { subtype: 'success', request_id: m.request_id, response: {} } });
    running?.finish();
    return;
  }
  if (m.type === 'user') { queue.push(m); next(); }
}).on('close', () => {
  const wait = () => (running || queue.length ? setTimeout(wait, 50) : process.exit(0));
  wait();
});
