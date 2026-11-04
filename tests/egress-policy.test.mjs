import assert from 'node:assert/strict';
import {readFile,stat} from 'node:fs/promises';
import test from 'node:test';

const root=new URL('../',import.meta.url);
const read=path=>readFile(new URL(path,root),'utf8');

test('Squid shares a blocked-destination list and restricts SSH CONNECT to the Railway relay',async()=>{
  const squid=await read('infra/squid.conf'),blocked=await read('infra/egress-blocked-addresses.txt');
  assert.ok(squid.includes('acl blocked dst "/etc/squid/egress-blocked-addresses.txt"'));
  assert.match(await read('infra/egress.Dockerfile'),/COPY infra\/egress-blocked-addresses\.txt \/etc\/squid\/egress-blocked-addresses\.txt/);
  assert.match(await read('scripts/firewall.sh'),/egress-blocked-addresses\.txt/);
  assert.match(squid,/acl SSL_ports port 443/);assert.match(squid,/acl HTTP_ports port 80/);
  assert.match(squid,/http_access allow CONNECT SSL_ports/);assert.match(squid,/http_access allow HTTP_ports allowed/);
  assert.ok(squid.indexOf('http_access deny blocked')<squid.indexOf('http_access allow CONNECT SSL_ports'));
  assert.match(squid,/acl railway_ssh dstdomain -n ssh\.railway\.com/);
  const sshAllow=squid.indexOf('http_access allow CONNECT railway_ssh SSH_port');
  const sshDeny=squid.indexOf('http_access deny SSH_port');
  assert.ok(squid.indexOf('http_access deny blocked')<sshAllow&&sshAllow<sshDeny);
  assert.ok(sshDeny<squid.indexOf('http_access allow CONNECT SSL_ports'));
  assert.ok(squid.indexOf('http_access allow CONNECT SSL_ports')<squid.indexOf('http_access allow HTTP_ports allowed'));
  for(const prefix of ['10.0.0.0/8','100.64.0.0/10','169.254.0.0/16','192.31.196.0/24','192.52.193.0/24','192.175.48.0/24','198.18.0.0/15','2001:db8::/32','3fff::/20','2620:4f:8000::/48','5f00::/16'])assert.ok(blocked.split(/\s+/).includes(prefix),`missing special range ${prefix}`);
});

test('host policy covers INPUT and Docker forwarding, uses atomic rulesets and confines IPv6 drop to proxy bridge',async()=>{
  const firewall=await read('scripts/firewall.sh');
  assert.match(firewall,/ipset swap/);assert.match(firewall,/iptables-restore --wait 5 --noflush/);
  assert.match(firewall,/SMAARTEX-HOST -s \$PROXY_NET -j DROP/);
  assert.match(firewall,/SMAARTEX-EGRESS -s \$PROXY_NET -m set --match-set smaartex-egress-block4 dst -j DROP/);
  assert.match(firewall,/SMAARTEX-EGRESS -s \$PROXY_NET -p udp -m set --match-set smaartex-egress-dns4 dst --dport 53/);
  const host=firewall.slice(firewall.indexOf('-F SMAARTEX-HOST'),firewall.indexOf('-F SMAARTEX-WORKSPACE'));
  assert.ok(host.indexOf('--ctstate ESTABLISHED,RELATED --ctdir REPLY -j RETURN')<host.indexOf('-s $PROXY_NET -j DROP'),'only proxy replies to host-initiated requests reach normal host policy');
  const egress=firewall.slice(firewall.indexOf('-F SMAARTEX-EGRESS'),firewall.indexOf('-F SMAARTEX-PUBLIC'));
  const replyReturn=egress.indexOf('--ctstate ESTABLISHED,RELATED --ctdir REPLY -j RETURN');
  const privateDrop=egress.indexOf('--match-set smaartex-egress-block4 dst -j DROP');
  assert.ok(replyReturn>=0&&replyReturn<privateDrop,'only established replies from proxy to workspace clients bypass destination deny; proxy-origin NEW private connections remain denied');
  assert.match(firewall,/ip6tables-restore --wait 5 --noflush/);
  assert.match(firewall,/\$PROXY_BRIDGE -j DROP/);
  assert.doesNotMatch(firewall,/ip6tables .* -j DROP.*docker0/);
  assert.ok((await stat(new URL('scripts/firewall.sh',root))).mode&0o111,'firewall service script must remain executable');
});

test('proxy is isolated from broker and waits for a current-boot firewall gate before serving',async()=>{
  const compose=await read('infra/compose.yaml'),entry=await read('infra/egress-entrypoint.sh'),image=await read('infra/egress.Dockerfile'),revision=await read('infra/egress-policy-revision'),wrapper=await read('scripts/compose.sh'),deploy=await read('scripts/deploy-egress.sh'),gateSmoke=await read('scripts/egress-entrypoint-smoke.sh'),clientSmoke=await read('scripts/egress-client-smoke.sh'),firewall=await read('scripts/firewall.sh');
  const service=compose.split(/^  egress:\n/m)[1].split(/^  [a-z][a-z0-9_-]*:\n/m)[0];
  assert.match(service,/proxy-egress:/);assert.doesNotMatch(service,/networks: \[egress\]/);
  assert.match(compose,/name: smaartex-proxy-egress/);assert.match(compose,/enable_ipv6: false/);
  assert.match(compose,/com\.docker\.network\.bridge\.name: br-sma-proxy/);
  assert.ok('br-sma-proxy'.length<=15,'Linux bridge interface names must fit IFNAMSIZ');
  assert.match(deploy,/docker network ls --filter label=smaartex\.managed=true/);
  assert.match(deploy,/--network "\$smoke_network"/);
  assert.match(deploy,/Squid readiness gate is absent or stale/);
  assert.match(deploy,/Squid listener is accepting connections on TCP 3128/);
  assert.doesNotMatch(deploy,/docker run --rm --network smaartex-proxy-egress/);
  const managedEnv=await read('docker/workspace/policy/config.toml');assert.match(managedEnv,/"NODE_USE_ENV_PROXY"/);assert.match(managedEnv,/"http_proxy"/);
  assert.match(entry,/\/run\/smaartex-egress-gate\/ready/);assert.match(entry,/random\/boot_id/);assert.match(entry,/etc\/smaartex-egress-policy-revision/);
  assert.match(image,/COPY infra\/egress-policy-revision \/etc\/smaartex-egress-policy-revision/);
  assert.match(revision,/^\d+\n$/);
  assert.match(firewall,/POLICY_REVISION=\$\(cat \/opt\/smaartex-code\/infra\/egress-policy-revision\)/);
  assert.match(deploy,/policy_revision=\$\(cat infra\/egress-policy-revision\)/);
  for(const service of ['egress','manager','control'])assert.match(deploy,new RegExp(`docker inspect smaartex-${service} --format '\\{\\{\\.Image\\}\\}'`));
  assert.match(deploy,/PUBLIC_CONTROL_IMAGE|services\["control-plane"\]\.image/);
  assert.match(deploy,/images\.txt/);
  assert.doesNotMatch(compose,/SMAARTEX_EGRESS_POLICY_REVISION/);
  assert.match(gateSmoke,/wrong and missing gates stayed closed/);assert.match(deploy,/scripts\/egress-entrypoint-smoke\.sh/);
  assert.match(deploy,/scripts\/egress-client-smoke\.sh:\/tmp\/egress-client-smoke\.sh:ro/);assert.match(clientSmoke,/%\{http_connect\}/);
  assert.match(wrapper,/scripts\/firewall\.sh/);assert.match(wrapper,/rm -f \/run\/smaartex-egress-gate\/ready/);
});
