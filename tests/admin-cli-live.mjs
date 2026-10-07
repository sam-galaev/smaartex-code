import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';

const base = 'http://127.0.0.1:8080';
const name = 'cli-fix-' + randomUUID().replaceAll('-', '');
const first = 'Test!' + randomBytes(24).toString('base64url');
const second = 'Test!' + randomBytes(24).toString('base64url');
const helper = ['exec', '-i', 'smaartex-control', 'node', '--import', 'tsx', 'scripts/admin-user.ts'];
const dbCode = `
const {pool}=await import('./packages/db/index.ts');
let input='';for await(const c of process.stdin)input+=c;const p=JSON.parse(input);
try {
 if(p.action==='exists') console.log((await pool.query('SELECT count(*)::int AS count FROM users WHERE username=$1',[p.name])).rows[0].count);
 else {
  const c=await pool.connect();
  try {
   await c.query('BEGIN');
   const r=await c.query('SELECT id FROM users WHERE username=$1 AND role=$2',[p.name,'user']);
   if(r.rows.length){
    await c.query('UPDATE audit_log SET actor_user_id=NULL,safe_metadata=safe_metadata || $2::jsonb WHERE actor_user_id=$1',[r.rows[0].id,JSON.stringify({test:'admin-cli-regression'})]);
    await c.query('DELETE FROM users WHERE id=$1',[r.rows[0].id]);
   }
   await c.query('COMMIT');
  }catch(e){await c.query('ROLLBACK');throw e;}finally{c.release();}
 }
}finally{await pool.end();}
`;
function db(action) {
 return execFileSync('docker', ['exec', '-i', 'smaartex-control', 'node', '--import', 'tsx', '--input-type=module', '-e', dbCode], {
  input: JSON.stringify({action, name}), encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'],
 }).trim();
}
function save(password, expected) {
 const r=spawnSync('docker',helper,{input:JSON.stringify({username:name,password,role:'user'}),encoding:'utf8'});
 assert.equal(r.status,expected,'CLI helper returned an unexpected exit code');
 const output=r.stdout+r.stderr;
 assert.ok(!output.includes(password),'CLI must not print passwords');
 assert.ok(!/ZodError|Traceback|at <anonymous>/.test(output),'CLI must not print stack traces');
 return output;
}
async function login(password) {
 return fetch(base+'/api/auth/login',{method:'POST',headers:{origin:base,'content-type':'application/json'},body:JSON.stringify({username:name,password})});
}
for(let attempt=0;;attempt++) {
 try{const r=await fetch(base+'/healthz');if(r.ok)break;}catch{}
 if(attempt>=40)throw new Error('Platform did not become healthy');
 await new Promise(r=>setTimeout(r,250));
}
assert.equal(db('exists'),'0','Fixture name already exists');
try {
 save(first,0);
 const signed=await login(first);assert.equal(signed.status,200,'New profile must authenticate');
 const cookie=signed.headers.get('set-cookie').split(';')[0];
 assert.match(save('Short9!',2),/12/);
 assert.equal((await fetch(base+'/api/me',{headers:{cookie}})).status,200,'Rejected password must leave the previous session intact');
 save(second,0);
 assert.equal((await fetch(base+'/api/me',{headers:{cookie}})).status,401,'Successful reset must revoke the old session');
 assert.equal((await login(first)).status,401,'Old password must stop working');
 assert.equal((await login(second)).status,200,'New password must authenticate');
 console.log('PASS: real profile creation, rejected short password without mutation, password reset and session revocation; no credentials printed.');
} finally {
 db('cleanup');
 assert.equal(db('exists'),'0','Temporary test profile must be removed');
}
