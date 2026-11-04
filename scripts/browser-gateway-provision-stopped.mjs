import {spawnSync} from 'node:child_process';
import {readFile} from 'node:fs/promises';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import Docker from 'dockerode';
import {deriveWorkspaceRoleToken} from '../services/browser-gateway/protocol.mjs';

const root=process.env.DATA_ROOT||'/srv/smaartex-code';
const workspaceRoot=process.env.WORKSPACE_ROOT||path.join(root,'workspaces');
const registryPath=path.join(root,'manager','registry.json');
const managerKeyPath=process.env.MANAGER_KEY_FILE||path.join(root,'secrets','app','manager_key');
const installerImage=process.env.BROWSER_GATEWAY_IMAGE||'smaartex-browser-gateway:1.0.0';
const installerPath='/app/services/browser-gateway/home-installer.mjs';
const docker=new Docker({socketPath:'/var/run/docker.sock'});
const uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export function validateStoppedRole(container,workspaceId,role,{workspaceRoot='/srv/smaartex-code/workspaces'}={}){
  if(!uuid.test(workspaceId||'')||!['shell','agent'].includes(role)||!container||container.State?.Running===true||!['exited','created'].includes(container.State?.Status))return null;
  const expectedName=`/smaartex-ws-${workspaceId}-${role}`;
  const labels=container.Config?.Labels||{};
  if(container.Name!==expectedName||labels['smaartex.managed']!=='true'||labels['smaartex.workspace']!==workspaceId||labels['smaartex.role']!==role)return null;
  const expectedHome=path.join(path.resolve(workspaceRoot),workspaceId,`${role}-home`);
  const home=(container.Mounts||[]).find(mount=>mount.Destination==='/home/dev');
  if(!home||home.Type!=='bind'||home.Source!==expectedHome||home.RW!==true)return null;
  return {workspaceId,role,homeSource:home.Source};
}

function installClient({workspaceId,role,homeSource,token,clientSource}){
  const args=[
    'run','-i','--rm','--network','none','--read-only','--cap-drop=ALL',
    '--security-opt','no-new-privileges:true','--pids-limit','16',
    '--memory','64m','--memory-swap','64m','--tmpfs','/tmp:rw,nosuid,nodev,size=8m,mode=1777',
    '--user','1000:1000','--mount',`type=bind,src=${homeSource},dst=/home/dev`,
    '--env','HOME=/home/dev','--workdir','/home/dev','--entrypoint','node',
    installerImage,installerPath,
  ];
  const result=spawnSync('docker',args,{encoding:'utf8',timeout:20_000,maxBuffer:16*1024,input:JSON.stringify({workspaceId,role,token,clientSource})});
  if(result.error||result.status!==0)throw new Error('ManagedBrowserClientInstallFailed');
  let value;try{value=JSON.parse(result.stdout.trim());}catch{throw new Error('ManagedBrowserClientInstallFailed');}
  if(value.ok!==true||typeof value.clientPath!=='string')throw new Error('ManagedBrowserClientInstallFailed');
  return value.clientPath;
}

export async function provisionStoppedWorkspaceClients({apply=process.argv.includes('--apply')}={}){
  const [registryText,masterKey,clientSource]=await Promise.all([
    readFile(registryPath,'utf8'),readFile(managerKeyPath,'utf8'),readFile(new URL('../services/browser-gateway/client.mjs',import.meta.url),'utf8'),
  ]);
  const registry=JSON.parse(registryText).filter(record=>record&&!record.deletedAt&&uuid.test(record.id||''));
  const key=masterKey.trim();if(key.length<32)throw new Error('Invalid manager key');
  const prepared=[];let running=0,missing=0,invalid=0;
  for(const record of registry){
    for(const role of ['shell','agent']){
      const name=`smaartex-ws-${record.id}-${role}`;
      let container;try{container=await docker.getContainer(name).inspect();}catch(error){if(error.statusCode===404){missing+=1;continue;}throw error;}
      if(container.State?.Running===true){running+=1;continue;}
      const target=validateStoppedRole(container,record.id,role,{workspaceRoot});
      if(!target){invalid+=1;continue;}
      const token=deriveWorkspaceRoleToken(key,record.id,role,'client');
      prepared.push({...target,token});
    }
  }
  if(apply){
    let installed=0;
    for(const item of prepared){installClient({...item,clientSource});installed+=1;}
    return {apply:true,installed,running,missing,invalid,total:prepared.length};
  }
  return {apply:false,prepared:prepared.length,running,missing,invalid,total:registry.length*2};
}

if(process.argv[1]&&pathToFileURL(path.resolve(process.argv[1])).href===import.meta.url){
  provisionStoppedWorkspaceClients().then(result=>process.stdout.write(`${JSON.stringify(result)}\n`)).catch(()=>{process.stderr.write('Stopped workspace browser preparation failed safely.\n');process.exitCode=1;});
}
