import assert from 'node:assert/strict';
import {mkdtemp,readFile,writeFile,chmod,rm,access} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import test from 'node:test';

test('failed firewall refresh keeps Squid gated; a successful repair removes only its fail-closed chains',async()=>{
  const dir=await mkdtemp(path.join(os.tmpdir(),'smaartex-firewall-test-'));
  try{
    const bin=path.join(dir,'bin'),gate=path.join(dir,'gate'),rules4=path.join(dir,'rules4'),rules6=path.join(dir,'rules6');
    const fs=await import('node:fs/promises');await fs.mkdir(bin);
    const put=async(name,contents)=>{const file=path.join(bin,name);await writeFile(file,contents);await chmod(file,0o755);};
    const iptables=`#!/bin/sh
set -eu
cmd=$1; shift
case "$cmd" in
  -C) chain=$1; shift; needle="$chain $*"; grep -Fqx -- "$needle" "$RULES" 2>/dev/null ;;
  -I) chain=$1; shift; if [ "\${1:-}" = "1" ]; then shift; fi
    printf '%s %s\\n' "$chain" "$*" >> "$RULES" ;;
  -A) chain=$1; shift; printf '%s %s\\n' "$chain" "$*" >> "$RULES" ;;
  -D) chain=$1; shift; needle="$chain $*"; tmp="$RULES.tmp"; awk -v n="$needle" 'BEGIN{d=0} $0==n&&!d{d=1;next} {print}' "$RULES" > "$tmp" 2>/dev/null || :; mv "$tmp" "$RULES" ;;
  -S) exit 0 ;;
  *) exit 0 ;;
esac
`;
    const ip6=iptables.replaceAll('RULES', 'RULES6');
    await put('iptables',iptables);await put('ip6tables',ip6);
    await put('iptables-restore',`#!/bin/sh\ncat >/dev/null\nif [ -e "$FAIL_RESTORE" ]; then rm -f "$FAIL_RESTORE"; exit 1; fi\nexit 0\n`);
    await put('ip6tables-restore','#!/bin/sh\ncat >/dev/null\nexit 0\n');
    await put('ipset','#!/bin/sh\n[ "${1:-}" = test ] && exit 1\nexit 0\n');
    await put('docker','#!/bin/sh\nprintf \'{"proxy":{"IPAddress":"172.21.0.2"}}\\n\'\n');
    await put('jq','#!/bin/sh\nprintf \'172.21.0.2\\n\'\n');
    await put('ufw','#!/bin/sh\nexit 0\n');
    await put('getent','#!/bin/sh\nprintf "66.33.22.3 STREAM ssh.railway.com\\n"\n');
    await writeFile(rules4,'');await writeFile(rules6,'');
    const failRestore=path.join(dir,'fail-restore');await writeFile(failRestore,'1');
    const pathEnv=`${bin}:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin`;
    const run=()=>spawnSync('bash',['/opt/smaartex-code/scripts/firewall.sh'],{cwd:'/opt/smaartex-code',encoding:'utf8',timeout:30000,env:{...process.env,PATH:pathEnv,RULES:rules4,RULES6:rules6,FAIL_RESTORE:failRestore,SMAARTEX_EGRESS_GATE_DIR:gate,SMAARTEX_FIREWALL_LOCK:path.join(dir,'lock')}});
    const failed=run();assert.notEqual(failed.status,0,failed.stderr);assert.ok((await readFile(rules4,'utf8')).includes('DOCKER-USER -j SMAARTEX-EGRESS-FAILCLOSED'));
    await assert.rejects(()=>access(path.join(gate,'ready')));
    const repaired=run();assert.equal(repaired.status,0,repaired.stderr);assert.doesNotMatch(await readFile(rules4,'utf8'),/^(?:DOCKER-USER|INPUT|FORWARD) .*SMAARTEX-EGRESS-FAILCLOSED/m);assert.doesNotMatch(await readFile(rules6,'utf8'),/^(?:DOCKER-USER|INPUT|FORWARD) .*SMAARTEX-EGRESS-FAILCLOSED/m);
    const revision=(await readFile('/opt/smaartex-code/infra/egress-policy-revision','utf8')).trim();
    assert.match(await readFile(path.join(gate,'ready'),'utf8'),new RegExp(`^[0-9a-f-]+ ${revision}\\n$`));
  }finally{await rm(dir,{recursive:true,force:true});}
});
