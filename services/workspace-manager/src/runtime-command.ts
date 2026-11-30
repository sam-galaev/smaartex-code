import type Docker from 'dockerode';
import { PassThrough } from 'node:stream';
import { finished } from 'node:stream/promises';

export async function readRuntimeCommand(docker:Docker, exec:Docker.Exec, input:string|undefined, timeout:number) {
  const stream = await exec.start({hijack:true, stdin:input!==undefined});
  const stdout = new PassThrough().setEncoding('utf8');
  const stderr = new PassThrough().setEncoding('utf8');
  let out = '', err = '';
  const overflow = () => stream.destroy(new Error('Runtime command output limit exceeded'));
  stdout.on('data', (chunk:string) => {
    if (out.length + chunk.length > 4*1024*1024) overflow();
    else out += chunk;
  });
  stderr.on('data', (chunk:string) => {
    if (err.length + chunk.length > 65536) overflow();
    else err += chunk;
  });
  const timer = setTimeout(() => stream.destroy(new Error('Runtime command timed out')),timeout);
  try {
    docker.modem.demuxStream(stream,stdout,stderr);
    const ended = finished(stream,{writable:false,cleanup:true});
    if(input!==undefined) stream.end(input);
    await ended;
  } finally {
    clearTimeout(timer);
    stdout.destroy();
    stderr.destroy();
  }
  const state = await exec.inspect();
  return {stdout:out,stderr:err,code:state.ExitCode??1};
}
