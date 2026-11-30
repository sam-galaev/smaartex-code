import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {syncBuiltinESMExports} from 'node:module';
import {channel} from 'node:diagnostics_channel';
import pg from 'pg';

const wid='10000000-0000-4000-8000-000000000001';
const tid='10000000-0000-4000-8000-000000000002';
const requestId='10000000-0000-4000-8000-000000000003';

test('control HTTP contracts with synthetic session, storage and upstreams', async t=>{
  const origin='http://control.test';
  process.env.APP_PUBLIC_URL=origin;
  process.env.MANAGER_URL='http://manager.test';
  process.env.BROKER_URL='http://broker.test';
  const fixtureFiles=new Set(['/run/secrets/manager_key','/run/secrets/broker_key','/run/secrets/postgres_password']);
  process.env.POSTGRES_PASSWORD_FILE='/run/secrets/postgres_password';
  const readFile=fs.readFileSync;
  const reader=t.mock.method(fs,'readFileSync',(path,...rest)=>fixtureFiles.has(path)?'fixture':readFile(path,...rest));
  syncBuiltinESMExports();
  t.after(()=>{reader.mock.restore();syncBuiltinESMExports();});
  t.mock.method(pg.Pool.prototype,'connect',async()=>({query:async()=>({rows:[]}),release(){}}));

  let stored, latestStatus, brokerCalls, managerCalls, brokerStatus, managerResponse, beforeRead;
  function reset(){
    stored=undefined; beforeRead=undefined; latestStatus=undefined; brokerCalls=0; managerCalls=0;
    brokerStatus='connected'; managerResponse=()=>Response.json({status:'running'});
  }
  t.mock.method(pg.Pool.prototype,'query',async(sql,args)=>{
    if(sql.startsWith('SELECT s.id AS session_id'))return {rows:[{id:'owner',csrf_token:'csrf'}]};
    if(sql.startsWith('SELECT * FROM workspaces WHERE id='))return {rows:[{id:wid}]};
    if(sql.startsWith('SELECT * FROM codex_threads WHERE id='))return {rows:[{id:tid,codex_thread_id:'native',planning:false}]};
    if(sql.includes('FROM turn_requests WHERE workspace_id=')){const rows=stored?[stored]:[];await beforeRead?.();return {rows};}
    if(sql.startsWith('INSERT INTO turn_requests')){if(stored)return {rows:[]};stored={thread_id:tid};return {rows:[stored]};}
    if(sql.startsWith('UPDATE turn_requests SET status=\'accepted\'')){stored.response=args[0];return {rows:[]};}
    if(sql.startsWith('UPDATE workspaces SET status=')){latestStatus=args?.[0];return {rows:[]};}
    if(sql.startsWith('UPDATE archive_transfers')||sql.startsWith('UPDATE workspaces SET last_active_at=')||sql.startsWith('UPDATE codex_threads SET last_used_at=')||sql.startsWith('INSERT INTO audit_log'))return {rows:[]};
    throw new Error('Unexpected fixture query: '+sql);
  });
  t.mock.method(globalThis,'fetch',async(url,options)=>{
    if(new URL(url).hostname==='broker.test'){brokerCalls++;return Response.json({status:brokerStatus});}
    assert.equal(new URL(url).hostname,'manager.test');managerCalls++;
    return managerResponse(options);
  });
  // Exercise the registered HTTP routes without binding a port or opening real storage.
  let app;
  const init=channel('fastify.initialization');
  const capture=({fastify})=>{app=fastify;fastify.listen=async()=>fastify.ready();};
  init.subscribe(capture);
  try{await import('../apps/control-plane/src/index.ts');}finally{init.unsubscribe(capture);}
  t.after(()=>app.close());
  function post(path,payload){
    return app.inject({url:'/api/workspaces/'+wid+path,method:'POST',payload,
      headers:{origin,'x-csrf-token':'csrf',cookie:'smaartex_session=fixture'}});
  }
  const turn=()=>post('/codex/threads/'+tid+'/turn',{text:'synthetic task',requestId});
  await t.test('invalid manager JSON cannot acknowledge start or persist running',async()=>{
    reset();managerResponse=()=>new Response('incomplete {');
    const result=await post('/start',{});
    assert.equal(result.statusCode,502);
    assert.equal(latestStatus,undefined);
  });
  await t.test('a lifecycle acknowledgement requires the expected state',async()=>{
    for(const [path,wrongStatus] of [['/start','stopped'],['/stop','running']]){
      for(const malformed of [null,[],{},true,{status:wrongStatus}]){
        reset();managerResponse=()=>Response.json(malformed);
        assert.equal((await post(path,{})).statusCode,502);
        assert.equal(latestStatus,undefined);
      }
    }
    reset();managerResponse=()=>Response.json({status:'stopped'});
    assert.equal((await post('/stop',{})).statusCode,200);assert.equal(latestStatus,'stopped');
  });
  await t.test('well formed manager result and upstream rejection preserve status',async()=>{
    reset();
    assert.equal((await post('/start',{})).statusCode,200);assert.equal(latestStatus,'running');
    reset();managerResponse=()=>Response.json({error:'busy'},{status:409});
    assert.equal((await post('/start',{})).statusCode,409);assert.equal(latestStatus,undefined);
  });
  await t.test('accepted turn replays from storage after broker becomes unavailable',async()=>{
    reset();
    managerResponse=({body})=>JSON.parse(body).method==='thread/resume'?Response.json({thread:{id:'native'}}):Response.json({turn:{id:'turn-fixture'}});
    const original=await turn();assert.equal(original.statusCode,200);assert.equal(managerCalls,2);
    brokerStatus='disconnected';
    const replay=await turn();assert.equal(replay.statusCode,200);assert.deepEqual(replay.json(),original.json());
    assert.equal(managerCalls,2);assert.equal(brokerCalls,1);
  });
  await t.test('two first submissions with identical keys dispatch a single turn',async()=>{
    reset();
    const sync=Promise.withResolvers();let count=0;
    beforeRead=async()=>{if(++count===2)sync.resolve();await sync.promise;};
    let starts=0;
    managerResponse=({body})=>{
      if(JSON.parse(body).method==='thread/resume')return Response.json({thread:{id:'native'}});
      starts++;return Response.json({turn:{id:'turn-fixture'}});
    };
    const results=await Promise.all([turn(),turn()]);
    assert.ok(results.some(r=>r.statusCode===200));
    assert.ok(results.every(r=>[200,409].includes(r.statusCode)));
    assert.equal(starts,1);
    assert.deepEqual((await turn()).json(),stored.response);
  });
  await t.test('new unavailable turns do not reserve a request; pending same-key requests do not dispatch',async()=>{
    reset();brokerStatus='rate_limited';assert.equal((await turn()).statusCode,429);assert.equal(stored,undefined);
    brokerStatus='connected';stored={thread_id:tid,response:null};assert.equal((await turn()).statusCode,409);
    assert.equal(managerCalls,0);
  });
});
