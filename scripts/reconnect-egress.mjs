import Docker from 'dockerode';

const docker=new Docker({socketPath:'/var/run/docker.sock'});
const proxyName='smaartex-egress';
const proxy=await docker.getContainer(proxyName).inspect();
const networks=await docker.listNetworks({filters:JSON.stringify({label:['smaartex.managed=true']})});
let connected=0,alreadyConnected=0;
for(const networkInfo of networks){
  const name=networkInfo.Name||'';
  if(!/^smaartex-ws-[0-9a-f-]{36}-(shell|agent)$/i.test(name))continue;
  const subnet=networkInfo.IPAM?.Config?.[0]?.Subnet||'';
  const match=/^10\.203\.(\d+)\.0\/28$/.exec(subnet);
  if(!match)throw new Error('Managed workspace network has an unexpected subnet; proxy attachment refused');
  const address=`10.203.${match[1]}.2`;
  const endpoint=proxy.NetworkSettings.Networks?.[name];
  if(endpoint){if(endpoint.IPAddress!==address)throw new Error('Proxy is attached to a workspace network with an unexpected address');alreadyConnected++;continue;}
  await docker.getNetwork(name).connect({Container:proxyName,EndpointConfig:{Aliases:[proxyName],IPAMConfig:{IPv4Address:address}}});
  connected++;
}
process.stdout.write(JSON.stringify({service:proxyName,connected,alreadyConnected})+'\n');
