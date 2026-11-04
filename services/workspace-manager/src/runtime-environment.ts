export const RUNTIME_ENVIRONMENT_VERSION='3';
export const RUNTIME_ENVIRONMENT_LABEL='smaartex.runtime-environment';

export function runtimeEnvironmentIsBusy(activity:{hasProcesses:boolean;terminals:number;activeTurn:boolean;agentServerRunning:boolean},inflight:number,websocketStarts:number,ownsWebsocketStart:boolean,initializing:boolean,accessChanging:boolean,workflowBusy:boolean,agentServerUnmanaged:boolean){
  const otherWebsocketStarts=websocketStarts-(ownsWebsocketStart?1:0);
  const otherRequests=inflight>(ownsWebsocketStart?0:1);
  return activity.hasProcesses||activity.terminals>0||activity.activeTurn||otherRequests||otherWebsocketStarts>0||initializing||accessChanging||workflowBusy||agentServerUnmanaged;
}

type ContainerState={
  Image?:string;
  State?:{Running?:boolean};
  Config?:{Labels?:Record<string,string|undefined>;Env?:string[]};
};

/** Plan a runtime env migration; callers set busy when project work must be preserved. */
export function runtimeEnvironmentMigration(containers:Partial<Record<'shell'|'agent',ContainerState|null>>,busy:boolean,images?:{shell:string;agent:string}){
  const stale=(['shell','agent'] as const).filter(role=>{
    const container=containers[role];
    if(!container)return false;
    const env=container.Config?.Env||[];
    return container.Config?.Labels?.[RUNTIME_ENVIRONMENT_LABEL]!==RUNTIME_ENVIRONMENT_VERSION||!env.includes('NODE_USE_ENV_PROXY=1')||!!(images&&container.Image!==images[role]);
  });
  const anyContainerRunning=(['shell','agent'] as const).some(role=>containers[role]?.State?.Running===true);
  return {stale,deferred:stale.length>0&&(busy||anyContainerRunning)};
}

export async function migrateRuntimeEnvironmentContainers(
  containers:Partial<Record<'shell'|'agent',ContainerState|null>>,
  busy:boolean,
  operations:{
    verify:(role:'shell'|'agent',container:ContainerState)=>Promise<void>|void;
    closeAgent:()=>Promise<void>|void;
    remove:(role:'shell'|'agent',container:ContainerState)=>Promise<void>;
    create:(role:'shell'|'agent')=>Promise<void>;
    images?:{shell:string;agent:string};
  },
){
  const plan=runtimeEnvironmentMigration(containers,busy,operations.images);
  if(!plan.stale.length||plan.deferred)return plan;
  // Validate every old container before the first destructive call.
  for(const role of plan.stale){const container=containers[role];if(container)await operations.verify(role,container);}
  if(plan.stale.includes('agent'))await operations.closeAgent();
  // A failure can leave one role migrated and another old. A retry re-plans
  // from inspect data and only removes containers whose version is still stale.
  for(const role of plan.stale){const container=containers[role];if(container)await operations.remove(role,container);await operations.create(role);}
  return plan;
}
