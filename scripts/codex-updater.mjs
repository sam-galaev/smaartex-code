import Docker from 'dockerode';
import fs from 'node:fs/promises';
import path from 'node:path';
import {spawn} from 'node:child_process';
import {createHash} from 'node:crypto';
import {auditImage} from './audit-codex-image.mjs';
import {updateWindow} from '../packages/shared/update-window.ts';
const root=process.env.SMAARTEX_DATA_ROOT||'/srv/smaartex-code',docker=new Docker();
const stateFile=path.join(root,'manager/codex-releases.json');
const key=(await fs.readFile(path.join(root,'secrets/app/manager_key'),'utf8')).trim();
const bootstrap=process.argv.includes('--bootstrap');
async function endpoint(name,port){const c=await docker.getContainer(name).inspect();const net=Object.entries(c.NetworkSettings.Networks).find(([n])=>n==='smaartex-app');if(!net)throw Error('Private application network unavailable');return `http://${net[1].IPAddress}:${port}`;}
const manager=await endpoint('smaartex-manager',3002),control=await endpoint('smaartex-control',3001);
async function request(base,url,method='GET',body){const res=await fetch(base+url,{method,headers:{authorization:`Bearer ${key}`,'content-type':'application/json'},...(body?{body:JSON.stringify(body)}:{}),signal:AbortSignal.timeout(120000)});const data=await res.json();if(!res.ok)throw Error(data.error||'Update service unavailable');return data;}
let state={};try{state=JSON.parse(await fs.readFile(stateFile,'utf8'));}catch(e){if(e.code!=='ENOENT')throw e;}
async function save(){await fs.mkdir(path.dirname(stateFile),{recursive:true,mode:0o700});const tmp=stateFile+'.tmp';await fs.writeFile(tmp,JSON.stringify(state,null,2)+'\n',{mode:0o600});await fs.rename(tmp,stateFile);}
function run(cmd,args){return new Promise((resolve,reject)=>{const child=spawn(cmd,args,{stdio:'inherit'});child.once('error',reject);child.once('exit',code=>code===0?resolve():reject(Error(`${cmd} failed (${code})`)));});}
try{
 const {users}=await request(control,'/internal/codex-update-schedule');
 await request(manager,'/runtime/update-timezones','PUT',{users});
 const eligible=new Set(users.filter(u=>bootstrap||updateWindow(u.timezone).open).map(u=>u.id));
 if(!eligible.size){console.log('No local Monday update windows are open.');process.exit(0);}
 const health=await request(manager,'/health');
 // Share registry checks across zones, with one-hour retry after transient errors.
 if(bootstrap||!state.lastCheck||Date.now()-Date.parse(state.lastCheck)>3600000){
  state.lastCheck=new Date().toISOString();await save();
  const response=await fetch('https://registry.npmjs.org/@openai%2fcodex/latest',{signal:AbortSignal.timeout(30000)});
  if(!response.ok)throw Error('Official package registry unavailable');
  const pkg=await response.json();if(!/^\d+\.\d+\.\d+$/.test(pkg.version)||pkg.name!=='@openai/codex')throw Error('Expected an official stable Codex package');
  // Verify the actual package bytes against registry integrity before building.
  const tarUrl=new URL(pkg.dist.tarball);if(tarUrl.protocol!=='https:'||tarUrl.hostname!=='registry.npmjs.org')throw Error('Unexpected package origin');
  const tar=await fetch(tarUrl,{signal:AbortSignal.timeout(60000)});if(!tar.ok)throw Error('Package download failed');
  const integrity='sha512-'+createHash('sha512').update(Buffer.from(await tar.arrayBuffer())).digest('base64');
  if(pkg.dist.integrity!==integrity)throw Error('Package integrity mismatch');
  const policyDigest=createHash('sha256');for(const f of ['config.toml','requirements.toml'])policyDigest.update(await fs.readFile(new URL('../docker/workspace/policy/'+f,import.meta.url)));
  const policyHash=policyDigest.digest('hex').slice(0,12);
  if(state.candidate?.version!==pkg.version||state.candidate?.policyHash!==policyHash){
   const image=`smaartex-workspace:${pkg.version}-${policyHash}`;
   await run('docker',['build','--build-arg',`CODEX_VERSION=${pkg.version}`,'--build-arg',`CODEX_INTEGRITY=${integrity}`,'-t',image,'-f','docker/workspace/Dockerfile','.']);
   const audit=await auditImage(image);
   await new Promise((resolve,reject)=>{const child=spawn(process.execPath,['--test','tests/codex-runtime.test.mjs'],{stdio:'inherit',env:{...process.env,CODEX_TEST_IMAGE:image}});child.once('error',reject);child.once('exit',code=>code===0?resolve():reject(Error('Candidate lifecycle test failed')));});
   const built=await docker.getImage(image).inspect();
   state.candidate={version:pkg.version,image,imageId:built.Id,policyHash,...audit};
  }
  delete state.error;await save();
 }
 if(!state.candidate)throw Error('No compatible candidate');
 for(const workspace of health.workspaces.filter(w=>eligible.has(w.ownerId))){
  const result=await request(manager,'/runtime/updates/apply','POST',{workspaceId:workspace.id,bootstrap});
  console.log(JSON.stringify({workspaceId:workspace.id,...result}));
 }
}catch(e){state.error=e.message;await save();console.error('Codex updater: '+e.message);process.exitCode=1;}
