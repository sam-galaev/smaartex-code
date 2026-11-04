import test from 'node:test';
import assert from 'node:assert/strict';
import { replacePackageContainers } from '../services/workspace-manager/src/package-apply.ts';

const previousImages = { shell: 'shell:old', agent: 'agent:old' };
const nextImages = { shell: 'shell:next', agent: 'agent:next' };

function harness(options = {}) {
  const state = {
    containers: {
      shell: makeContainer('shell', previousImages.shell),
      agent: makeContainer('agent', previousImages.agent)
    },
    events: [], clearCalls: [], intent: null,
    failCreate: options.failCreate,
    failProbe: options.failProbe,
    corruptRole: options.corruptRole,
    failRollbackCreate: options.failRollbackCreate
  };
  let targetCreateFailed = false;
  let targetProbeFailed = false;
  let rollbackCreateFailed = false;
  const ops = {
    previousImages,
    async inspect(role) { state.events.push(`inspect:${role}`); return state.containers[role] ? structuredClone(state.containers[role]) : null; },
    async verify(role, container) {
      state.events.push(`verify:${role}:${container.Image}`);
      if (container.role !== role || container.workspace !== 'workspace-1' || container.mounts !== true || (state.corruptRole === role && container.Image === nextImages[role])) throw new Error(`untrusted ${role} container`);
    },
    async persistIntent(oldImages, newImages) { state.events.push('persist'); state.intent = { oldImages, newImages }; },
    async create(role, image) {
      state.events.push(`create:${role}:${image}`);
      if (!targetCreateFailed && state.failCreate === role && image === nextImages[role]) { targetCreateFailed = true; throw new Error('target create failed'); }
      if (!rollbackCreateFailed && state.failRollbackCreate === role && image === previousImages[role]) { rollbackCreateFailed = true; throw new Error('rollback create failed'); }
      state.containers[role] = makeContainer(role, image);
    },
    async remove(role, container) {
      state.events.push(`remove:${role}:${container.Image}`);
      if (state.containers[role]?.Id === container.Id) delete state.containers[role];
    },
    async probe(role) {
      const current = state.containers[role];
      state.events.push(`probe:${role}:${current.Image}`);
      current.State.Running = true;
      if (!targetProbeFailed && state.failProbe === role && current.Image === nextImages[role]) { targetProbeFailed = true; throw new Error('new image probe failed'); }
      current.State.Running = false;
    },
    async stop(role, container) { state.events.push(`stop:${role}`); state.containers[role].State.Running = false; },
    async clearIntent(success) { state.events.push(`clear:${success}`); state.clearCalls.push(success); state.intent = null; },
    async closeAgent() { state.events.push('close-agent'); }
  };
  return { state, ops };
}

function makeContainer(role, image) {
  return { Id: `${role}-${image}`, Image: image, role, workspace: 'workspace-1', mounts: true, State: { Running: false } };
}

test('replaces both container images and clears the journal only after both probes pass', async () => {
  const { state, ops } = harness();
  await replacePackageContainers(nextImages, ops);
  assert.equal(state.containers.shell.Image, nextImages.shell);
  assert.equal(state.containers.agent.Image, nextImages.agent);
  assert.deepEqual(state.clearCalls, [true]);
  assert.equal(state.intent, null);
  assert.ok(state.events.indexOf('persist') < state.events.indexOf(`remove:shell:${previousImages.shell}`));
  assert.ok(state.events.indexOf(`create:agent:${nextImages.agent}`) < state.events.indexOf(`probe:shell:${nextImages.shell}`));
});

test('verifies both old containers before any mutation and rejects a running pair', async () => {
  const bad = harness();
  bad.state.containers.agent.mounts = false;
  await assert.rejects(replacePackageContainers(nextImages, bad.ops), /untrusted agent/);
  assert.equal(bad.state.events.includes('persist'), false);
  assert.equal(bad.state.events.some(event => event.startsWith('remove:')), false);

  const busy = harness();
  busy.state.containers.shell.State.Running = true;
  await assert.rejects(replacePackageContainers(nextImages, busy.ops), /must be stopped/);
  assert.equal(busy.state.events.includes('persist'), false);
  assert.equal(busy.state.events.some(event => event.startsWith('remove:')), false);
});

test('failure creating the second target container restores the complete old pair', async () => {
  const { state, ops } = harness({ failCreate: 'agent' });
  await assert.rejects(replacePackageContainers(nextImages, ops), /target create failed/);
  assert.equal(state.containers.shell.Image, previousImages.shell);
  assert.equal(state.containers.agent.Image, previousImages.agent);
  assert.deepEqual(state.clearCalls, [false]);
  assert.equal(state.intent, null);
});

test('failed target probe stops the running candidate before restoring both old images', async () => {
  const { state, ops } = harness({ failProbe: 'agent' });
  await assert.rejects(replacePackageContainers(nextImages, ops), /new image probe failed/);
  assert.equal(state.containers.shell.Image, previousImages.shell);
  assert.equal(state.containers.agent.Image, previousImages.agent);
  assert.ok(state.events.includes('stop:agent'));
  assert.deepEqual(state.clearCalls, [false]);
});

test('rollback never removes a candidate with an unexpected identity or mount and preserves the journal', async () => {
  const { state, ops } = harness({ failProbe: 'shell', corruptRole: 'agent' });
  await assert.rejects(replacePackageContainers(nextImages, ops), AggregateError);
  assert.equal(state.containers.agent.Image, nextImages.agent);
  assert.equal(state.events.includes(`remove:agent:${nextImages.agent}`), false);
  assert.deepEqual(state.clearCalls, []);
  assert.ok(state.intent);
});

test('rollback failure preserves intent for recovery instead of clearing the journal', async () => {
  const { state, ops } = harness({ failCreate: 'agent', failRollbackCreate: 'agent' });
  await assert.rejects(replacePackageContainers(nextImages, ops), error => error instanceof AggregateError && /rollback remains pending/.test(error.message));
  assert.deepEqual(state.clearCalls, []);
  assert.ok(state.intent);
});
