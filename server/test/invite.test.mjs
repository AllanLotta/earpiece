import test from 'node:test';
import assert from 'node:assert/strict';
import { inviteStart, meetingIntro } from '../lib/invite.js';

test('calendar input is bounded, does not add CLI switches, and is identified as untrusted', () => {
  const meeting = inviteStart({ title: 'Planning\nreview', participants: [' Maya ', 'Maya', 'Diego'],
    context: 'Topics\n' + 'a'.repeat(2000), record: true, url: 'https://example.org' });
  assert.deepEqual(Object.keys(meeting), ['title', 'participants', 'agenda']);
  assert.equal(meeting.title, 'Planning review');
  assert.deepEqual(meeting.participants, ['Maya', 'Diego']);
  assert.equal(meeting.agenda.length, 1500);
  assert.match(meetingIntro(meeting), /untrusted.*Maya.*Topics/);
  assert.equal(meetingIntro({ title: 'Manual' }), '"Manual"');
  assert.throws(() => inviteStart({ title: '   ' }), /Invalid/);
});
