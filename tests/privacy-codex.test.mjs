import test from 'node:test';
import assert from 'node:assert/strict';
import {auditImage} from '../scripts/audit-codex-image.mjs';
test('real candidate runtime audits every model and resumes saved history without account credentials',{timeout:300000},async()=>{
 const audit=await auditImage(process.env.CODEX_TEST_IMAGE||'smaartex-workspace:0.161.0-capabilities-v1');
 assert.ok(audit.models.length);assert.ok(audit.models.every(m=>m.ok));
 assert.ok(audit.models.every(m=>m.tools.includes('web_search')));
});
