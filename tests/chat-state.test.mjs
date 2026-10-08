import test from 'node:test';
import assert from 'node:assert/strict';
import { eventBelongsToThread, mergeHistory, upsertMessage, threadHistory, mentionAt, proposedPlan } from '../apps/web/lib/chat-state.ts';

test('questions and events are scoped to their selected root session, including subagents', () => {
  const thread = { id: 'public-a', codex_thread_id: 'native-a' };
  assert.equal(eventBelongsToThread({ threadId: 'native-b' }, thread), false);
  assert.equal(eventBelongsToThread({ questions: [] }, thread), false);
  assert.equal(eventBelongsToThread({ threadId: 'native-a' }, thread), true);
  assert.equal(eventBelongsToThread({ threadId: 'child-a', rootThreadId: 'native-a' }, thread), true);
  assert.equal(eventBelongsToThread({ threadId: 'child-b', rootThreadId: 'native-b' }, thread), false);
  assert.equal(eventBelongsToThread({ threadId: 'native-a' }, null), false);
});

test('history restoration preserves newer streamed deltas and earlier completed messages', () => {
  const old = [{ id: 'first', role: 'user', text: 'hello' }, { id: 'stream', role: 'assistant', text: 'partial' }];
  const live = [{ id: 'stream', role: 'assistant', text: 'partial continued' }, { id: 'tool', role: 'tool', text: 'checking' }];
  const restored = mergeHistory(old, live);
  assert.deepEqual(restored.map((m) => m.id), ['first', 'stream', 'tool']);
  assert.equal(restored[1].text, 'partial continued');
});

test('server user item replaces pending submission without duplicating a message', () => {
  const history = [{ id: 'earlier', role: 'user', text: 'same task' }];
  const pending = upsertMessage(history, { id: 'request', role: 'user', text: 'same task', optimistic: true });
  const accepted = upsertMessage(pending, { id: 'native-item', role: 'user', text: 'same task' });
  assert.deepEqual(accepted.map((m) => m.id), ['earlier', 'native-item']);
  assert.equal(mergeHistory(accepted, [{ id: 'request', role: 'user', text: 'same task', optimistic: true }]).length, 2);
});

test('history retains command failure details and native file and subagent cards', () => {
  const items = threadHistory({ turns: [{ status: 'completed', items: [
    { id: 'cmd', type: 'commandExecution', command: 'npm test', aggregatedOutput: 'FAILED', exitCode: 1 },
    { id: 'files', type: 'fileChange', changes: [{ path: 'src/app.ts', kind: { type: 'update' }, diff: '-old\n+new' }] },
    { id: 'agent', type: 'subAgentActivity', agentPath: '/root/check', kind: 'completed' },
  ] }] });
  assert.equal(items[0].kind, 'commandExecution');
  assert.equal(items[0].detail.exitCode, 1);
  assert.equal(items[1].detail.changes[0].diff, '-old\n+new');
  assert.match(items[2].text, /завершён/);
});

test('file mentions are cursor-relative and do not trigger on email addresses', () => {
  assert.equal(mentionAt('mail@example.com', 16), null);
  assert.deepEqual(mentionAt('Read @src/co please', 12), { start: 5, query: 'src/co' });
  assert.deepEqual(mentionAt('@', 1), { start: 0, query: '' });
  assert.equal(mentionAt('@src/app.ts done', 16), null);
});

test('only complete explicit proposal tags produce an executable plan', () => {
  assert.equal(proposedPlan('Thinking about a plan'), null);
  assert.equal(proposedPlan('<proposed_plan>unfinished'), null);
  assert.equal(proposedPlan('Here:\n<proposed_plan>\n# Change\n\n- Verify\n</proposed_plan>'), '# Change\n\n- Verify');
});
