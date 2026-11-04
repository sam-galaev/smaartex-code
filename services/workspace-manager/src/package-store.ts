import {promises as fs} from 'node:fs';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import type {PackageJobState,PackageJobStore} from './packages.ts';

/** This directory belongs to the manager and is never mounted in a workspace. */
export class FilePackageJobStore implements PackageJobStore {
  constructor(private readonly directory:string){}
  private file(id:string){
    if(!/^[0-9a-f-]{36}$/.test(id))throw new Error('Invalid workspace identifier');
    return path.join(this.directory,`${id}.json`);
  }
  async load(id:string):Promise<PackageJobState|null>{
    try {return JSON.parse(await fs.readFile(this.file(id),'utf8'));}
    catch(error:any){if(error.code==='ENOENT')return null;throw error;}
  }
  async save(id:string,state:PackageJobState){
    const file=this.file(id);
    await fs.mkdir(this.directory,{recursive:true,mode:0o700});
    const temp=`${file}.${randomUUID()}.tmp`;
    try {
      const handle=await fs.open(temp,'wx',0o600);
      try{await handle.writeFile(JSON.stringify(state));await handle.sync();}finally{await handle.close();}
      await fs.rename(temp,file);
      const directory=await fs.open(this.directory,'r');
      try{await directory.sync();}finally{await directory.close();}
    }finally{await fs.unlink(temp).catch(()=>{});}
  }
}
