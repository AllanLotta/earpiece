import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { menuAgent } from '../lib/menu.js';
import { Meeting } from '../lib/meeting.js';
import { createHttp } from '../lib/http.js';

test('the login item starts only the menu, with explicit paths and no shell secrets', () => {
  const agent = menuAgent('/Example Folder', { stateDir: '/state', outputDir: '/my calls', httpPort: 1234 }, {
    EARPIECE_OUTPUT_DIR: '/my calls', EARPIECE_SECRET: 'secret', ANTHROPIC_API_KEY: 'secret',
  });
  assert.equal(agent.RunAtLoad, true);
  assert.match(agent.ProgramArguments[0], /\/EarpieceMenu$/);
  assert.deepEqual(agent.ProgramArguments.slice(1), [process.execPath, '/Example Folder/bin/earpiece', '/state', '/my calls', '1234']);
  assert.equal(agent.EnvironmentVariables.EARPIECE_OUTPUT_DIR, '/my calls');
  assert.doesNotMatch(JSON.stringify(agent), /secret/);
});

test('same minute and title preserve existing Markdown and orphaned raw logs', t => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'calls-'));
  t.after(() => fs.rmSync(d, { recursive: true, force: true }));
  const open = () => {
    const m = new Meeting({ title: 'Daily', timezone: 'UTC', outputDir: d, stateDir: d });
    m.startedAt = new Date('2026-01-01T10:15:00Z');
    return m.open();
  };
  const first = open();
  first.close(null, 'test');
  const md = fs.readFileSync(first.mdPath);
  const raw = first.jsonlPath.replace('.jsonl', '-2.jsonl');
  fs.writeFileSync(raw, 'original');
  const next = open();
  assert.match(next.mdPath, /-3\.md$/);
  assert.deepEqual(fs.readFileSync(first.mdPath), md);
  assert.equal(fs.readFileSync(raw, 'utf8'), 'original');
});

test('menu status omits content and a stale stop cannot end the next call', async t => {
  const cp = {
    capture: { connected: true },
    meeting: { id: 'new', title: 'private', turns: ['private'], elapsedSec: () => 12.8 },
    stopMeeting: () => ({ ok: true }),
  };
  const cfg = { httpPort: 4518 };
  const server = createHttp(cp, cfg);
  // The HTTP server checks the configured Host. Send that header even on an ephemeral port.
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const base = 'http://127.0.0.1:' + server.address().port;
  const { request } = await import('node:http');
  const send = (route, body) => new Promise((resolve, reject) => {
    const req = request(base + route, { method: body ? 'POST' : 'GET',
      headers: { host: '127.0.0.1:' + cfg.httpPort, 'Content-Type': 'application/json' } }, res => {
      let text = '';
      res.on('data', chunk => { text += chunk; });
      res.on('end', () => resolve({ code: res.statusCode, data: JSON.parse(text) }));
    });
    req.on('error', reject);
    req.end(JSON.stringify(body));
  });
  assert.deepEqual((await send('/api/menu')).data, {
    app: 'earpiece', id: 'new', seconds: 12, turns: 1, connected: true, replay: false, closing: false,
  });
  assert.equal((await send('/api/meeting/stop', { id: 'old' })).code, 409);
  assert.equal((await send('/api/meeting/stop', { id: 'new' })).code, 200);
});
