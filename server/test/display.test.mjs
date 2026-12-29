import assert from 'node:assert/strict';
import test from 'node:test';
import { request } from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { Meeting } from '../lib/meeting.js';
import { Bus } from '../lib/bus.js';
import { createHttp } from '../lib/http.js';

test('manual notes survive crash recovery and a final transcript rewrite', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'display-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const options = { title: 'Demo', timezone: 'UTC', outputDir: dir, stateDir: dir };
  const first = new Meeting(options).open();
  first.addTurn({ speaker: 'them', at: 1, text: 'first turn' });
  first.addUserNote('personal thought');
  first.addTurn({ speaker: 'me', at: 2, text: 'second turn' });
  const copy = Meeting.resume(Meeting.pending(dir, 60000), options);
  assert.deepEqual(copy.notes.filter(n => n.user).map(n => n.user.text), ['personal thought']);
  copy.rewrite(turn => [{ ...turn, label: 'Speaker' }]);
  copy.close(null, 'test');
  const text = fs.readFileSync(first.mdPath, 'utf8');
  assert.match(text, /first turn[^]*personal thought[^]*second turn/);
  assert.equal(text.match(/personal thought/g).length, 1);
});

test('SSE snapshot, live note, reconnect, validation and stale meeting actions', { timeout: 6000 }, async t => {
  const bus = new Bus();
  const notes = [];
  const cp = { bus, snapshot: () => ({ meeting: { id: 'demo', open: true } }),
    meeting: { id: 'demo', notes, addUserNote(text) { const user = { text }; notes.push({ user }); return user; } } };
  const server = createHttp(cp, { httpPort: 4518 });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { bus.close(); server.closeAllConnections(); server.close(); });
  const base = 'http://127.0.0.1:' + server.address().port;
  const headers = { host: '127.0.0.1:4518', 'Content-Type': 'application/json' };
  const post = (body, route = 'meeting/note') => new Promise((resolve, reject) => {
    const req = request(base + '/api/' + route, { method: 'POST', headers }, res => {
      res.resume(); resolve(res.statusCode);
    });
    req.on('error', reject);
    req.end(JSON.stringify(body));
  });
  async function* events() {
    const res = await new Promise((resolve, reject) => {
      const req = request(base + '/api/events?snapshot=1', { headers }, resolve);
      req.on('error', reject); req.end();
    });
    let buffer = '';
    res.setEncoding('utf8');
    for await (const chunk of res) {
      buffer += chunk;
      while (buffer.includes('\n\n')) {
        const n = buffer.indexOf('\n\n');
        const frame = buffer.slice(0, n);
        buffer = buffer.slice(n + 2);
        if (frame.startsWith('event: ')) {
          const [name, json] = frame.split('\ndata: ');
          yield [name.slice(7), JSON.parse(json)];
        }
      }
    }
  }
  const feed = events();
  const initial = (await feed.next()).value;
  assert.equal(initial[0], 'snapshot');
  assert.deepEqual(initial[1].notes, []);
  for (const route of ['meeting/note','ask','action']) assert.equal(await post({ id: 'stale', text: 'x' }, route), 409);
  assert.equal(await post({ id: 'demo', text: '  ' }), 400);
  assert.equal(await post({ id: 'demo', text: 'a'.repeat(2001) }), 400);
  assert.equal(await post({ id: 'demo', text: '  check\n  tomorrow  ' }), 200);
  assert.deepEqual((await feed.next()).value, ['meeting.note', { text: 'check tomorrow' }]);
  const resumed = events();
  assert.deepEqual((await resumed.next()).value[1].notes, [{ text: 'check tomorrow' }]);
  cp.stopping = true;
  assert.equal(await post({ id: 'demo', text: 'late' }), 409);
  await feed.return(); await resumed.return();
});
