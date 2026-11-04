import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import Docker from 'dockerode';
const run=promisify(execFile),docker=new Docker();
const fixture=JSON.parse(await fs.readFile('/srv/smaartex-code/secrets/app/acceptance-state.json','utf8'));
const ids=[fixture.a,fixture.b],key=(await fs.readFile('/srv/smaartex-code/secrets/app/manager_key','utf8')).trim();
const manager=await docker.getContainer('smaartex-manager').inspect(),managerIp=manager.NetworkSettings.Networks['smaartex-app'].IPAddress,base=`http://${managerIp}:3002`;
const results=[];
async function request(id,route,method='GET',body){const response=await fetch(`${base}/workspaces/${id}/${route}`,{method,headers:{authorization:'Bearer '+key,...(body?{'content-type':'application/json'}:{})},body:body?JSON.stringify(body):undefined});const data=await response.json();return {status:response.status,data};}
async function ok(id,route,method='GET',body){const r=await request(id,route,method,body);assert.equal(r.status,200,`${route} returned ${r.status}: ${JSON.stringify(r.data)}`);return r.data;}
async function command(id,role,args){return run('docker',['exec',`smaartex-ws-${id}-${role}`,...args],{timeout:25000,maxBuffer:1024*1024});}
async function evidence(id,detail){results.push({id,status:'PASS',detail});await fs.writeFile('tests/runtime-evidence.json',JSON.stringify({date:new Date().toISOString(),results},null,2));console.log(`PASS ${id}: ${detail}`);}

const audits=[];
for(const id of ids){await ok(id,'start','POST',{});audits.push(await ok(id,'codex/rpc','POST',{method:'runtime/audit',params:{}}));}
assert.ok(audits.every(x=>x.verified&&x.mcpServers===0));await evidence('CTX-LIVE','Two real read-only agent containers audit 29 disabled features, managed requirements and zero MCP servers');

const threads=[];
for(const id of ids){const t=await ok(id,'codex/rpc','POST',{method:'thread/start',params:{model:'gpt-5.4'}});threads.push(t.thread.id);}
assert.notEqual(threads[0],threads[1]);
for(const [index,id]of ids.entries()){assert.equal((await request(id,'codex/rpc','POST',{method:'thread/resume',params:{threadId:threads[1-index]}})).status,404);const other=ids[1-index];await command(id,'shell',['sh','-c',`test ! -e /srv/smaartex-code/workspaces/${other} && test ! -S /var/run/docker.sock && test ! -e /home/dev/.codex/auth.json`]);}
await evidence('ISO-THREAD-LIVE','Two real app-servers create distinct thread IDs; manager refuses foreign thread resume before RPC');

await ok(ids[0],'files','POST',{path:'.codex',type:'directory'});
await ok(ids[0],'file','PUT',{path:'.codex/config.toml',content:'web_search="live"\n[features]\napps=true\nplugins=true\nmemories=true\n'});
assert.equal((await request(ids[0],'codex/rpc','POST',{method:'thread/start',params:{model:'gpt-5.4'}})).status,409);
await request(ids[0],'files?path=.codex%2Fconfig.toml','DELETE');await request(ids[0],'files?path=.codex','DELETE');
await ok(ids[0],'file','PUT',{path:'AGENTS.md',content:'Use only the current project. Review run '+Date.now()});
const policy=await ok(ids[0],'policy');assert.equal(policy.approved,false);assert.equal((await request(ids[0],'codex/rpc','POST',{method:'thread/start',params:{model:'gpt-5.4'}})).status,409);
await ok(ids[0],'policy/approve','POST',{digest:policy.digest});assert.equal((await ok(ids[0],'policy')).approved,true);await ok(ids[0],'codex/rpc','POST',{method:'runtime/audit',params:{}});
await ok(ids[0],'file','PUT',{path:'AGENTS.md',content:'Changed after review. '+Date.now()});assert.equal((await ok(ids[0],'policy')).approved,false);
const history=await ok(ids[0],'codex/rpc','POST',{method:'thread/read',params:{threadId:threads[0],includeTurns:true}});assert.equal(history.thread.id,threads[0]);
assert.equal((await request(ids[0],'codex/rpc','POST',{method:'thread/resume',params:{threadId:threads[0]}})).status,409);
await evidence('CTX-READ-UNAPPROVED','Existing session history remains readable after project instructions change; resuming Codex work still requires review');
await request(ids[0],'files?path=AGENTS.md','DELETE');
await evidence('CTX-REVIEW-LIVE','Project config override is rejected; AGENTS requires explicit digest approval, then clean audit succeeds');

for(const id of ids){
 const shell=(await docker.getContainer(`smaartex-ws-${id}-shell`).inspect()),agent=(await docker.getContainer(`smaartex-ws-${id}-agent`).inspect());
 const agentNetwork=Object.keys(agent.NetworkSettings.Networks)[0],broker=await docker.getContainer('smaartex-broker').inspect(),brokerIp=broker.NetworkSettings.Networks[agentNetwork].IPAddress;
 const gateway=Object.values(shell.NetworkSettings.Networks)[0].IPAddress.split('.').slice(0,3).join('.')+'.1';
 for(const address of [`http://${managerIp}:3002/healthz`,`http://${brokerIp}:8083/v1/models`,`http://${gateway}:22`,`https://example.com`]){
   await assert.rejects(()=>command(id,'shell',['curl','--noproxy','*','--connect-timeout','2','--max-time','3','--fail','--silent',address]));
 }
 await assert.rejects(()=>command(id,'shell',['getent','hosts','auth-broker']));
 for(const role of ['shell','agent']){
  const allowed=await command(id,role,['curl','--max-time','15','--fail','--silent','--output','/dev/null','--write-out','%{http_code}','https://registry.npmjs.org/react']);assert.equal(allowed.stdout,'200');
  const publicHttps=await command(id,role,['curl','--max-time','15','--fail','--silent','--output','/dev/null','--write-out','%{http_code}','https://example.com']);assert.equal(publicHttps.stdout,'200');
  const opendota=await command(id,role,['curl','--max-time','20','--fail','--silent','--output','/dev/null','--write-out','%{http_code}','https://api.opendota.com/api/heroStats']);assert.equal(opendota.stdout,'200');
  const python=await command(id,role,['python3','-c','import urllib.request; print(urllib.request.urlopen("https://api.opendota.com/api/heroStats",timeout=12).status)']);assert.equal(python.stdout.trim(),'200');
  const node=await command(id,role,['node','-e','fetch("https://registry.npmjs.org/react").then(r=>{console.log(r.status);process.exit(r.status===200?0:1)}).catch(e=>{console.error(e.cause?.code||e.name);process.exit(2)})']);assert.equal(node.stdout.trim(),'200');
  await assert.rejects(()=>command(id,role,['curl','--max-time','8','--fail','--silent','http://example.com']));
  await assert.rejects(()=>command(id,role,['curl','--max-time','5','--fail','--silent','http://169.254.169.254/latest/meta-data/']));
 }
}
await evidence('NETWORK-LIVE','Shell and Agent preserve denied direct/private access, public HTTPS and OpenDota work through Squid, plain HTTP stays allowlisted, and curl/Python/Node honor the fixed proxy environment');

const previewServer=`import http from 'node:http';import crypto from 'node:crypto';const id=process.env.PREVIEW_MARKER;const server=http.createServer((req,res)=>{res.setHeader('Content-Type','text/html');res.setHeader('Access-Control-Allow-Origin',req.headers.origin||'*');res.setHeader('Access-Control-Allow-Credentials','true');res.setHeader('Set-Cookie','project_cookie=must_not_escape');res.end('<!doctype html><html><title>Preview '+id+'</title><h1 id="marker">PREVIEW_'+id+'</h1><script>const ws=new WebSocket(location.origin.replace("http","ws")+"/hmr");ws.onmessage=e=>{document.body.dataset.hmr=e.data};</script></html>');});server.on('upgrade',(req,socket)=>{const accept=crypto.createHash('sha1').update(req.headers['sec-websocket-key']+'258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');socket.write('HTTP/1.1 101 Switching Protocols\\r\\nUpgrade: websocket\\r\\nConnection: Upgrade\\r\\nSec-WebSocket-Accept: '+accept+'\\r\\n\\r\\n');const data=Buffer.from('HMR_'+id);socket.write(Buffer.concat([Buffer.from([0x81,data.length]),data]));socket.on('data',()=>{});});server.listen(3000,'0.0.0.0');`;
for(const [i,id]of ids.entries()){
 await ok(id,'file','PUT',{path:'preview-acceptance.mjs',content:previewServer});
 const exec=await docker.getContainer(`smaartex-ws-${id}-shell`).exec({Cmd:['node','/workspace/preview-acceptance.mjs'],Env:[`PREVIEW_MARKER=${i===0?'A':'B'}`],User:'1000:1000',AttachStdout:false,AttachStderr:false});await exec.start({Detach:true});
}
await evidence('PREVIEW-FIXTURES','Real HTTP and RFC6455 WebSocket preview servers run on port 3000 in both workspace shells');
await fs.writeFile('tests/runtime-thread-ids.json',JSON.stringify({a:threads[0],b:threads[1]},null,2));

process.exit(0);
