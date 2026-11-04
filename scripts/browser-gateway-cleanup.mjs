import Docker from 'dockerode';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {cleanupAllJobSpools,createBrowserArtifactStore,createBrowserJobStateStore} from '../services/browser-gateway/storage.mjs';

const docker=new Docker({socketPath:'/var/run/docker.sock'});
const root=process.env.DATA_ROOT||'/srv/smaartex-code';
const workerImage=process.env.BROWSER_WORKER_IMAGE||'smaartex-workspace:0.161.0-browser-gateway-v1';
const jobNetwork=process.env.BROWSER_JOB_NETWORK||'smaartex-browser-jobs';
const uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export function validateOwnedWorker(state,workspaceId,jobId,{workerImageTag=workerImage,jobNetworkName=jobNetwork,spoolRoot=path.join(root,'manager','browser-spool')}={}){
  const expectedSpool=path.join(spoolRoot,workspaceId,jobId);
  const outputMount=(state.Mounts||[]).find(mount=>mount.Destination==='/job');
  const requestMount=(state.Mounts||[]).find(mount=>mount.Destination==='/run/smaartex-browser-request.json');
  return uuid.test(workspaceId||'')&&uuid.test(jobId||'')&&state.Name===`/smaartex-browser-job-${jobId}`
    &&state.Config?.Image===workerImageTag&&state.Config?.User==='1000:1000'
    &&state.Config?.Entrypoint?.join(' ')==='node'&&state.Config?.Cmd?.join(' ')==='/usr/local/bin/smaartex-browser-worker'
    &&state.Config?.Labels?.['smaartex.browser']==='worker'
    &&state.Config?.Labels?.['smaartex.browser.workspace']===workspaceId
    &&state.Config?.Labels?.['smaartex.browser.job']===jobId
    &&state.HostConfig?.NetworkMode===jobNetworkName
    &&(state.Mounts||[]).length===2
    &&outputMount?.Type==='bind'&&outputMount.Source===`${expectedSpool}/output`&&outputMount.Destination==='/job'&&outputMount.RW===true
    &&requestMount?.Type==='bind'&&requestMount.Source===`${expectedSpool}/request.json`&&requestMount.Destination==='/run/smaartex-browser-request.json'&&requestMount.RW===false;
}

export async function inspectOwnedBrowserWorkers(client=docker){
  const containers=await client.listContainers({all:true,filters:{label:['smaartex.browser=worker']}});
  const owned=[];
  for(const item of containers){
    const workspaceId=item.Labels?.['smaartex.browser.workspace'],jobId=item.Labels?.['smaartex.browser.job'];
    if(item.Labels?.['smaartex.browser']!=='worker'||!uuid.test(workspaceId||'')||!uuid.test(jobId||'')||item.Names?.[0]!==`/smaartex-browser-job-${jobId}`||item.Image!==workerImage)throw new Error('Unrecognized browser worker prevents rollback');
    const container=client.getContainer(item.Id),state=await container.inspect();
    if(!validateOwnedWorker(state,workspaceId,jobId))throw new Error('Browser worker identity or mount mismatch prevents rollback');
    owned.push(container);
  }
  return owned;
}

export async function removeOwnedBrowserWorkers(client=docker){
  for(const container of await inspectOwnedBrowserWorkers(client))await container.remove({force:true});
}

export async function cleanupBrowserGatewayData({dataRoot=root}={}){
  await removeOwnedBrowserWorkers();
  const manager=path.join(dataRoot,'manager');
  await cleanupAllJobSpools(path.join(manager,'browser-spool')).catch(error=>{if(error.code!=='ENOENT')throw error;});
  const artifacts=await createBrowserArtifactStore(path.join(manager,'browser-artifacts'));
  const jobs=await createBrowserJobStateStore(path.join(manager,'browser-job-state'));
  try{await artifacts.pruneExpired();await jobs.pruneExpired();}finally{await artifacts.close();await jobs.close();}
}

if(process.argv[1]&&pathToFileURL(process.argv[1]).href===import.meta.url){
  const action=process.argv[2];
  const operation=action==='--check'?inspectOwnedBrowserWorkers().then(()=>undefined):cleanupBrowserGatewayData();
  operation.then(()=>process.stdout.write(action==='--check'?'Browser worker ownership check passed.\n':'Browser gateway worker and expired-data cleanup complete.\n')).catch(()=>{process.stderr.write('Browser gateway cleanup failed safely.\n');process.exitCode=1;});
}
