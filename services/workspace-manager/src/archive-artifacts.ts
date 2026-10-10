import { constants } from 'node:fs';
import { promises as fs } from 'node:fs';
import path from 'node:path';

const workspaceIdPattern=/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const archiveComponents=['.cache','smaartex','archive-summary'] as const;

export class ArchiveArtifactPathError extends Error {
  readonly code='ARCHIVE_ARTIFACT_PATH_UNSAFE';
  constructor(){super('Archive artifact directory is unsafe');}
}

export class ArchiveArtifactUnreadableError extends Error {
  readonly code='ARCHIVE_ARTIFACT_UNREADABLE';
  constructor(){super('Archive artifact is not readable by the workspace agent');}
}

export async function assertAgentCanReadArchiveArtifact(pathInAgentHome:string,run:(args:string[])=>Promise<{code:number}>){
  const result=await run(['python3','-c','import os,sys; fd=os.open(sys.argv[1], os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0)); os.close(fd)',pathInAgentHome]);
  if(result.code!==0)throw new ArchiveArtifactUnreadableError();
}

const directoryFlags=constants.O_RDONLY|constants.O_DIRECTORY|constants.O_NOFOLLOW;
function fdPath(parent:any,child?:string){return `/proc/self/fd/${parent.fd}${child?`/${child}`:''}`;}
export type ArchiveArtifactDirectoryAccess={path:string;directoryFdPath:string;childPath:(name:string)=>string};
async function openDirectory(target:string){
  const handle=await fs.open(target,directoryFlags).catch(()=>{throw new ArchiveArtifactPathError();});
  const stat=await handle.stat();if(!stat.isDirectory()){await handle.close();throw new ArchiveArtifactPathError();}return handle;
}
async function openRealChildDirectory(parent:any,name:string){
  const handle=await fs.open(fdPath(parent,name),directoryFlags).catch(()=>{throw new ArchiveArtifactPathError();});
  const stat=await handle.stat();if(!stat.isDirectory()){await handle.close();throw new ArchiveArtifactPathError();}return handle;
}
async function openChildDirectory(parent:any,name:string,uid:number,gid:number,create:boolean){
  const target=fdPath(parent,name);
  if(create)try{await fs.mkdir(target,{mode:0o700});}catch(error:any){if(error?.code!=='EEXIST')throw error;}
  const handle=await fs.open(target,directoryFlags).catch(()=>{throw new ArchiveArtifactPathError();});
  try{
    let stat=await handle.stat();if(!stat.isDirectory())throw new ArchiveArtifactPathError();
    if(stat.uid!==uid||stat.gid!==gid)await handle.chown(uid,gid);
    if((stat.mode&0o777)!==0o700)await handle.chmod(0o700);
    stat=await handle.stat();if(!stat.isDirectory()||stat.uid!==uid||stat.gid!==gid||(stat.mode&0o777)!==0o700)throw new ArchiveArtifactPathError();
    return handle;
  }catch(error){await handle.close();throw error;}
}

/** Keep trusted directory descriptors open for the whole operation; file paths are anchored to the verified leaf FD. */
export async function withArchiveArtifactDirectory<T>(workspacesRoot:string,workspaceId:string,operation:(access:ArchiveArtifactDirectoryAccess)=>Promise<T>,uid=1000,gid=1000):Promise<T>{
  if(!workspaceIdPattern.test(workspaceId))throw new ArchiveArtifactPathError();
  const root=path.resolve(workspacesRoot),workspace=path.resolve(root,workspaceId),agentHome=path.resolve(workspace,'agent-home');
  if(path.relative(root,workspace)!==workspaceId||path.relative(workspace,agentHome)!=='agent-home')throw new ArchiveArtifactPathError();
  const handles:any[]=[];
  try{
    const workspaces=await openDirectory(root);handles.push(workspaces);
    const workspaceHandle=await openRealChildDirectory(workspaces,workspaceId);handles.push(workspaceHandle);
    const agentHomeHandle=await openRealChildDirectory(workspaceHandle,'agent-home');handles.push(agentHomeHandle);
    let parent=agentHomeHandle;
    for(const component of archiveComponents){const current=await openChildDirectory(parent,component,uid,gid,true);handles.push(current);parent=current;}
    const namePattern=/^[0-9a-f-]{36}\.txt(?:\.tmp)?$/i;
    return await operation({path:path.join(agentHome,...archiveComponents),directoryFdPath:fdPath(parent),childPath:(name:string)=>{if(!namePattern.test(name))throw new ArchiveArtifactPathError();return fdPath(parent,name);}});
  }finally{for(const handle of handles.reverse())await handle.close().catch(()=>{});}
}

/** Ensure only the three managed archive-cache directories; never recurse into or chown their contents. */
export async function ensureArchiveArtifactDirectory(workspacesRoot:string,workspaceId:string,uid=1000,gid=1000){
  return withArchiveArtifactDirectory(workspacesRoot,workspaceId,async access=>access.path,uid,gid);
}
