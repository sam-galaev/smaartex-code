import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
const read = path => readFileSync(new URL('../'+path,import.meta.url),'utf8');
test('deployment and rollback drain through the state mount used by the controller',()=>{
  const mount=read('infra/compose.yaml').split('  browser-controller:\n')[1].split('  preview-gateway:\n')[0].match(/^ *- (\/[^:]+):(\/srv\/smaartex-code\/manager)$/m);
  assert.ok(mount);
  for(const op of ['deploy','rollback']){
    const script=read('scripts/browser-gateway-'+op+'.sh');
    assert.ok(script.includes('manager_state='+mount[1]+'\n'));
    assert.ok(script.includes('maintenance_file="$manager_state/browser-controller-maintenance"'));
    assert.ok(script.includes("== 'true/0/0/0'"));
  }
});
