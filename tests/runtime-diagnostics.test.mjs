import assert from 'node:assert/strict';
import test from 'node:test';
import {createRuntimeDiagnostics} from '../services/workspace-manager/src/runtime-diagnostics.ts';

test('runtime diagnostics are target-scoped and omit exception messages',async()=>{
  const entries=[];
  const diagnostics=createRuntimeDiagnostics('workspace-a',line=>entries.push(JSON.parse(line)));
  await diagnostics.measure('workspace-b','thread/read','codex_rpc',async()=>true);
  await diagnostics.measure('workspace-a','thread/read','codex_rpc',async()=>true);
  await assert.rejects(diagnostics.measure('workspace-a','thread/read','codex_rpc',async()=>{throw Object.assign(new Error('private prompt fragment'),{code:'E_RPC'});}),/private prompt fragment/);
  assert.equal(entries.length,4);
  assert.deepEqual(entries.map(entry=>entry.event),[
    'runtime.diagnostic.phase_started',
    'runtime.diagnostic.phase_finished',
    'runtime.diagnostic.phase_started',
    'runtime.diagnostic.phase_failed',
  ]);
  assert.ok(entries.every(entry=>entry.workspaceId==='workspace-a'&&entry.method==='thread/read'&&entry.phase==='codex_rpc'));
  assert.equal(entries.at(-1).errorCategory,'E_RPC');
  assert.equal(JSON.stringify(entries).includes('private prompt fragment'),false);
  assert.equal(typeof entries[1].durationMs,'number');
});
