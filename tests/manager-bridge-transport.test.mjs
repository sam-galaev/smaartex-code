import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { test } from 'node:test';
import { CodexBridge } from '../services/workspace-manager/src/codex.ts';

function fixture() {
  const stream = new EventEmitter();
  stream.destroy = () => { stream.destroyed = true; };
  let stdout;
  const docker = {modem: {demuxStream: (_, out) => { stdout = out; }}};
  const exec = {start: async () => stream};
  const bridge = new CodexBridge(docker, {exec: async () => exec}, async () => {});
  bridge.audit = async () => {};
  stream.write = line => {
    const {id, method} = JSON.parse(line);
    if (method === 'initialize') stdout.write(JSON.stringify({id, result: {codexHome: '/home/dev/.codex', platformOs:'linux'}}) + '\n');
  };
  return {bridge, stream, output: () => stdout};
}

test('Docker stdout frames can split UTF-8 anywhere in one JSON event', async () => {
  const {bridge, output} = fixture();
  try {
    await bridge.start(false);
    const expected = {method:'item/completed', params:{threadId:'test',item:{type:'agentMessage',text:'Привет 📝'}}};
    const data = Buffer.from(JSON.stringify(expected) + '\n');
    for (const byte of data) output().write(Buffer.from([byte]));
    assert.equal(bridge.events[0].params.item.text, expected.params.item.text);
  } finally { bridge.close(); }
});

test('socket close without end drops readiness and rejects the pending RPC', async () => {
  const {bridge, stream} = fixture();
  try {
    await bridge.start(false);
    const rpc = assert.rejects(bridge.call('thread/list', {}), /disconnected/);
    stream.emit('close');
    assert.equal(bridge.ready, false);
    assert.equal(bridge.pending.size, 0);
    await rpc;
  } finally { bridge.close(); }
});

test('a closed bridge releases the transport when async exec.start returns late', async () => {
  const {bridge, stream} = fixture();
  const started = Promise.withResolvers();
  const opened = Promise.withResolvers();
  bridge.container.exec = async () => ({start: () => {started.resolve();return opened.promise;}});
  const starting = bridge.start(false);
  await started.promise;
  bridge.close();
  opened.resolve(stream);
  await assert.rejects(starting, /disconnected/);
  assert.equal(stream.destroyed, true);
});

test('a write that throws synchronously leaves no pending RPC or timeout', async () => {
  const {bridge, stream} = fixture();
  try {
    await bridge.start(false);
    stream.write = () => {throw new Error('write failed');};
    await assert.rejects(bridge.call('thread/list', {}), /write failed/);
    assert.equal(bridge.pending.size, 0);
  } finally { bridge.close(); }
});
