import {PassThrough,Writable} from 'node:stream';
import {finished} from 'node:stream/promises';
import {setTimeout as delay} from 'node:timers/promises';

export async function readClientInstallation(docker,exec,request,timeoutMs=15000) {
  const signal=AbortSignal.timeout(timeoutMs);
  const stream=await exec.start({hijack:true,stdin:true,abortSignal:signal});
  const stdout=new PassThrough().setEncoding('utf8');
  const stderr=new Writable({write(_data,_encoding,callback){callback();}});
  let output='';
  try {
    stdout.on('data',chunk=>{
      if(output.length+chunk.length>4096)stream.destroy(new Error('ManagedBrowserClientInstallFailed'));
      else output+=chunk;
    });
    docker.modem.demuxStream(stream,stdout,stderr);
    const end=finished(stream,{writable:false,signal,cleanup:true});
    stream.end(request);
    await end;
    // The daemon may publish the final exit code shortly after closing stdout.
    let state=await exec.inspect({abortSignal:signal});
    while(state.Running){
      await delay(50,undefined,{signal});
      state=await exec.inspect({abortSignal:signal});
    }
    if(state.ExitCode!==0)throw new Error('ManagedBrowserClientInstallFailed');
    const result=JSON.parse(output.trim());
    if(result?.ok!==true||typeof result.clientPath!=='string')throw new Error('ManagedBrowserClientInstallFailed');
    return result.clientPath;
  } finally {
    stream.destroy();stdout.destroy();stderr.destroy();
  }
}
