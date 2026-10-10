// Credential-free preflight against the actual candidate runtime and outgoing wire.
import Docker from 'dockerode';
import http from 'node:http';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {CodexBridge} from '../services/workspace-manager/src/codex.ts';
import {validateResponseRequest} from '../services/auth-broker/policy.mjs';
import {cleanModelCatalog} from '../packages/shared/clean-models.ts';

function declarationShape(body){
  const summarize=tools=>(tools||[]).map(tool=>tool.type==='namespace'?{type:tool.type,name:tool.name,tools:summarize(tool.tools)}:{type:tool.type,name:tool.name||null});
  return {topLevel:summarize(body.tools),additionalTools:(body.input||[]).filter(item=>item.type==='additional_tools').map(item=>summarize(item.tools))};
}

export async function auditImage(image) {
  const docker=new Docker(),dir=await fs.mkdtemp(path.join(os.tmpdir(),'smaartex-candidate-'));
  const captured=new Map();let bridge,container;
  const server=http.createServer(async(req,res)=>{
    const chunks=[];for await(const c of req)chunks.push(c);
    if(req.method==='POST'){
      try {const body=JSON.parse(Buffer.concat(chunks));let result;try{const fixed=['gpt-6-astra','gpt-6-luna'].includes(body.model),checked=validateResponseRequest(body,{requireFixedModel:fixed});result={ok:true,tools:checked.toolNames,...(fixed?{declarations:declarationShape(checked.body)}:{})};}catch(e){result={ok:false,reason:e.message};}captured.set(body.model,result);}catch{}
    }
    res.writeHead(403,{'Content-Type':'application/json'});res.end(JSON.stringify({error:{message:'Candidate capture: inference intentionally disabled',type:'test_capture'}}));
  });
  await new Promise(r=>server.listen(0,'127.0.0.1',r));
  try {
    await fs.chown(dir,1000,1000);
    const config=(await fs.readFile(new URL('../docker/workspace/policy/config.toml',import.meta.url),'utf8')).replace('http://auth-broker:8083/v1',`http://127.0.0.1:${server.address().port}/v1`);
    const requirements=(await fs.readFile(new URL('../docker/workspace/policy/requirements.toml',import.meta.url),'utf8')).replace('http://auth-broker:8083/v1',`http://127.0.0.1:${server.address().port}/v1`);
    for(const [name,content] of [['config.toml',config],['requirements.toml',requirements]])await fs.writeFile(path.join(dir,name),content,{mode:0o444});
    container=await docker.createContainer({Image:image,User:'1000:1000',Cmd:['sleep','infinity'],Env:['HOME=/home/dev','CODEX_HOME=/home/dev/.codex','LOCAL_BROKER_PLACEHOLDER=capture'],HostConfig:{NetworkMode:'host',CapDrop:['ALL'],ReadonlyRootfs:true,SecurityOpt:['no-new-privileges:true'],Binds:[`${dir}/config.toml:/etc/codex/config.toml:ro`,`${dir}/requirements.toml:/etc/codex/requirements.toml:ro`],Tmpfs:{'/tmp':'rw,mode=1777,size=128m','/home/dev/.codex':'rw,uid=1000,gid=1000,size=128m','/workspace':'rw,uid=1000,gid=1000,size=64m'}}});
    await container.start();bridge=new CodexBridge(docker,container,async()=>{});await bridge.start(false);
    let cursor;const models=[];const cursors=new Set();
    do{const page=await bridge.call('model/list',{limit:100,...(cursor?{cursor}:{})});if(!Array.isArray(page.data))throw Error('Invalid model catalog');models.push(...page.data);cursor=page.nextCursor;if(cursor){if(cursors.has(cursor)||cursors.size>=100)throw Error('Invalid model pagination');cursors.add(cursor);}}while(cursor);
    for(const model of cleanModelCatalog(models)){
      const started=await bridge.call('thread/start',{cwd:'/workspace',model:model.model});
      await bridge.call('turn/start',{threadId:started.thread.id,input:[{type:'text',text:'Compatibility capture. No inference will run.',text_elements:[]}]});
      const until=Date.now()+20000;while(!captured.has(model.model)&&Date.now()<until)await new Promise(r=>setTimeout(r,100));
      if(!captured.has(model.model))throw Error(`No capture for ${model.model}: ${JSON.stringify(bridge.events.slice(-3))}`);
      if(!captured.get(model.model).ok)throw Error(`${model.model}: ${captured.get(model.model).reason}`);
      await bridge.call('turn/interrupt',{threadId:started.thread.id,turnId:'unknown'}).catch(()=>{});
    }
    if(!captured.size)throw Error('Empty candidate catalog');
    // Persisted history must survive app-server restart.
    const listed=await bridge.call('thread/list',{limit:100});
    const saved=listed.data?.[0]?.id;if(!saved)throw Error('Missing persisted thread');
    bridge.close();await new Promise(r=>setTimeout(r,500));
    bridge=new CodexBridge(docker,container,async()=>{});await bridge.start(false);
    await bridge.call('thread/resume',{threadId:saved,cwd:'/workspace'});
    return {verifiedAt:new Date().toISOString(),models:[...captured].map(([model,result])=>({model,...result})),inference:'not run; capture endpoint rejects requests'};
  } finally {bridge?.close();await container?.remove({force:true});await new Promise(r=>server.close(r));await fs.rm(dir,{recursive:true,force:true});}
}
if(process.argv[1]===new URL(import.meta.url).pathname){const result=await auditImage(process.argv[2]);console.log(JSON.stringify(result));}
