import {constants as fsConstants} from 'node:fs';
import {mkdir,open,readdir,rename,unlink} from 'node:fs/promises';
import {randomUUID} from 'node:crypto';
import path from 'node:path';

const DIR=fsConstants.O_RDONLY|fsConstants.O_DIRECTORY|fsConstants.O_NOFOLLOW|fsConstants.O_CLOEXEC;
const FILE=fsConstants.O_WRONLY|fsConstants.O_CREAT|fsConstants.O_EXCL|fsConstants.O_NOFOLLOW|fsConstants.O_CLOEXEC;
const validUuid=value=>typeof value==='string'&&/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);
const leaf=value=>value&&value!=='.'&&value!=='..'&&!value.includes('/')&&!value.includes('\\')&&!value.includes('\0');
const child=(dir,name)=>`/proc/self/fd/${dir.fd}/${name}`;

async function openDirectory(target){
  if(!path.isAbsolute(target)||target.includes('\0'))throw new Error('UnsafePath');
  const parts=path.resolve(target).split(path.sep).filter(Boolean);let current=await open(path.sep,DIR);
  try{for(const part of parts){if(!leaf(part))throw new Error('UnsafePath');const next=await open(child(current,part),DIR);await current.close();current=next;}const result=current;current=null;return result;}
  finally{await current?.close();}
}
async function ensureDirectory(parent,name){
  if(!leaf(name))throw new Error('UnsafePath');
  let created=false;try{await mkdir(child(parent,name),{mode:0o700});created=true;}catch(error){if(error.code!=='EEXIST')throw error;}
  const dir=await open(child(parent,name),DIR);const info=await dir.stat();
  if(!info.isDirectory()||info.uid!==process.getuid()||(info.mode&0o7777)!==0o700){await dir.close();throw new Error('ManagedPathConflict');}
  if(created)await dir.chmod(0o700);return dir;
}
async function atomicFile(dir,name,content,mode,maxBytes){
  if(!leaf(name)||Buffer.byteLength(content)>maxBytes)throw new Error('InvalidFile');
  const temp=`.tmp-${randomUUID()}`,tmp=child(dir,temp),target=child(dir,name);let done=false;
  try{const file=await open(tmp,FILE,0o600);try{await file.writeFile(content);await file.sync();await file.chmod(mode);}finally{await file.close();}await rename(tmp,target);done=true;await dir.sync();}
  finally{if(!done)await unlink(tmp).catch(()=>{});}
}

let raw='';for await(const chunk of process.stdin){raw+=chunk.toString('utf8');if(Buffer.byteLength(raw)>320*1024)throw new Error('InvalidRequest');}
let input;try{input=JSON.parse(raw);}catch{throw new Error('InvalidRequest');}
if(!input||!validUuid(input.workspaceId)||!['shell','agent'].includes(input.role)||typeof input.token!=='string'||!/^[a-f0-9]{64}$/.test(input.token)||typeof input.clientSource!=='string'||Buffer.byteLength(input.clientSource)>256*1024)throw new Error('InvalidRequest');
const home=await openDirectory(process.env.HOME||'/home/dev');let tools,browser,workspace,role;
try{
  tools=await ensureDirectory(home,'.smaartex-tools');browser=await ensureDirectory(tools,'browser');workspace=await ensureDirectory(browser,input.workspaceId.toLowerCase());role=await ensureDirectory(workspace,input.role);
  const endpoint='http://smaartex-browser:8083';
  const config={version:1,workspace_id:input.workspaceId.toLowerCase(),role:input.role,endpoint,token:input.token};
  await atomicFile(role,'browser-client.mjs',input.clientSource,0o444,256*1024);
  await atomicFile(role,'browser.json',JSON.stringify(config),0o400,4096);
  const clientPath=`/home/dev/.smaartex-tools/browser/${input.workspaceId.toLowerCase()}/${input.role}/browser-client.mjs`;
  const guide=`Managed public-page browser capture is read-only and does not change project files or publish anything.\n\nHelp:\n  node ${clientPath} --help\n\nSubmit a bounded capture with:\n  node ${clientPath} submit\nThen provide JSON on stdin: url (HTTPS), wait_ms (0–30000), scroll_steps (0–10), click_links (up to 3 exact link labels). Use status JOB_ID, artifact JOB_ID, and list to retrieve results. Captured JSON remains unclassified until its schema is verified. Do not put credentials or cookies in URLs.\n`;
  await atomicFile(browser,'README.md',guide,0o444,4096);
  process.stdout.write(JSON.stringify({ok:true,clientPath})+'\n');
}finally{for(const fd of [role,workspace,browser,tools,home])await fd?.close();}
