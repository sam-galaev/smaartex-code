import assert from 'node:assert/strict';
import {chmod,mkdir,mkdtemp,readFile,rm,writeFile} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import test from 'node:test';

async function fixture(){
  const root=await mkdtemp(path.join(os.tmpdir(),'smaartex-browser-firewall-'));
  const bin=path.join(root,'bin');await mkdir(bin);
  const put=async(name,source)=>{const file=path.join(bin,name);await writeFile(file,source);await chmod(file,0o755);};
  const iptables=`#!/bin/sh
printf '%s %s\\n' "$(basename "$0")" "$*" >> "$COMMANDS"
case "$1" in -C) exit 1;; *) exit 0;; esac
`;
  await put('iptables',iptables);await put('ip6tables',iptables.replaceAll('COMMANDS','COMMANDS6'));
  await put('iptables-restore',`#!/bin/sh\ncat > "$RESTORE4"\nexit 0\n`);
  await put('ip6tables-restore',`#!/bin/sh\ncat > "$RESTORE6"\n[ -z "\${FAIL_IPV6:-}" ]\n`);
  await put('ipset',`#!/bin/sh\nprintf '%s %s\\n' ipset "$*" >> "$COMMANDS"\nexit 0\n`);
  await put('docker',`#!/bin/sh\ncase "$1" in\n  network) case "$2" in inspect) cat "$NETWORK_JSON";; create|connect) echo test-id;; *) exit 1;; esac;;\n  inspect) cat "$EGRESS_JSON";;\n  *) exit 1;;\nesac\n`);
  const gate=path.join(root,'gate');await mkdir(gate);
  const networkJson=path.join(root,'network.json'),egressJson=path.join(root,'egress.json');
  await writeFile(networkJson,JSON.stringify([{Name:'smaartex-browser-jobs',Driver:'bridge',Internal:true,EnableIPv6:false,Options:{'com.docker.network.bridge.name':'br-sma-browser'},IPAM:{Config:[{Subnet:'172.22.0.0/24'}]},Labels:{'smaartex.browser':'jobs'}}]));
  await writeFile(egressJson,JSON.stringify([{Name:'/smaartex-egress',State:{Running:true},Config:{Labels:{'com.docker.compose.service':'egress'}},NetworkSettings:{Networks:{'smaartex-browser-jobs':{IPAddress:'172.22.0.2',Aliases:['smaartex-egress']}}}}]));
  const enabled=path.join(root,'enabled');await writeFile(enabled,'enabled');
  const boot=(await readFile('/proc/sys/kernel/random/boot_id','utf8')).trim();
  const revision=(await readFile('/opt/smaartex-code/infra/egress-policy-revision','utf8')).trim();
  await writeFile(path.join(gate,'ready'),`${boot} ${revision}\n`);
  const env={...process.env,PATH:`${bin}:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin`,COMMANDS:path.join(root,'commands4'),COMMANDS6:path.join(root,'commands6'),RESTORE4:path.join(root,'restore4'),RESTORE6:path.join(root,'restore6'),NETWORK_JSON:networkJson,EGRESS_JSON:egressJson,SMAARTEX_ROOT:'/opt/smaartex-code',SMAARTEX_EGRESS_GATE_DIR:gate,SMAARTEX_BROWSER_ENABLED_FILE:enabled,SMAARTEX_BROWSER_FIREWALL_LOCK:path.join(root,'lock')};
  return {root,gate,boot,revision,env};
}

test('browser firewall allows only worker-to-Squid and established reply, with isolated IPv6 policy gate',async t=>{
  const f=await fixture();t.after(()=>rm(f.root,{recursive:true,force:true}));
  const run=spawnSync('bash',['/opt/smaartex-code/scripts/browser-gateway-firewall.sh'],{encoding:'utf8',timeout:10000,env:f.env});
  assert.equal(run.status,0,run.stderr);
  assert.equal(await readFile(path.join(f.gate,'browser-ready'),'utf8'),`${f.boot} 1\n`);
  const v4=await readFile(f.env.RESTORE4,'utf8'),v6=await readFile(f.env.RESTORE6,'utf8');
  assert.match(v4,/-A SMAARTEX-BROWSER -s 172\.22\.0\.0\/24 -d 172\.22\.0\.2 -p tcp --dport 3128 -j RETURN/);
  assert.match(v4,/-A SMAARTEX-BROWSER -s 172\.22\.0\.2 -d 172\.22\.0\.0\/24 -p tcp --sport 3128 -m conntrack --ctstate ESTABLISHED,RELATED --ctdir REPLY -j RETURN/);
  assert.match(v4,/-A SMAARTEX-BROWSER -s 172\.22\.0\.0\/24 -j DROP/);
  assert.match(v4,/-A SMAARTEX-BROWSER -d 172\.22\.0\.0\/24 -j DROP/);
  assert.match(v4,/-A SMAARTEX-BROWSER-HOST -s 172\.22\.0\.0\/24 -j DROP/);
  assert.match(v6,/-A SMAARTEX-BROWSER6 -i br-sma-browser -j DROP/);
  assert.match(v6,/-A SMAARTEX-BROWSER6 -o br-sma-browser -j DROP/);
  assert.match(await readFile(f.env.COMMANDS,'utf8'),/ipset add smaartex-egress-aliases 172\.22\.0\.2 -exist/);
  assert.doesNotMatch(await readFile(f.env.COMMANDS,'utf8'),/SMAARTEX-EGRESS/);
});

test('browser firewall failure gates only browser traffic and leaves its ready marker absent',async t=>{
  const f=await fixture();t.after(()=>rm(f.root,{recursive:true,force:true}));
  const run=spawnSync('bash',['/opt/smaartex-code/scripts/browser-gateway-firewall.sh'],{encoding:'utf8',timeout:10000,env:{...f.env,FAIL_IPV6:'1'}});
  assert.notEqual(run.status,0);
  await assert.rejects(readFile(path.join(f.gate,'browser-ready')),{code:'ENOENT'});
  const v4=await readFile(f.env.COMMANDS,'utf8'),v6=await readFile(f.env.COMMANDS6,'utf8');
  assert.match(v4,/SMAARTEX-BROWSER-FAILCLOSED/);
  assert.match(v4,/SMAARTEX-BROWSER-HOST-FAILCLOSED/);
  assert.match(v6,/SMAARTEX-BROWSER6-FAILCLOSED/);
  assert.doesNotMatch(v4,/SMAARTEX-EGRESS/);
  assert.doesNotMatch(v6,/SMAARTEX-EGRESS/);
});
