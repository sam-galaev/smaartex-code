import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {spawnSync} from 'node:child_process';

const src=name=>readFileSync(new URL('../scripts/browser-gateway-'+name+'.sh',import.meta.url),'utf8');
test('deploy cleanup releases only the drain marker it created before cutover',()=>{
  const deploy=src('deploy');
  const cleanup=deploy.slice(deploy.indexOf('cleanup(){'),deploy.indexOf('trap cleanup'));
  for(const [created,cutover,expected] of [[1,0,'remove'],[0,0,''],[1,1,'']]){
    const shell='set -eu\n'+cleanup+'\nmaintenance_file=fixture\ndeployment_succeeded=0\nenabled_created=0\nmaintenance_created='+created+'\ncutover_started='+cutover+'\nrm(){ echo remove; }\ncleanup';
    const result=spawnSync('bash',['-c',shell],{encoding:'utf8'});
    assert.equal(result.status,0,result.stderr);assert.equal(result.stdout.trim(),expected);
  }
});
test('rollback takes a fresh fully checked inventory before deleting relays by container ID',()=>{
  const rollback=src('rollback');
  const stop=rollback.indexOf('docker stop --time');
  const fresh=rollback.indexOf('\ninspect_relays\n',stop);
  const remove=rollback.indexOf('for id in "${relay_ids[@]}"',fresh);
  assert.ok(stop>=0 && fresh>stop && remove>fresh);
  const scan=rollback.slice(rollback.indexOf('inspect_relays(){'),rollback.indexOf('\ninspect_relays\n'));
  assert.match(scan,/\.\[0\]\.Type=="bind"/);assert.match(scan,/relay_ids\+=\("\$id"\)/);
});
