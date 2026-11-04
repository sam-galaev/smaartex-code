import assert from 'node:assert/strict';
import test from 'node:test';
import {withWorkspaceReady} from '../services/workspace-manager/src/workspace-readiness.ts';

test('public policy reads ensure readiness once even when the result contains multiple files',async()=>{
  let ensured=0,read=0;
  const result=await withWorkspaceReady(false,async()=>{ensured++;},async()=>{read++;return ['AGENTS.md','.codex/config.toml','nested/AGENTS.md'];});
  assert.equal(ensured,1);assert.equal(read,1);assert.equal(result.length,3);
});

test('readyAgent policy reuse skips a second ensureRunning but still performs the policy read',async()=>{
  let ensured=0,read=0;
  await withWorkspaceReady(false,async()=>{ensured++;},async()=>undefined);
  const result=await withWorkspaceReady(true,async()=>{ensured++;},async()=>{read++;return ['AGENTS.md'];});
  assert.equal(ensured,1);assert.equal(read,1);assert.deepEqual(result,['AGENTS.md']);
});
