import test from 'node:test';
import assert from 'node:assert/strict';
import {once} from 'node:events';
import {channel} from 'node:diagnostics_channel';
import {syncBuiltinESMExports} from 'node:module';
import fs from 'node:fs';
import pg from 'pg';
import WebSocket,{WebSocketServer} from 'ws';
const id='10000000-0000-4000-8000-000000000001';
const thread='20000000-0000-4000-8000-000000000002';
const origin='http://control.test';
test('workspace idle accounting and safe sleep through registered control endpoints',async t=>{
  const remote=new WebSocketServer({host:'127.0.0.1',port:0});await once(remote,'listening');
  t.after(()=>new Promise(resolve=>{for(const client of remote.clients)client.terminate();remote.close(resolve);}));
  process.env.APP_PUBLIC_URL=origin;process.env.MANAGER_URL='http://127.0.0.1:'+remote.address().port;
  process.env.POSTGRES_PASSWORD_FILE='/run/secrets/postgres_password';
  const read=fs.readFileSync,keys=new Set(['/run/secrets/manager_key','/run/secrets/broker_key','/run/secrets/postgres_password']);
  const shim=t.mock.method(fs,'readFileSync',(path,...rest)=>keys.has(path)?'fixture':read(path,...rest));
  syncBuiltinESMExports();t.after(()=>{shim.mock.restore();syncBuiltinESMExports();});
  const intervals=new Map(),realInterval=globalThis.setInterval;
  t.mock.method(globalThis,'setInterval',(cb,ms,...args)=>{
    if(ms!==30000&&ms!==60000)return realInterval(cb,ms,...args);
    intervals.set(ms,cb);return {unref(){}};
  });
  let queries=[],calls=[],writes=0,status='running',fresh=false,locked=false,busy=false,disableDuringStatus=false,failStop=false,failFile=false,managerStatus='running';
  const watermark='2026-01-01T00:00:00.000Z';
  function reset(){
    queries=[];calls=[];writes=0;status='running';fresh=false;locked=false;busy=false;disableDuringStatus=false;failStop=false;failFile=false;managerStatus='running';
  }
  async function db(sql){
    queries.push(sql);
    if(sql.startsWith('SELECT s.id AS session_id'))return {rows:[{id:'owner',session_id:'session',csrf_token:'csrf'}]};
    if(sql.startsWith('SELECT * FROM workspaces WHERE id='))return {rows:[{id,status,idle_sleep:true}]};
    if(sql.startsWith('SELECT * FROM codex_threads WHERE id='))return {rows:[{id:thread,codex_thread_id:'native',policy_version:1}]};
    if(sql.includes('FROM workspaces WHERE')&&sql.includes('idle_sleep')){
      const eligible=!fresh && status==='running' && !(locked && sql.includes('SKIP LOCKED'));
      return {rows:eligible?[{id}]:[]};
    }
    if(sql.startsWith("UPDATE workspaces SET status='stopped'")){status='stopped';return {rows:[{id}]};}
    if(sql.startsWith('UPDATE workspaces SET') && sql.includes('last_active_at')){
      if(status==='running'||!sql.includes("AND status='running'")){writes++;fresh=true;if(sql.startsWith("UPDATE workspaces SET status='running'"))status='running';}
      return {rows:[]};
    }
    return {rows:[]};
  }
  t.mock.method(pg.Pool.prototype,'connect',async()=>({query:db,release(){}}));
  t.mock.method(pg.Pool.prototype,'query',db);
  t.mock.method(globalThis,'fetch',async(url,options)=>{
    const path=new URL(url).pathname,body=options.body&&JSON.parse(options.body);
    calls.push({path,passive:options.headers['x-smaartex-passive']==='1',body,signal:options.signal});
    if(path.endsWith('/status')){if(disableDuringStatus)fresh=true;return Response.json({status:managerStatus,busy,lastActiveAt:watermark});}
    if(path.endsWith('/file')&&failFile)return Response.json({error:'unavailable'},{status:503});
    if(path.endsWith('/stop'))return failStop?Response.json({error:'unavailable'},{status:503}):Response.json({status:'stopped'});
    if(path.endsWith('/preview-target'))return Response.json({host:'synthetic',port:3000});
    return Response.json({thread:{turns:[]},data:[]});
  });
  let app;const init=channel('fastify.initialization'),capture=({fastify})=>{app=fastify;const listen=fastify.listen.bind(fastify);fastify.listen=()=>listen({host:'127.0.0.1',port:0});};
  init.subscribe(capture);try{await import('../apps/control-plane/src/index.ts');}finally{init.unsubscribe(capture);}
  t.after(()=>app.close());
  const headers={origin,cookie:'smaartex_session=fixture','x-csrf-token':'csrf'};
  const request=(path,method='GET',passive=false,payload)=>app.inject({method,url:'/api/workspaces/'+id+path,headers:{...headers,...(passive?{'x-smaartex-passive':'1'}:{})},payload});
  await t.test('heartbeat, socket open, replay and runtime event do not postpone idle sleep',async()=>{
    reset();const connected=once(remote,'connection');const ws=new WebSocket('ws://127.0.0.1:'+app.server.address().port+'/ws/workspaces/'+id+'/codex',{headers});await once(ws,'open');
    const [peer]=await connected;
    try{
      const delivered=once(ws,'message');peer.send(JSON.stringify({epoch:1}));await delivered;
      const replay=once(peer,'message');ws.send(JSON.stringify({type:'replay',after:1}));await replay;
      await intervals.get(30000)();
      assert.equal(writes,0);
    }finally{const closed=once(ws,'close');ws.close();await closed;}
  });
  await t.test('automatic workbench reads and preview ticket do not refresh activity and carry passive intent',async()=>{
    reset();
    for(const [path,method,marked] of [['/files?type=read&path=README','GET',true],['/files','GET',true],['/changes','GET',false],['/diff?path=README','GET',true],['/preview','GET',false],['/policy','GET',true],['/preview-ticket','POST',false],['/codex/threads/'+thread,'GET',true]]){
      const res=await request(path,method,marked,method==='POST'?{}:undefined);assert.equal(res.statusCode,200,res.body);
      assert.equal(calls.at(-1).passive,true,path);
    }
    assert.equal(writes,0);
  });
  await t.test('ordinary foreground open and save still wake and renew activity',async()=>{
    reset();
    assert.equal((await request('/files?type=read&path=README')).statusCode,200);
    assert.equal((await request('/files?path=README','PUT',false,{content:'saved'})).statusCode,200);
    assert.ok(calls.every(c=>!c.passive));assert.ok(writes>=2);
  });
  await t.test('input activity refreshes running workspace but cannot start stopped workspaces',async()=>{
    reset();assert.equal((await request('/activity','POST',false,{})).statusCode,200);assert.equal(writes,1);
    status='stopped';assert.equal((await request('/activity','POST',false,{})).statusCode,200);
    assert.equal(writes,1);assert.deepEqual(calls,[]);
  });
  await t.test('busy manager, fresh activity during status, locked settings and unacknowledged stop are safe',async()=>{
    for(const condition of ['busy','new_activity','locked','lost_ack']){
      reset();busy=condition==='busy';disableDuringStatus=condition==='new_activity';locked=condition==='locked';failStop=condition==='lost_ack';
      await intervals.get(60000)();assert.equal(status,'running',condition);
      assert.equal(calls.filter(c=>c.path.endsWith('/stop')).length,failStop?1:0,condition);
    }
  });
  await t.test('two sleep/wake cycles keep database status aligned and a failed wake leaves the workspace asleep',async()=>{
    reset();
    for(let cycle=0;cycle<2;cycle++){
      fresh=false;await intervals.get(60000)();assert.equal(status,'stopped');
      failFile=true;assert.equal((await request('/files?type=read&path=README')).statusCode,503);assert.equal(status,'stopped');
      failFile=false;assert.equal((await request('/files?type=read&path=README')).statusCode,200);assert.equal(status,'running');
    }
  });
  await t.test('partial role shutdown never commits stopped based only on aggregate status',async()=>{
    reset();managerStatus='stopped';failStop=true;
    await intervals.get(60000)();assert.equal(status,'running');
    assert.equal(calls.filter(c=>c.path.endsWith('/stop')).length,1);
    failStop=false;await intervals.get(60000)();assert.equal(status,'stopped');
  });
  await t.test('idle stop carries manager snapshot and commits only on acknowledged stop',async()=>{
    reset();await intervals.get(60000)();assert.equal(status,'stopped');
    const stop=calls.find(c=>c.path.endsWith('/stop'));assert.equal(stop.body.expectedLastActiveAt,watermark);
    assert.ok(stop.signal);assert.ok(queries.some(q=>q.includes('FOR UPDATE SKIP LOCKED')));
  });
});
