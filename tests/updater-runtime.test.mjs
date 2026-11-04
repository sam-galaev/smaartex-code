import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import {randomUUID} from 'node:crypto';
import {spawn} from 'node:child_process';
import Docker from 'dockerode';
import {ensureCapabilityImage} from '../services/workspace-manager/src/runtime-images.ts';
const docker=new Docker();
test('real rollout defers busy workspaces, keeps stopped ones stopped and restores files after failure',{timeout:120000},async()=>{
 const root=await fs.mkdtemp(path.join(os.tmpdir(),'smaartex-rollout-')),id=randomUUID(),ownerId=randomUUID(),token=randomUUID();let process;
 const port=await new Promise(resolve=>{const s=net.createServer();s.listen(0,'127.0.0.1',()=>{const p=s.address().port;s.close(()=>resolve(p));});});
 const names={shell:`smaartex-ws-${id}-shell`,agent:`smaartex-ws-${id}-agent`};
 // Run only with isolated service containers (or explicit service-name overrides); never let a test manager attach to production services.
 const releasePath=globalThis.process.env.TEST_CODEX_RELEASE_FILE||'/srv/smaartex-code/manager/codex-releases.json';
 const releases=JSON.parse(await fs.readFile(releasePath,'utf8'));
 const runtimeImage=globalThis.process.env.WORKSPACE_CAPABILITIES_IMAGE||'smaartex-workspace:browser-smoke';
 const baseline=(await docker.getImage('smaartex-workspace:0.161.0-capabilities-v1').inspect()).Id;
 const runtimeBase=(await docker.getImage(runtimeImage).inspect()).Id;
 const baselineEffective=await ensureCapabilityImage(docker,runtimeImage,baseline);
 const target=releases.candidate;
 assert.notEqual(baseline,target.imageId,'Test requires separately built baseline and candidate images');
 const targetEffective=await ensureCapabilityImage(docker,runtimeImage,target.imageId);
 await fs.mkdir(path.join(root,'manager'));await fs.writeFile(path.join(root,'key'),token);
 // Use an unused IPAM slot, and unique container/network names.
 const nets=await docker.listNetworks();let slot=119;
 while(nets.some(n=>n.IPAM?.Config?.some(c=>c.Subnet===`10.203.${slot*2}.0/28`||c.Subnet===`10.203.${slot*2+1}.0/28`)))slot--;
 await fs.writeFile(path.join(root,'manager/registry.json'),JSON.stringify([{id,ownerId,slot,createdAt:new Date().toISOString(),lastActiveAt:new Date().toISOString(),threads:[],agentImage:baseline}]));
 const manifest=path.join(root,'manager/codex-releases.json');await fs.writeFile(manifest,JSON.stringify({candidate:target}));
 async function request(url,body){const r=await fetch(`http://127.0.0.1:${port}${url}`,{method:body?'POST':'GET',headers:{authorization:`Bearer ${token}`,'content-type':'application/json'},...(body?{body:JSON.stringify(body)}:{}),signal:AbortSignal.timeout(30000)});const data=await r.json();if(!r.ok)throw Error(JSON.stringify(data));return data;}
 async function startManager(){const env={...globalThis.process.env,DATA_ROOT:root,MANAGER_KEY_FILE:path.join(root,'key'),PORT:String(port),WORKSPACE_IMAGE:runtimeImage};for(const name of ['EGRESS_CONTAINER','PREVIEW_CONTAINER','BROKER_CONTAINER'])if(globalThis.process.env[name])env[name]=globalThis.process.env[name];process=spawn(globalThis.process.execPath,['--import','tsx','services/workspace-manager/src/index.ts'],{cwd:new URL('../',import.meta.url).pathname,env,stdio:['ignore','ignore','pipe']});let errors='';process.stderr.on('data',c=>errors+=c);for(let i=0;i<100;i++){try{await request('/healthz');return;}catch{if(process.exitCode!==null)throw Error(errors);await new Promise(r=>setTimeout(r,100));}}throw Error('Test manager startup timeout');}
 async function stopManager(){if(process?.exitCode===null){process.kill('SIGTERM');await new Promise(r=>process.once('exit',r));}}
 try{
  await startManager();await request(`/workspaces/${id}/start`,{});
  const home=path.join(root,'workspaces',id,'codex-home');await fs.writeFile(path.join(home,'acceptance-marker'),'PRESERVE');await fs.chown(path.join(home,'acceptance-marker'),1000,1000);
  const shellBefore=(await docker.getContainer(names.shell).inspect()).Id;
  assert.equal((await request('/runtime/updates/apply',{workspaceId:id})).state,'outside_window');
  const exec=await docker.getContainer(names.shell).exec({Cmd:['sleep','3'],User:'1000:1000'});const detached=await exec.start({Detach:true});detached?.destroy?.();
  assert.equal((await request('/runtime/updates/apply',{workspaceId:id,bootstrap:true})).state,'deferred');
  assert.equal((await docker.getContainer(names.agent).inspect()).Image,baselineEffective);
  await new Promise(r=>setTimeout(r,3100));await request(`/workspaces/${id}/stop`,{});
  assert.equal((await request('/runtime/updates/apply',{workspaceId:id,bootstrap:true})).state,'updated');
  const updated=await docker.getContainer(names.agent).inspect();assert.equal(updated.State.Running,false);assert.equal(updated.Image,targetEffective);
  const updatedRegistry=JSON.parse(await fs.readFile(path.join(root,'manager/registry.json'),'utf8'))[0];assert.equal(updatedRegistry.agentImage,target.imageId);assert.deepEqual(updatedRegistry.runtimeImages,{shell:runtimeBase,agent:targetEffective});
  assert.equal((await docker.getContainer(names.shell).inspect()).Id,shellBefore);
  await fs.writeFile(manifest,JSON.stringify({candidate:{...target,imageId:baseline,version:'0.999.0'}}));
  assert.equal((await request('/runtime/updates/apply',{workspaceId:id,bootstrap:true})).state,'rolled_back');
  assert.equal((await docker.getContainer(names.agent).inspect()).Image,targetEffective);assert.equal(await fs.readFile(path.join(home,'acceptance-marker'),'utf8'),'PRESERVE');assert.equal((await fs.stat(path.join(home,'acceptance-marker'))).uid,1000);
  // A durable in-progress journal is recovered before the manager accepts requests.
  await stopManager();const snapshot=path.join(root,'manager','recovery-copy');await fs.cp(home,snapshot,{recursive:true,verbatimSymlinks:true});
  const file=path.join(root,'manager/registry.json'),records=JSON.parse(await fs.readFile(file,'utf8'));
  records[0].agentImage=baseline;records[0].codexVersion='0.999.0';records[0].runtimeImages={shell:runtimeBase,agent:baselineEffective};
  records[0].update={state:'applying',checkedAt:new Date().toISOString(),previousImage:targetEffective,previousAgentSource:target.imageId,previousCodexVersion:target.version,previousRuntimeImages:{shell:runtimeBase,agent:targetEffective},previousPackageState:null,candidateImage:baseline,candidateRuntimeImages:{shell:runtimeBase,agent:baselineEffective},snapshot,wasRunning:false,version:'0.999.0'};
  await fs.writeFile(file,JSON.stringify(records));await fs.writeFile(path.join(home,'acceptance-marker'),'CORRUPTED');
  await startManager();assert.equal((await request(`/workspaces/${id}/status`)).update.state,'rolled_back');assert.equal(await fs.readFile(path.join(home,'acceptance-marker'),'utf8'),'PRESERVE');const recovered=JSON.parse(await fs.readFile(path.join(root,'manager/registry.json'),'utf8'))[0];assert.equal(recovered.agentImage,target.imageId);assert.equal(recovered.codexVersion,target.version);assert.deepEqual(recovered.runtimeImages,{shell:runtimeBase,agent:targetEffective});assert.equal((await docker.getContainer(names.agent).inspect()).Image,targetEffective);
 }finally{
  await stopManager();for(const name of Object.values(names)){await docker.getContainer(name).remove({force:true}).catch(()=>{});const network=docker.getNetwork(name);try{const n=await network.inspect();for(const c of Object.keys(n.Containers||{}))await network.disconnect({Container:c,Force:true});await network.remove();}catch{}}
  await fs.rm(root,{recursive:true,force:true});
 }
});
