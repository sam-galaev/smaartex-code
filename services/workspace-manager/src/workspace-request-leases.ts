import type {FastifyInstance} from 'fastify';
import {passiveWorkspaceRequest,runPassiveWorkspaceRead} from './workspace-idle.ts';

export function registerWorkspaceRequestLeases(app: FastifyInstance, inflight: Map<string,number>, updating: Set<string>) {
  const foreground=new Map<string,number>();
  function acquire(id:string) {
    if(updating.has(id))throw Object.assign(new Error('Codex is updating; retry shortly'),{statusCode:503});
    inflight.set(id,(inflight.get(id)??0)+1);
  }
  function release(id:string) {
    const count=inflight.get(id)??0;
    if(count<=1)inflight.delete(id);
    else inflight.set(id,count-1);
  }

  async function run<T>(id:string, operation:()=>Promise<T>, userWork=true) {
    acquire(id);
    if(userWork)foreground.set(id,(foreground.get(id)??0)+1);
    try {return await operation();}
    finally {
      if(userWork){
        const remaining=foreground.get(id)!-1;
        if(remaining)foreground.set(id,remaining);else foreground.delete(id);
      }
      release(id);
    }
  }

  // Track the actual operation. HTTP close/finish can precede it or never arrive.
  app.addHook('onRoute',route=>{
    if(!/^\/workspaces\/:id(?:\/|$)/.test(route.url)||route.url==='/workspaces/:id/status')return;
    const handler=route.handler;
    route.handler=async function(req,reply) {
      const id=(req.params as {id:string}).id.toLowerCase();
      const passive=passiveWorkspaceRequest(req.method,route.url,req.headers['x-smaartex-passive'],req.body);
      const idleCheck=route.url==='/workspaces/:id/stop'&&(req.body as {reason?:string})?.reason==='idle';
      const action=()=>Promise.resolve(handler.call(this,req,reply));
      return run(id,()=>passive?runPassiveWorkspaceRead(action):action(),!passive&&!idleCheck);
    };
  });

  // A successful upgrade hands the lease off to WebsocketInitializationTracker.
  const releaseWebsocket=(req:any)=>{
    const lease=req.workspaceWebsocketLease;
    if(!lease)return;
    delete req.workspaceWebsocketLease;
    req.raw.socket.off('close',lease.onClose);
    release(lease.id);
  };
  app.addHook('onRequest',async(req:any)=>{
    if(req.routeOptions.url!=='/ws/workspaces/:id/codex')return;
    const id=req.params.id.toLowerCase();
    acquire(id);
    const onClose=()=>releaseWebsocket(req);
    req.workspaceWebsocketLease={id,onClose};
    req.raw.socket.once('close',onClose);
  });
  app.addHook('onResponse',async(req)=>releaseWebsocket(req));
  return {releaseWebsocket,run,hasForeground:(id:string)=>foreground.has(id)};
}
