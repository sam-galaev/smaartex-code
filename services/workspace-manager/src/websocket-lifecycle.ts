/** Tracks pending WebSocket setup until its async initialization settles. */
export class WebsocketInitializationTracker {
  private pending=new Map<string,Set<number>>();
  private nextToken=0;

  begin(workspaceId:string){
    const token=++this.nextToken;
    if(!this.pending.has(workspaceId))this.pending.set(workspaceId,new Set());
    this.pending.get(workspaceId)!.add(token);
    let cancelled=false,completed=false,active=false;
    const complete=()=>{
      if(completed)return;completed=true;
      const tokens=this.pending.get(workspaceId);tokens?.delete(token);
      if(!tokens?.size)this.pending.delete(workspaceId);
    };
    return {
      token,
      cancel(){cancelled=true;if(!active)complete();},
      get cancelled(){return cancelled;},
      activate:()=>{if(!completed)active=true;},
      complete,
    };
  }

  has(workspaceId:string){return !!this.pending.get(workspaceId)?.size;}
  count(workspaceId:string){return this.pending.get(workspaceId)?.size||0;}
  owns(workspaceId:string,token:number){return !!this.pending.get(workspaceId)?.has(token);}
}
