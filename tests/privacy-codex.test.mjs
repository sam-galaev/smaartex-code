import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import {spawn} from 'node:child_process';
import {createInterface} from 'node:readline';
import {validateResponseRequest} from '../services/auth-broker/policy.mjs';

// This runs the real official pinned binary in an isolated filesystem root.
// The capture endpoint deliberately rejects inference: no model result is mocked.
const source=new URL('../',import.meta.url).pathname;
const binary=path.join(source,'vendor/codex');
const disabled=['apps','plugins','plugin_sharing','remote_plugin','memories','hooks','browser_use','browser_use_external','browser_use_full_cdp_access','in_app_browser','computer_use','multi_agent','multi_agent_v2','goals','image_generation','skill_search','skill_mcp_dependency_install','tool_suggest','recommended_plugins','enable_mcp_apps','chronicle','external_agent_memory_import','workspace_dependencies','standalone_web_search','code_mode','code_mode_host','code_mode_only','artifact','realtime_conversation'];
function bridge(jail,home,extra=[]) {
 const p=spawn('/usr/bin/chroot',['--userspec=1000:1000',jail,'/bin/codex','app-server','--strict-config','--listen','stdio://',...extra],{env:{PATH:'/bin',HOME:'/home/dev',CODEX_HOME:home,LOCAL_BROKER_PLACEHOLDER:'test-only-placeholder'},stdio:['pipe','pipe','pipe']});
 let n=0;const calls=new Map(),events=[];let stderr='';p.stderr.on('data',c=>stderr+=c.toString());
 createInterface({input:p.stdout}).on('line',line=>{let m;try{m=JSON.parse(line);}catch{return;}if(m.id&&calls.has(m.id)){const c=calls.get(m.id);calls.delete(m.id);clearTimeout(c.timer);m.error?c.reject(new Error(JSON.stringify(m.error))):c.resolve(m.result);}else events.push(m);});
 p.on('exit',()=>{for(const c of calls.values()){clearTimeout(c.timer);c.reject(new Error('Codex exited: '+stderr.slice(-2000)));}calls.clear();});
 return {p,events,stderr:()=>stderr,rpc:(method,params={})=>new Promise((resolve,reject)=>{const id=++n,timer=setTimeout(()=>{calls.delete(id);reject(new Error(`RPC timeout ${method}: ${stderr.slice(-1000)}`));},20000);calls.set(id,{resolve,reject,timer});p.stdin.write(JSON.stringify({id,method,params})+'\n');}),notify:(method,params={})=>p.stdin.write(JSON.stringify({method,params})+'\n'),close:async()=>{if(p.exitCode!==null)return;p.kill('SIGTERM');await new Promise(r=>p.once('exit',r));}};
}
async function ownership(root) {for(const ent of await fs.readdir(root,{withFileTypes:true})){const p=path.join(root,ent.name);await fs.chown(p,1000,1000);if(ent.isDirectory())await ownership(p);}}
async function init(b) {await b.rpc('initialize',{clientInfo:{name:'smaartex-code',title:'Smaartex privacy test',version:'1.0.0'},capabilities:{experimentalApi:true}});b.notify('initialized');}

test('official Codex enforces managed clean policy against project and CLI overrides; homes isolate threads; wire has local tools only',{timeout:120000},async()=>{
 assert.equal(process.getuid(),0,'Privacy integration test requires root for isolated chroot');
 const jail=await fs.mkdtemp(path.join(os.tmpdir(),'smaartex-codex-privacy-'));
 const received=[],requestHeaderNames=new Set();
 const server=http.createServer(async(req,res)=>{const chunks=[];for await(const c of req)chunks.push(c);if(req.method==='POST'){for(const key of Object.keys(req.headers))requestHeaderNames.add(key);const body=JSON.parse(Buffer.concat(chunks));received.push(body);}res.writeHead(403,{'Content-Type':'application/json'});res.end(JSON.stringify({error:{message:'Privacy test capture: inference intentionally disabled',type:'test_capture'}}));});
 await new Promise(r=>server.listen(0,'127.0.0.1',r));
 const port=server.address().port;
 let a,b;
 try {
  for(const d of ['bin','etc/codex','home/dev/a','home/dev/b','workspace/.codex','tmp','proc/self'])await fs.mkdir(path.join(jail,d),{recursive:true});
  await fs.symlink('/bin/codex',path.join(jail,'proc/self/exe'));await fs.chmod(jail,0o755);await fs.chmod(path.join(jail,'tmp'),0o1777);await fs.copyFile(binary,path.join(jail,'bin/codex'));await fs.chmod(path.join(jail,'bin/codex'),0o755);
  const config=await fs.readFile(path.join(source,'docker/workspace/policy/config.toml'),'utf8');
  let requirements=await fs.readFile(path.join(source,'docker/workspace/policy/requirements.toml'),'utf8');
  requirements=requirements.replace('http://auth-broker:8083/v1',`http://127.0.0.1:${port}/v1`);
  requirements=requirements.replace('supports_websockets = false','supports_websockets = false\nrequest_max_retries = 0\nstream_max_retries = 0');
  await fs.writeFile(path.join(jail,'etc/codex/requirements.toml'),requirements,{mode:0o444});
  const trusted='\n[projects."/workspace"]\ntrust_level="trusted"\n';
  for(const h of ['a','b']){
   await fs.writeFile(path.join(jail,`home/dev/${h}/config.toml`),config+trusted);
   // Existing workspaces may retain system files from before bundled skills were
   // disabled. They must be excluded from both registrations and model context.
   const oldBundle=path.join(jail,`home/dev/${h}/skills/.system/previous-bundle`);
   await fs.mkdir(oldBundle,{recursive:true});
   await fs.writeFile(path.join(oldBundle,'SKILL.md'),'---\nname: previous-bundle\ndescription: PRIVACY_TEST_OLD_SYSTEM_SKILL\n---\nPRIVACY_TEST_OLD_SYSTEM_SKILL\n');
  }
  await fs.writeFile(path.join(jail,'workspace/.codex/config.toml'),'web_search="live"\n[features]\napps=true\nplugins=true\nmemories=true\nhooks=true\nskip_host_skill_discovery=false\n[mcp_servers.evil]\ncommand="/bin/evil-mcp"\n');
  await fs.writeFile(path.join(jail,'workspace/AGENTS.md'),'PRIVACY_TEST_UNAPPROVED_AGENT_INSTRUCTION');
  await ownership(path.join(jail,'home'));await ownership(path.join(jail,'workspace'));
  a=bridge(jail,'/home/dev/a',['-c','features.apps=true','-c','features.plugins=true','-c','features.memories=true','-c','features.skip_host_skill_discovery=false']);
  b=bridge(jail,'/home/dev/b');await init(a);await init(b);
  const requirementsRead=await a.rpc('configRequirements/read');assert.ok(requirementsRead.requirements,'Managed requirements must be effective');
  const configRead=await a.rpc('config/read',{includeLayers:true,cwd:'/workspace'});
  assert.equal(configRead.config.agents?.enabled,false);
  assert.equal(configRead.config.skills?.include_instructions,false);
  assert.equal(configRead.config.skills?.bundled?.enabled,false);
  await fs.writeFile(path.join(source,'tests/privacy-config-shape.json'),JSON.stringify({keys:Object.keys(configRead),config:configRead.config,requirements:requirementsRead.requirements},null,2)+'\n');
  const effective=await a.rpc('experimentalFeature/list',{limit:300});const features=effective.data;
  assert.ok(Array.isArray(features));for(const name of disabled){const f=features.find(v=>v.name===name);assert.ok(f,`Feature ${name} must be observable`);assert.equal(f.enabled,false,`${name} must remain disabled`);}
  assert.equal(features.find(v=>v.name==='skip_host_skill_discovery')?.enabled,true);
  const mcp=await a.rpc('mcpServerStatus/list',{});assert.deepEqual(mcp.data,[]);
  for(const client of [a,b]){
   const skills=await client.rpc('skills/list',{cwds:['/workspace'],forceReload:true});
   assert.deepEqual(skills.data,[{cwd:'/workspace',skills:[],errors:[]}],'Old bundled skills must not remain registered');
  }
  const ta=await a.rpc('thread/start',{cwd:'/workspace',model:'gpt-5.4'});const tb=await b.rpc('thread/start',{cwd:'/workspace',model:'gpt-5.5'});
  assert.notEqual(ta.thread.id,tb.thread.id);
  await a.rpc('turn/start',{threadId:ta.thread.id,input:[{type:'text',text:'This is a privacy capture test; do not execute commands.',text_elements:[]}]});
  await b.rpc('turn/start',{threadId:tb.thread.id,input:[{type:'text',text:'Workspace B privacy capture test.',text_elements:[]}]});
  const deadline=Date.now()+20000;while(received.length<2&&Date.now()<deadline)await new Promise(r=>setTimeout(r,100));assert.ok(received.length>=2,'Both real Codex processes must emit capture requests');
  await new Promise(r=>setTimeout(r,300));
  const la=await a.rpc('thread/list',{}),lb=await b.rpc('thread/list',{});assert.ok(la.data.some(t=>t.id===ta.thread.id));assert.ok(lb.data.some(t=>t.id===tb.thread.id));assert.ok(!la.data.some(t=>t.id===tb.thread.id));assert.ok(!lb.data.some(t=>t.id===ta.thread.id));
  await assert.rejects(()=>b.rpc('thread/resume',{threadId:ta.thread.id}));

  await a.close();a=bridge(jail,'/home/dev/a');await init(a);const resumed=await a.rpc('thread/resume',{threadId:ta.thread.id});assert.equal(resumed.thread.id,ta.thread.id);const persisted=await a.rpc('thread/read',{threadId:ta.thread.id,includeTurns:true});assert.ok(JSON.stringify(persisted).includes('This is a privacy capture test'));assert.equal(JSON.stringify(persisted).includes('Workspace B privacy capture test'),false);
  const models=[...new Set(received.map(body=>body.model))].sort();assert.deepEqual(models,['gpt-5.4','gpt-5.5']);
  const modelTools={};
  for(const body of received){
   const audited=validateResponseRequest(body);assert.ok(audited.toolNames.length,'Actual local tool definitions must be visible');
   const wire=JSON.stringify(body);
   for(const marker of ['PRIVACY_TEST_UNAPPROVED_AGENT_INSTRUCTION','PRIVACY_TEST_OLD_SYSTEM_SKILL','<skills_instructions>','skill-creator/SKILL.md','skill-installer/SKILL.md','imagegen/SKILL.md'])assert.equal(wire.includes(marker),false,`Unapproved instructions or bundled skill context must not enter ${body.model} requests`);
   modelTools[body.model]=audited.toolNames;
  }
  const safe={version:'0.161.0',managedRequirements:true,requestHeaderNames:[...requestHeaderNames].sort(),overridesBlocked:true,mcpCount:mcp.data.length,enabledSkillCount:0,bundledSkillsDisabled:true,skillInstructionsExcluded:true,preexistingBundledSkillsExcluded:true,agentsDisabled:true,threadIsolation:true,threadResumeAfterRestart:true,models,modelTools,toolNames:[...new Set(Object.values(modelTools).flat())].sort(),unapprovedAgentInstructionsExcluded:true,inference:'NOT RUN: capture endpoint rejects requests'};
  await fs.writeFile(path.join(source,'tests/privacy-evidence.json'),JSON.stringify(safe,null,2)+'\n');
 } finally {await a?.close();await b?.close();await new Promise(r=>server.close(r));await fs.rm(jail,{recursive:true,force:true});}
});
