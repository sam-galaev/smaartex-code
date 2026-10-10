import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {spawn} from 'node:child_process';
import {randomBytes} from 'node:crypto';

test('OAuth FIXTURE validates signed grants, serializes rotation, streams SSE and disconnects during refresh',{timeout:20000},async()=>{
 const dir=await fs.mkdtemp(path.join(os.tmpdir(),'smaartex-oauth-fixture-')),key=randomBytes(32).toString('hex');
 await fs.writeFile(path.join(dir,'key'),key,{mode:0o600});await fs.writeFile(path.join(dir,'vault-key'),randomBytes(32),{mode:0o600});
 const proc=spawn(process.execPath,['--import',new URL('./fixtures/oauth-fetch.mjs',import.meta.url).pathname,new URL('../services/auth-broker/index.mjs',import.meta.url).pathname],{env:{...process.env,SECRET_DIR:path.join(dir,'vault'),BROKER_KEY_FILE:path.join(dir,'key'),VAULT_KEY_FILE:path.join(dir,'vault-key'),BROKER_ADMIN_PORT:'28082',BROKER_INFERENCE_PORT:'28083',BROKER_CALLBACK_PORT:'21455'},stdio:['ignore','pipe','pipe']});
 let output='';proc.stdout.on('data',c=>output+=c);proc.stderr.on('data',c=>output+=c);
 const admin='http://127.0.0.1:28082',inference='http://127.0.0.1:28083',headers={Authorization:`Bearer ${key}`,'Content-Type':'application/json'};
 const post=(route,data={})=>fetch(admin+route,{method:'POST',headers,body:JSON.stringify(data)});
 try{
  await new Promise((resolve,reject)=>{const t=setTimeout(()=>reject(new Error('Fixture startup timeout')),10000);proc.stdout.once('data',()=>{clearTimeout(t);resolve();});proc.once('exit',()=>{clearTimeout(t);reject(new Error('Fixture exited'));});});
  for(let attempt=0;;attempt++){try{await fetch('http://127.0.0.1:28082/status');break;}catch(e){if(attempt>=100)throw e;await new Promise(r=>setTimeout(r,50));}}
  const flow=await (await post('/connect',{mode:'siwc'})).json(),url=new URL(flow.authorizationUrl);
  const code=Buffer.from(JSON.stringify({nonce:url.searchParams.get('nonce')})).toString('base64url');
  const callback=new URL('http://127.0.0.1:21455/auth/callback');callback.searchParams.set('state',url.searchParams.get('state'));callback.searchParams.set('client_id','oaiapp_fixture');callback.searchParams.set('code',code);
  assert.equal((await fetch(callback)).status,200);
  const status=await (await fetch(admin+'/status',{headers})).json();assert.equal(status.status,'connected');assert.equal(status.email,'fixture@example.test');assert.equal(JSON.stringify(status).includes('fixture-refresh'),false);
  const models=await Promise.all(Array.from({length:8},()=>fetch(inference+'/v1/models').then(r=>r.json())));assert.ok(models.every(x=>x.fixture.refreshCount===1),'Concurrent requests must use one rotating refresh owner');
  const proof=(await (await fetch(admin+'/status',{headers})).json()).lastRefreshProof;assert.equal(proof.accessTokenRotated,true);assert.equal(proof.refreshTokenRotated,true);assert.ok(Number.isFinite(Date.parse(proof.at)));assert.deepEqual(Object.keys(proof).sort(),['accessTokenRotated','at','refreshTokenRotated']);
  const streamed=await fetch(inference+'/v1/responses',{method:'POST',headers:{'Content-Type':'application/json',Authorization:'Bearer attacker-controlled'},body:JSON.stringify({model:'gpt-6-astra',store:false,stream:true,input:[{role:'user',content:'test-fixture:normal'}],tools:[]})});assert.equal(streamed.status,200);assert.equal(streamed.headers.get('x-request-id'),'test-request-id');assert.equal(await streamed.text(),'event: test.fixture\ndata: {"sequence":0}\n\nevent: test.fixture\ndata: {"sequence":1}\n\nevent: test.fixture\ndata: {"sequence":2}\n\n');
  const alias=await fetch(inference+'/v1/responses',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({model:'gpt-6-astra',store:false,stream:true,input:[{role:'user',content:'test-fixture:alias'}],tools:[]})});const aliasText=await alias.text();assert.match(aliasText,/"namespace":"collaboration"/);assert.ok(!aliasText.includes('workspace_agents'),'SSE tool aliases must be translated even with application/json content type');
  const invalid=await fetch(inference+'/v1/responses',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({model:'gpt-6-astra',store:false,stream:true,input:[],tools:[{type:'mcp',server_url:'http://internal'}]})});assert.equal(invalid.status,403);
  const cancelStream=await fetch(inference+'/v1/responses',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({model:'gpt-6-astra',store:false,stream:true,input:[{role:'user',content:'test-fixture:cancel'}],tools:[]})});const reader=cancelStream.body.getReader();await reader.read();await reader.cancel();await new Promise(r=>setTimeout(r,70));const cancelStatus=await (await fetch(inference+'/v1/models')).json();assert.ok(cancelStatus.fixture.canceledStreams>=1,'Closing client stream must cancel upstream body');
  const limited=await fetch(inference+'/v1/responses',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({model:'gpt-6-astra',store:false,stream:true,input:[{role:'user',content:'test-fixture:rate-limit'}],tools:[]})});assert.equal(limited.status,429);const cooldown=await (await fetch(admin+'/status',{headers})).json();assert.equal(cooldown.status,'rate_limited');assert.ok(Date.parse(cooldown.retryAt)>Date.now());await new Promise(r=>setTimeout(r,1100));assert.equal((await (await fetch(admin+'/status',{headers})).json()).status,'connected','Retry-After expiry must allow a fresh turn');
  for(const [model,expected]of [['fixture-stream-quota','usage_limit'],['fixture-stream-rate','rate_limited']]){
   const failure=await fetch(inference+'/v1/responses',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({model:'gpt-6-astra',store:false,stream:true,input:[{role:'user',content:`test-fixture:${model}`}],tools:[]})});assert.equal(failure.status,200);assert.match(await failure.text(),/response.failed/);
   const quota=await (await fetch(admin+'/status',{headers})).json();assert.equal(quota.status,expected);assert.equal(quota.connected,true);assert.equal(quota.credentialStatus,'connected');assert.ok(Date.parse(quota.retryAt)>Date.now());assert.equal(JSON.stringify(quota).includes('Fixture private error text'),false);
   await fetch(inference+'/v1/models');assert.equal((await (await fetch(admin+'/status',{headers})).json()).status,expected,'GET models must not erase a streaming quota error');
   assert.equal((await post('/refresh')).status,200);assert.equal((await (await fetch(admin+'/status',{headers})).json()).status,expected,'OAuth rotation must not erase a streaming quota error');
   const blocked=await fetch(inference+'/v1/responses',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({model:'gpt-6-astra',store:false,stream:true,input:[{role:'user',content:'test-fixture:blocked'}],tools:[]})});assert.equal(blocked.status,429);assert.ok(Number(blocked.headers.get('retry-after'))>=1);assert.equal((await blocked.json()).error.type,expected);
   await new Promise(r=>setTimeout(r,1100));assert.equal((await (await fetch(admin+'/status',{headers})).json()).status,'connected','Bounded quota cooldown must permit a later retry');
  }
  const refresh=post('/refresh');await new Promise(r=>setTimeout(r,20));const disconnected=await post('/disconnect');assert.equal(disconnected.status,200);assert.equal((await disconnected.json()).remoteRevocationConfirmed,true);await refresh;
  const after=await (await fetch(admin+'/status',{headers})).json();assert.equal(after.status,'disconnected');assert.equal((await fetch(inference+'/v1/models')).status,503);await assert.rejects(()=>fs.stat(path.join(dir,'vault/oauth-record')));
  const again=await (await post('/connect',{mode:'siwc'})).json();assert.equal(new URL(again.authorizationUrl).searchParams.get('client_id'),'oaiapp_fixture','Reconnect must reuse registration');
  const againUrl=new URL(again.authorizationUrl),lateCallback=new URL('http://127.0.0.1:21455/auth/callback');lateCallback.searchParams.set('state',againUrl.searchParams.get('state'));lateCallback.searchParams.set('client_id','oaiapp_fixture');lateCallback.searchParams.set('code',Buffer.from(JSON.stringify({nonce:againUrl.searchParams.get('nonce'),delay:150})).toString('base64url'));
  const late=fetch(lateCallback);await new Promise(r=>setTimeout(r,20));await post('/cancel');assert.equal((await late).status,400,'Canceled in-flight callback must not reconnect');assert.equal((await (await fetch(admin+'/status',{headers})).json()).status,'disconnected');
  assert.equal(output.includes('fixture-refresh'),false);assert.equal(output.includes('fixture@example.test'),false);assert.equal(output.includes(code),false);
 }finally{proc.kill('SIGTERM');await new Promise(r=>proc.once('exit',r));await fs.rm(dir,{recursive:true,force:true});}
});
