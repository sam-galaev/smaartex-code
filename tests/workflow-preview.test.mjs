import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {spawnSync} from 'node:child_process';
const script=readFileSync(new URL('../services/workspace-manager/src/preview-process.py',import.meta.url),'utf8');
test('isolated preview starts, reports readiness and logs, survives client reconnect, stops process group',async()=>{
 const name='smaartex-preview-fixture-'+Date.now();const docker=(args,input)=>{const p=spawnSync('docker',args,{input,encoding:'utf8',timeout:30000});assert.equal(p.status,0,p.stderr);return p.stdout;};
 try{docker(['run','-d','--name',name,'--network','none','--read-only','--cap-drop','ALL','--security-opt','no-new-privileges:true','--tmpfs','/home/dev:rw,uid=1000,gid=1000,mode=700','--tmpfs','/tmp:rw,mode=1777','--user','1000:1000','smaartex-workspace:0.161.0-capabilities-v1','sleep','infinity']);const call=v=>JSON.parse(docker(['exec','-i','-w','/workspace',name,'python3','-c',script],JSON.stringify(v)));
 assert.equal(call({operation:'status'}).result.status,'stopped');assert.equal(call({operation:'start',command:'echo PREVIEW_FIXTURE; python3 -m http.server 3000 --bind 0.0.0.0'}).ok,true);let state;for(let i=0;i<20;i++){state=call({operation:'status'}).result;if(state.status==='running')break;await new Promise(r=>setTimeout(r,100));}assert.equal(state.status,'running');assert.equal(state.managed,true);assert.match(state.log,/PREVIEW_FIXTURE/);assert.equal(call({operation:'start',command:'echo duplicate'}).ok,false);assert.equal(call({operation:'status'}).result.managed,true);assert.equal(call({operation:'stop'}).result.status,'stopped');assert.equal(call({operation:'status'}).result.managed,false);
 }finally{spawnSync('docker',['rm','-f',name],{encoding:'utf8'});}
});
test('preview stop kills a descendant that ignores SIGTERM and reports silent startup failures',async()=>{
 const name='smaartex-preview-stubborn-'+Date.now();const docker=(args,input)=>{const p=spawnSync('docker',args,{input,encoding:'utf8',timeout:30000});assert.equal(p.status,0,p.stderr);return p.stdout;};
 try{docker(['run','-d','--name',name,'--network','none','--read-only','--cap-drop','ALL','--security-opt','no-new-privileges:true','--tmpfs','/home/dev:rw,uid=1000,gid=1000,mode=700','--tmpfs','/tmp:rw,mode=1777','--user','1000:1000','smaartex-workspace:0.161.0-capabilities-v1','sleep','infinity']);const call=v=>JSON.parse(docker(['exec','-i','-w','/workspace',name,'python3','-c',script],JSON.stringify(v)));
 const command="python3 -c 'import signal,http.server; signal.signal(signal.SIGTERM,signal.SIG_IGN); http.server.HTTPServer((\"0.0.0.0\",3000),http.server.SimpleHTTPRequestHandler).serve_forever()'";
 assert.equal(call({operation:'start',command}).ok,true);let state;for(let i=0;i<30;i++){state=call({operation:'status'}).result;if(state.status==='running')break;await new Promise(r=>setTimeout(r,100));}assert.equal(state.status,'running');assert.equal(call({operation:'stop'}).result.status,'stopped');assert.equal(call({operation:'status'}).result.status,'stopped');
 assert.equal(call({operation:'start',command:'exit 9'}).ok,true);for(let i=0;i<30;i++){state=call({operation:'status'}).result;if(state.status==='failed')break;await new Promise(r=>setTimeout(r,100));}assert.equal(state.status,'failed');assert.equal(state.exitCode,9);assert.match(state.log,/кодом 9/);assert.equal(call({operation:'stop'}).result.status,'stopped');
 }finally{spawnSync('docker',['rm','-f',name],{encoding:'utf8'});}
});
