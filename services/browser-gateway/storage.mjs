import {constants as fsConstants} from 'node:fs';
import {lstat,mkdir,open,readdir,rename,rmdir,stat,statfs,unlink} from 'node:fs/promises';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {BROWSER_JOB_LIMITS,BrowserGatewayError} from './protocol.mjs';

const DIR_FLAGS=fsConstants.O_RDONLY|fsConstants.O_DIRECTORY|fsConstants.O_NOFOLLOW|fsConstants.O_CLOEXEC;
const READ_FLAGS=fsConstants.O_RDONLY|fsConstants.O_NOFOLLOW|fsConstants.O_CLOEXEC;
const FILE_FLAGS=fsConstants.O_WRONLY|fsConstants.O_CREAT|fsConstants.O_EXCL|fsConstants.O_NOFOLLOW|fsConstants.O_CLOEXEC;
const uuidPattern=/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const safeLeaf=value=>typeof value==='string'&&value.length>0&&value!=='.'&&value!=='..'&&!value.includes('/')&&!value.includes('\\')&&!value.includes('\0');
const procPath=(directory,name)=>`/proc/self/fd/${directory.fd}/${name}`;

async function removeEntry(parent,name,{depth=0,budget={entries:0}}={}){
  if(!safeLeaf(name))throw new BrowserGatewayError('UnsafePath',400);
  if(++budget.entries>4096||depth>4)throw new BrowserGatewayError('SpoolCleanupLimit',507);
  const target=procPath(parent,name);
  let info;try{info=await lstat(target);}catch(error){if(error.code==='ENOENT')return;throw error;}
  if(info.isDirectory()&&!info.isSymbolicLink()){
    const child=await open(target,DIR_FLAGS);
    try{for(const entry of await readdir(procPath(child,'')))await removeEntry(child,entry,{depth:depth+1,budget});}
    finally{await child.close();}
    await rmdir(target);
  }else await unlink(target);
}

export async function cleanupJobSpoolDirectory(spoolDirectory){
  const directory=await openAbsoluteDirectoryNoFollow(spoolDirectory);
  try{for(const entry of await readdir(procPath(directory,'')))await removeEntry(directory,entry);}
  finally{await directory.close();}
  const parent=await openAbsoluteDirectoryNoFollow(path.dirname(path.resolve(spoolDirectory)));
  try{await rmdir(procPath(parent,path.basename(path.resolve(spoolDirectory))));}
  finally{await parent.close();}
}

export async function cleanupAllJobSpools(spoolRoot){
  const root=await openAbsoluteDirectoryNoFollow(spoolRoot);let removed=0;
  try{
    for(const workspaceId of await readdir(procPath(root,''))){
      if(!uuidPattern.test(workspaceId))continue;
      let workspace;try{workspace=await open(procPath(root,workspaceId),DIR_FLAGS);}catch(error){if(['ENOENT','ELOOP','ENOTDIR'].includes(error.code))continue;throw error;}
      try{for(const jobId of await readdir(procPath(workspace,''))){if(!uuidPattern.test(jobId))continue;await cleanupJobSpoolDirectory(`${path.resolve(spoolRoot)}/${workspaceId}/${jobId}`);removed+=1;}}
      finally{await workspace.close();}
    }
  }finally{await root.close();}
  return removed;
}

export async function clearBrowserStore(rootPath){
  let root;try{root=await openAbsoluteDirectoryNoFollow(rootPath);}catch(error){if(error.code==='ENOENT')return 0;throw error;}
  let removed=0;
  try{
    for(const workspaceId of await readdir(procPath(root,''))){
      if(!uuidPattern.test(workspaceId))continue;
      let workspace;try{workspace=await open(procPath(root,workspaceId),DIR_FLAGS);}catch(error){if(['ENOENT','ELOOP','ENOTDIR'].includes(error.code))continue;throw error;}
      try{for(const name of await readdir(procPath(workspace,''))){await removeEntry(workspace,name);removed+=1;}}
      finally{await workspace.close();}
    }
  }finally{await root.close();}
  return removed;
}

/** Opens every path component without following symlinks (including parents). */
export async function openAbsoluteDirectoryNoFollow(target){
  if(typeof target!=='string'||!path.isAbsolute(target)||target.includes('\0'))throw new BrowserGatewayError('UnsafePath',400);
  const resolved=path.resolve(target),parts=resolved.split(path.sep).filter(Boolean);
  let current=await open(path.sep,DIR_FLAGS);
  try{
    for(const part of parts){
      if(!safeLeaf(part))throw new BrowserGatewayError('UnsafePath',400);
      const next=await open(procPath(current,part),DIR_FLAGS);
      await current.close();current=next;
    }
    const result=current;current=null;return result;
  }finally{await current?.close();}
}

async function ensureManagedDirectory(parent,name,{mode=0o711,uid=0,gid=0,mustBeNew=false}={}){
  if(!safeLeaf(name))throw new BrowserGatewayError('UnsafePath',400);
  const target=procPath(parent,name);
  let created=false;
  try{await mkdir(target,{mode});created=true;}catch(error){if(error.code!=='EEXIST')throw error;if(mustBeNew)throw new BrowserGatewayError('ManagedPathConflict',409);}
  const handle=await open(target,DIR_FLAGS);
  const info=await handle.stat();
  if(!info.isDirectory()){await handle.close();throw new BrowserGatewayError('UnsafePath',409);}
  if(created){if(uid!==undefined&&gid!==undefined)await handle.chown(uid,gid);if(mode!==undefined)await handle.chmod(mode);}
  else if(info.uid!==uid||info.gid!==gid||(info.mode&0o7777)!==mode){await handle.close();throw new BrowserGatewayError('ManagedPathConflict',409);}
  return handle;
}

async function atomicWriteAt(directory,name,data,{mode=0o600,uid,gid,maxBytes=10*1024*1024}={}){
  if(!safeLeaf(name))throw new BrowserGatewayError('UnsafePath',400);
  const contents=Buffer.isBuffer(data)?data:Buffer.from(String(data));
  if(contents.length>maxBytes)throw new BrowserGatewayError('ArtifactTooLarge',413);
  const target=procPath(directory,name);
  try{
    const existing=await lstat(target);
    if(existing.isSymbolicLink()||!existing.isFile())throw new BrowserGatewayError('UnsafePath',409);
  }catch(error){if(error.code!=='ENOENT')throw error;}
  const temporary=procPath(directory,`.tmp-${randomUUID()}`);
  let installed=false;
  try{
    const handle=await open(temporary,FILE_FLAGS,0o600);
    try{
      await handle.writeFile(contents);await handle.sync();
      if(uid!==undefined&&gid!==undefined)await handle.chown(uid,gid);
      await handle.chmod(mode);
    }finally{await handle.close();}
    // rename replaces a final symlink itself; it never follows that symlink.
    await rename(temporary,target);installed=true;await directory.sync();
  }finally{if(!installed)await unlink(temporary).catch(()=>{});}
}

async function readRegularAt(directory,name,maxBytes){
  if(!safeLeaf(name))throw new BrowserGatewayError('UnsafePath',400);
  const handle=await open(procPath(directory,name),READ_FLAGS);
  try{
    const info=await handle.stat();
    if(!info.isFile()||info.size<0||info.size>maxBytes)throw new BrowserGatewayError(info.size>maxBytes?'ArtifactTooLarge':'UnsafePath',413);
    const content=await handle.readFile();if(content.length>maxBytes)throw new BrowserGatewayError('ArtifactTooLarge',413);return content;
  }finally{await handle.close();}
}

/** Install only beneath the existing, validated per-workspace role home bind. */
export async function installManagedClientFiles({workspaceRoot='/srv/smaartex-code/workspaces',workspaceId,role,homeSource,clientSource,endpoint='http://smaartex-browser:8083',token}){
  if(!uuidPattern.test(workspaceId)||!['shell','agent'].includes(role)||typeof token!=='string'||!/^[a-f0-9]{64}$/.test(token)||typeof clientSource!=='string')throw new BrowserGatewayError('InvalidIdentity');
  const expected=path.join(path.resolve(workspaceRoot),workspaceId,`${role}-home`);
  if(path.resolve(homeSource)!==expected)throw new BrowserGatewayError('WorkspaceHomeInvalid',409);
  const home=await openAbsoluteDirectoryNoFollow(expected);
  let toolDir,browserDir,workspaceDir,roleDir;
  try{
    toolDir=await ensureManagedDirectory(home,'.smaartex-tools',{mode:0o711,uid:0,gid:0});
    browserDir=await ensureManagedDirectory(toolDir,'browser',{mode:0o711,uid:0,gid:0});
    workspaceDir=await ensureManagedDirectory(browserDir,workspaceId.toLowerCase(),{mode:0o711,uid:0,gid:0});
    roleDir=await ensureManagedDirectory(workspaceDir,role,{mode:0o711,uid:0,gid:0});
    const config={version:1,workspace_id:workspaceId.toLowerCase(),role,endpoint,token};
    await atomicWriteAt(roleDir,'browser-client.mjs',clientSource,{mode:0o555,uid:0,gid:0,maxBytes:256*1024});
    await atomicWriteAt(roleDir,'browser.json',JSON.stringify(config),{mode:0o400,uid:1000,gid:1000,maxBytes:4096});
    const clientPath=path.join('/home/dev/.smaartex-tools/browser',workspaceId.toLowerCase(),role,'browser-client.mjs');
    const guide=`Managed public-page browser capture is available in this environment. It is read-only and does not change project files or publish anything.\n\nHelp:\n  node ${clientPath} --help\n\nSubmit a bounded capture with:\n  node ${clientPath} submit\nThen provide a JSON request on stdin with url (HTTPS), wait_ms (0–30000), scroll_steps (0–10), click_links (up to 3 exact link labels). Use status JOB_ID, artifact JOB_ID, and list to retrieve results. Treat captured JSON as unclassified evidence until its schema and meaning are verified. Do not paste tokens or cookies into URLs.\n`;
    await atomicWriteAt(browserDir,'README.md',guide,{mode:0o444,uid:0,gid:0,maxBytes:4096});
    return {clientPath:`/home/dev/.smaartex-tools/browser/${workspaceId.toLowerCase()}/${role}/browser-client.mjs`,configPath:`/home/dev/.smaartex-tools/browser/${workspaceId.toLowerCase()}/${role}/browser.json`};
  }finally{for(const handle of [roleDir,workspaceDir,browserDir,toolDir,home])await handle?.close();}
}

export async function writeJobSpool({spoolRoot,jobId,workspaceId}){
  if(!uuidPattern.test(jobId)||!uuidPattern.test(workspaceId))throw new BrowserGatewayError('InvalidIdentity');
  const root=await openAbsoluteDirectoryNoFollow(spoolRoot);let workspaceDir,jobDir,outputDir;
  try{
    workspaceDir=await ensureManagedDirectory(root,workspaceId.toLowerCase(),{mode:0o700,uid:1000,gid:1000});
    jobDir=await ensureManagedDirectory(workspaceDir,jobId.toLowerCase(),{mode:0o700,uid:1000,gid:1000,mustBeNew:true});
    const spoolPath=`${path.resolve(spoolRoot)}/${workspaceId.toLowerCase()}/${jobId.toLowerCase()}`;
    outputDir=await ensureManagedDirectory(jobDir,'output',{mode:0o700,uid:1000,gid:1000,mustBeNew:true});
    return {writeRequest:async request=>{
      const payload=JSON.stringify(request);if(Buffer.byteLength(payload)>64*1024)throw new BrowserGatewayError('InvalidRequest',413);
      await atomicWriteAt(jobDir,'request.json',payload,{mode:0o444,uid:0,gid:0,maxBytes:64*1024});
    },path:`${spoolPath}/output`,rootPath:spoolPath,requestPath:`${spoolPath}/request.json`,close:async()=>{await outputDir?.close();await jobDir.close();await workspaceDir.close();await root.close();await cleanupJobSpoolDirectory(spoolPath).catch(error=>{if(error.code!=='ENOENT')throw error;});}};
  }catch(error){await outputDir?.close();await jobDir?.close();await workspaceDir?.close();await root.close();throw error;}
}

export async function readWorkerArtifact(spoolDirectory,{name='capture.json',maxBytes=BROWSER_JOB_LIMITS.artifactBytes}={}){
  const directory=await openAbsoluteDirectoryNoFollow(spoolDirectory);
  try{
    const entries=await readdir(procPath(directory,''));
    if(entries.some(entry=>entry!==name))throw new BrowserGatewayError('UnexpectedWorkerOutput',502);
    const contents=await readRegularAt(directory,name,maxBytes);
    let parsed;try{parsed=JSON.parse(contents.toString('utf8'));}catch{throw new BrowserGatewayError('InvalidWorkerOutput',502);}
    if(!parsed||typeof parsed!=='object'||Array.isArray(parsed))throw new BrowserGatewayError('InvalidWorkerOutput',502);
    return parsed;
  }finally{await directory.close();}
}

export async function createBrowserArtifactStore(root,{now=()=>Date.now(),ttlMs=BROWSER_JOB_LIMITS.artifactTtlMs}={}){
  const parent=await openAbsoluteDirectoryNoFollow(path.dirname(path.resolve(root)));
  const rootHandle=await ensureManagedDirectory(parent,path.basename(path.resolve(root)),{mode:0o700,uid:0,gid:0});
  await parent.close();
  const workspaceDirectory=async workspaceId=>ensureManagedDirectory(rootHandle,workspaceId.toLowerCase(),{mode:0o700,uid:0,gid:0});
  const usage=async()=>{
    let global=0;const perWorkspace=new Map();
    for(const workspaceId of await readdir(procPath(rootHandle,''))){
      if(!uuidPattern.test(workspaceId))continue;
      let directory;try{directory=await open(procPath(rootHandle,workspaceId),DIR_FLAGS);}catch(error){if(['ENOENT','ELOOP','ENOTDIR'].includes(error.code))continue;throw error;}
      try{
        for(const entry of await readdir(procPath(directory,''))){
          if(!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\.json$/i.test(entry))continue;
          let file;try{file=await open(procPath(directory,entry),READ_FLAGS);}catch(error){if(['ENOENT','ELOOP','ENOTDIR'].includes(error.code))continue;throw error;}
          try{
            const info=await file.stat();if(!info.isFile()||info.size>BROWSER_JOB_LIMITS.artifactBytes)continue;
            // mtime is written atomically with the artifact; don't load every
            // body while calculating quota. `read()` enforces the exact expiry.
            if(info.mtimeMs+ttlMs<=now()){await unlink(procPath(directory,entry)).catch(()=>{});continue;}
            global+=info.size;perWorkspace.set(workspaceId,(perWorkspace.get(workspaceId)||0)+info.size);
          }finally{await file.close();}
        }
      }finally{await directory.close();}
    }
    return {global,perWorkspace};
  };
  return {
    async save(workspaceId,jobId,artifact,expiresAt=now()+ttlMs){
      if(!uuidPattern.test(workspaceId)||!uuidPattern.test(jobId))throw new BrowserGatewayError('InvalidIdentity');
      await this.pruneExpired();
      const payload=JSON.stringify({expires_at:expiresAt,artifact});
      const payloadBytes=Buffer.byteLength(payload);if(payloadBytes>BROWSER_JOB_LIMITS.artifactBytes)throw new BrowserGatewayError('ArtifactTooLarge',413);
      const current=await usage(),workspaceBytes=current.perWorkspace.get(workspaceId.toLowerCase())||0;
      if(current.global+payloadBytes>BROWSER_JOB_LIMITS.artifactGlobalBytes||workspaceBytes+payloadBytes>BROWSER_JOB_LIMITS.artifactWorkspaceBytes)throw new BrowserGatewayError('ArtifactQuotaExceeded',507);
      const disk=await statfs(path.resolve(root));
      if(disk.bavail*disk.bsize<2*1024*1024*1024)throw new BrowserGatewayError('ArtifactDiskReserveReached',507);
      const directory=await workspaceDirectory(workspaceId);
      try{await atomicWriteAt(directory,`${jobId.toLowerCase()}.json`,payload,{mode:0o600,uid:0,gid:0,maxBytes:BROWSER_JOB_LIMITS.artifactBytes});}
      finally{await directory.close();}
    },
    async read(workspaceId,jobId){
      if(!uuidPattern.test(workspaceId)||!uuidPattern.test(jobId))throw new BrowserGatewayError('BrowserArtifactNotFound',404);
      let directory;try{directory=await open(procPath(rootHandle,workspaceId.toLowerCase()),DIR_FLAGS);}catch(error){if(['ENOENT','ELOOP','ENOTDIR'].includes(error.code))throw new BrowserGatewayError('BrowserArtifactNotFound',404);throw error;}
      try{
        let bytes;try{bytes=await readRegularAt(directory,`${jobId.toLowerCase()}.json`,BROWSER_JOB_LIMITS.artifactBytes);}catch(error){if(['ENOENT','ELOOP','ENOTDIR'].includes(error.code))throw new BrowserGatewayError('BrowserArtifactNotFound',404);throw error;}
        let record;try{record=JSON.parse(bytes.toString('utf8'));}catch{throw new BrowserGatewayError('BrowserArtifactUnavailable',410);}
        if(typeof record.expires_at!=='number'||record.expires_at<=now())throw new BrowserGatewayError('BrowserArtifactNotFound',404);
        return record.artifact;
      }finally{await directory.close();}
    },
    async pruneExpired(){
      const removed=[];
      for(const workspaceId of await readdir(procPath(rootHandle,''))){
        if(!uuidPattern.test(workspaceId))continue;
        let directory;try{directory=await open(procPath(rootHandle,workspaceId),DIR_FLAGS);}catch{continue;}
        try{
          for(const entry of await readdir(procPath(directory,''))){
            if(!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\.json$/i.test(entry))continue;
            try{const info=await stat(procPath(directory,entry));if(info.isFile()&&info.mtimeMs+ttlMs<=now()){await unlink(procPath(directory,entry));removed.push(`${workspaceId}/${entry.slice(0,-5)}`);}}
            catch(error){if(['ENOENT','ELOOP','ENOTDIR'].includes(error.code))continue;throw error;}
          }
        }finally{await directory.close();}
      }
      await rootHandle.sync();return removed;
    },
    async close(){await rootHandle.close();},
  };
}

const savedStatuses=new Set(['queued','running','completed','failed']);
export async function createBrowserJobStateStore(root,{now=()=>Date.now(),ttlMs=BROWSER_JOB_LIMITS.artifactTtlMs}={}){
  const parent=await openAbsoluteDirectoryNoFollow(path.dirname(path.resolve(root)));
  const rootHandle=await ensureManagedDirectory(parent,path.basename(path.resolve(root)),{mode:0o700,uid:0,gid:0});
  await parent.close();
  const workspaceDirectory=workspaceId=>ensureManagedDirectory(rootHandle,workspaceId.toLowerCase(),{mode:0o700,uid:0,gid:0});
  const validRecord=value=>value&&uuidPattern.test(value.id)&&uuidPattern.test(value.workspaceId)&&['shell','agent'].includes(value.role)&&savedStatuses.has(value.status)&&typeof value.createdAt==='string'&&typeof value.updatedAt==='string'&&typeof value.expiresAt==='string'&&Number.isFinite(Date.parse(value.expiresAt));
  return {
    async save(value){
      if(!validRecord(value))throw new BrowserGatewayError('InvalidJobState',500);
      const directory=await workspaceDirectory(value.workspaceId);
      try{await atomicWriteAt(directory,`${value.id.toLowerCase()}.json`,JSON.stringify(value),{mode:0o600,uid:0,gid:0,maxBytes:16*1024});}
      finally{await directory.close();}
    },
    async load(){
      const values=[];
      for(const workspaceId of await readdir(procPath(rootHandle,''))){
        if(!uuidPattern.test(workspaceId))continue;
        let directory;try{directory=await open(procPath(rootHandle,workspaceId),DIR_FLAGS);}catch(error){if(['ENOENT','ELOOP','ENOTDIR'].includes(error.code))continue;throw error;}
        try{
          for(const name of await readdir(procPath(directory,''))){
            if(!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\.json$/i.test(name))continue;
            let value;try{const bytes=await readRegularAt(directory,name,16*1024);value=JSON.parse(bytes.toString('utf8'));}catch(error){if(['ENOENT','ELOOP','ENOTDIR'].includes(error.code))continue;await unlink(procPath(directory,name)).catch(()=>{});continue;}
            if(!validRecord(value)||value.workspaceId.toLowerCase()!==workspaceId.toLowerCase()||value.id.toLowerCase()!==name.slice(0,-5).toLowerCase()||Date.parse(value.expiresAt)<=now()){await unlink(procPath(directory,name)).catch(()=>{});continue;}
            values.push(value);
          }
        }finally{await directory.close();}
      }
      return values;
    },
    async pruneExpired(){
      let removed=0;const cutoff=now();
      for(const workspaceId of await readdir(procPath(rootHandle,''))){
        if(!uuidPattern.test(workspaceId))continue;
        let directory;try{directory=await open(procPath(rootHandle,workspaceId),DIR_FLAGS);}catch{continue;}
        try{for(const name of await readdir(procPath(directory,''))){if(!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\.json$/i.test(name))continue;try{const bytes=await readRegularAt(directory,name,16*1024),record=JSON.parse(bytes.toString('utf8'));if(!validRecord(record)||Date.parse(record.expiresAt)<=cutoff){await unlink(procPath(directory,name));removed+=1;}}catch(error){if(['ENOENT','ELOOP','ENOTDIR'].includes(error.code))continue;await unlink(procPath(directory,name)).catch(()=>{});removed+=1;}}}finally{await directory.close();}
      }
      return removed;
    },
    async close(){await rootHandle.close();},
  };
}
