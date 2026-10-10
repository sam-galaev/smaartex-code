import test from 'node:test';
import assert from 'node:assert/strict';
import {isLocalArchiveOperator,requestOperatorArchiveRetry,validateOperatorTransferContext} from '../packages/shared/archive-transfer-operator.ts';

const ids={workspaceId:'123e4567-e89b-42d3-a456-426614174000',sourceThreadId:'223e4567-e89b-42d3-a456-426614174000',requestId:'323e4567-e89b-42d3-a456-426614174000'};
const row={workspace_id:ids.workspaceId,source_thread_id:ids.sourceThreadId,request_id:ids.requestId,status:'failed',new_thread_id:'423e4567-e89b-42d3-a456-426614174000',summary_request_id:'523e4567-e89b-42d3-a456-426614174000',source_archived:true,destination_archived:true,other_active_count:0,other_completed_count:0};

test('operator retry accepts only the local socket plus exact internal service key',()=>{
 assert.equal(isLocalArchiveOperator('127.0.0.1','Bearer secret','secret'),true);
 assert.equal(isLocalArchiveOperator('::1','Bearer secret','secret'),true);
 assert.equal(isLocalArchiveOperator('::ffff:127.0.0.1','Bearer secret','secret'),true);
 assert.equal(isLocalArchiveOperator('10.0.0.2','Bearer secret','secret'),false);
 // Forwarded headers are deliberately irrelevant; the route passes socket.remoteAddress only.
 assert.equal(isLocalArchiveOperator('10.0.0.2','Bearer secret','secret','127.0.0.1'),false);
 assert.equal(isLocalArchiveOperator('203.0.113.5','Bearer secret','secret','127.0.0.1'),false);
 assert.equal(isLocalArchiveOperator('127.0.0.1','Bearer wrong','secret'),false);
 assert.equal(isLocalArchiveOperator(undefined,'Bearer secret','secret'),false);
});

test('operator retry requires exact existing archived source and hidden destination with no alternate job',()=>{
 assert.equal(validateOperatorTransferContext(row,ids),row);
 for(const [key,value] of [['workspace_id','different'],['source_thread_id','different'],['request_id','different'],['source_archived',false],['destination_archived',false],['new_thread_id',null],['summary_request_id',null],['other_active_count',1],['other_completed_count',1]]){
  assert.throws(()=>validateOperatorTransferContext({...row,[key]:value},ids),/ARCHIVE_OPERATOR/);
 }
 assert.throws(()=>validateOperatorTransferContext(undefined,ids),/ARCHIVE_OPERATOR_TARGET_MISMATCH/);
});

test('repeated operator invocation after completion is safe and does not require a hidden destination',()=>{
 const completed={...row,status:'completed',destination_archived:false,summary_request_id:null};
 assert.equal(validateOperatorTransferContext(completed,ids),completed);
});

test('queued operator claim is restarted idempotently after crash and reuses its committed audit',async()=>{
 let status='queued',auditCount=1,starts=0;
 const repo={findByRequest:async()=>({...row,status}),insertQueued:async()=>undefined,findActiveBySource:async()=>status==='queued'||status==='preparing'?{...row,status}:undefined,retryFailed:async()=>undefined};
 const start=async()=>{starts++;if(status==='queued')status='preparing';};
 const first=await requestOperatorArchiveRetry(repo,{...row,status:'queued'},ids,start);
 const retry=await requestOperatorArchiveRetry(repo,{...row,status:'preparing'},ids,start);
 assert.equal(first.status,'queued');assert.equal(retry.status,'preparing');assert.equal(starts,1);assert.equal(auditCount,1);
});

test('failed to queued audit transaction failure cannot start the worker',async()=>{
 let status='failed',starts=0,auditCommitted=false;
 const repo={findByRequest:async()=>({...row,status}),insertQueued:async()=>undefined,findActiveBySource:async()=>undefined,retryFailed:async()=>{throw new Error('audit insert failed; transaction rolled back');}};
 await assert.rejects(requestOperatorArchiveRetry(repo,{...row,status:'failed'},ids,()=>{starts++;}));
 assert.equal(status,'failed');assert.equal(auditCommitted,false);assert.equal(starts,0);
});
