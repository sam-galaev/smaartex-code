import { AsyncLocalStorage } from 'node:async_hooks';

const passiveRead = new AsyncLocalStorage<boolean>();
export const runPassiveWorkspaceRead = <T>(operation:()=>T):T => passiveRead.run(true,operation);
export const workspaceReadIsPassive = () => passiveRead.getStore()===true;

export function passiveWorkspaceRequest(method:string, route:string, header:unknown, body:any) {
  if(header!=='1')return false;
  if(method==='GET'||method==='HEAD')return true;
  if(route==='/workspaces/:id/preview-target')return true;
  return route==='/workspaces/:id/codex/rpc'&&['thread/read','thread/list','model/list'].includes(body?.method);
}

export function checkWorkspaceWake(record:{manualStopped?:boolean;idleStopped?:boolean},explicit:boolean,passive:boolean) {
  if(explicit)return;
  if(record.manualStopped || passive&&record.idleStopped)throw workspaceStoppedError();
}

export function workspaceStoppedError(){
  return Object.assign(new Error('Workspace is stopped; use Start to open it'),{statusCode:409,code:'WORKSPACE_STOPPED'});
}

type IdleSnapshot={
  busy:boolean;
  agentServerRunning:boolean;
  packages:{job:{state:string}|null};
};

export function idleStopSkipReason(activity:IdleSnapshot,lastActiveAt:string,expected:string|undefined,admittedWork:boolean,ownedBridge:boolean){
  if(expected!==undefined&&expected!==lastActiveAt)return 'activity';
  if(activity.busy||admittedWork||activity.agentServerRunning&&!ownedBridge)return 'busy';
  if(activity.packages.job?.state==='queued'||activity.packages.job?.state==='building')return 'busy';
  return null;
}

export async function stopWorkspaceRoles(roles: readonly string[], running:(role:string)=>Promise<boolean>, stop:(role:string)=>Promise<unknown>) {
  for(const role of roles){
    if(await running(role))await stop(role);
  }
  for(const role of roles){
    if(await running(role))throw new Error('Workspace role is still running after stop');
  }
}
