import assert from 'node:assert/strict';
import {mkdtemp,readFile,rm} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {createBrowserJobStateStore} from '../services/browser-gateway/storage.mjs';
import {BrowserJobQueue} from '../services/browser-gateway/job-queue.mjs';

const workspaceId='12345678-1234-4234-8234-123456789abc';
const otherWorkspaceId='22345678-1234-4234-8234-123456789abc';

test('role-scoped job metadata survives controller restart without retaining request URLs and expires',async t=>{
  const base=await mkdtemp(path.join(os.tmpdir(),'smaartex-browser-state-'));t.after(()=>rm(base,{recursive:true,force:true}));
  let now=Date.now();
  let store=await createBrowserJobStateStore(path.join(base,'state'),{now:()=>now,ttlMs:1000});
  const record={id:'32345678-1234-4234-8234-123456789abc',workspaceId,role:'agent',status:'completed',createdAt:new Date(now).toISOString(),updatedAt:new Date(now).toISOString(),expiresAt:new Date(now+1000).toISOString(),sourceHostname:'public.example',summary:{status:200,response_count:1},errorCode:null,artifactAvailable:true};
  await store.save(record);await store.close();
  const persisted=await readFile(path.join(base,'state',workspaceId,`${record.id}.json`),'utf8');
  assert.doesNotMatch(persisted,/query|token|original_url|requestBody/i);
  store=await createBrowserJobStateStore(path.join(base,'state'),{now:()=>now,ttlMs:1000});
  const restored=await store.load();assert.deepEqual(restored,[record]);
  let artifactReads=0;
  const queue=new BrowserJobQueue({run:async()=>{throw new Error('restored completed job must not rerun');},saveArtifact:async()=>{},readArtifact:async(wid,id)=>{assert.equal(wid,workspaceId);assert.equal(id,record.id);artifactReads+=1;return {responses:[]};},initialJobs:restored});
  assert.equal(queue.get(workspaceId,record.id,'agent').status,'completed');
  assert.equal(queue.list(otherWorkspaceId).length,0);
  assert.deepEqual(await queue.artifact(workspaceId,record.id,'agent'),{responses:[]});assert.equal(artifactReads,1);
  now+=1001;await store.pruneExpired();assert.deepEqual(await store.load(),[]);
  await queue.close();await store.close();
});

test('restart recovery reports interrupted queued/running jobs as failed without replay',async()=>{
  const id='42345678-1234-4234-8234-123456789abc';
  let executions=0;
  const queue=new BrowserJobQueue({run:async()=>{executions+=1;return {artifact:{}};},saveArtifact:async()=>{},readArtifact:async()=>({}),initialJobs:[{id,workspaceId,role:'shell',status:'failed',createdAt:new Date().toISOString(),updatedAt:new Date().toISOString(),expiresAt:new Date(Date.now()+60000).toISOString(),sourceHostname:'public.example',summary:null,errorCode:'BrowserServiceRestarted',artifactAvailable:false}]});
  assert.equal(queue.get(workspaceId,id,'shell').errorCode,'BrowserServiceRestarted');
  assert.equal(executions,0);await queue.close();
});
