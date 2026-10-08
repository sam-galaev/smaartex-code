/** Serializes runtime initialization and permission changes for one workspace. */
export class SessionLock {
  private pending=new Map<string,Promise<void>>();
  async run<T>(id:string,operation:()=>Promise<T>):Promise<T>{
    const previous=this.pending.get(id)||Promise.resolve();let release!:()=>void;
    const current=new Promise<void>(resolve=>release=resolve);this.pending.set(id,current);
    await previous;
    try{return await operation();}
    finally{release();if(this.pending.get(id)===current)this.pending.delete(id);}
  }
}
