import {spawn} from 'node:child_process';
import {randomBytes,randomUUID} from 'node:crypto';
function db(source,input){return new Promise((resolve,reject)=>{const p=spawn('docker',['exec','-i','smaartex-control','node','--input-type=module','-e',`import {pool} from './packages/db/index.ts';import argon2 from 'argon2';let raw='';for await(const c of process.stdin)raw+=c;const input=JSON.parse(raw);try{${source}}catch(e){console.error(JSON.stringify({code:e.code,table:e.table,constraint:e.constraint}));process.exitCode=1;}finally{await pool.end();}`],{stdio:['pipe','pipe','pipe']});let out='',err='';p.stdout.on('data',c=>out+=c);p.stderr.on('data',c=>err+=c);p.on('error',reject);p.on('exit',code=>code===0?resolve(out):reject(Error('Temporary acceptance account operation failed: '+err)));p.stdin.end(JSON.stringify(input));});}
export async function createAccount(){
 const id=randomUUID(),username='verify-'+id.slice(0,8),password=randomBytes(32).toString('base64url');
 await db("await pool.query('INSERT INTO users(id,username,password_hash,role) VALUES($1,$2,$3,$4)',[input.id,input.username,await argon2.hash(input.password), 'admin']);",{id,username,password});
 return {id,username,password,cleanup:()=>cleanupAccount(id)};
}
export async function cleanupAccount(id){return db(`
 const c=await pool.connect();try{await c.query('BEGIN');
 for(const table of ['preview_tickets','turn_requests','codex_threads','runtime_instances'])await c.query('DELETE FROM '+table+' WHERE workspace_id IN (SELECT id FROM workspaces WHERE owner_user_id=$1)',[input.id]);
 await c.query('UPDATE audit_log SET workspace_id=NULL WHERE workspace_id IN (SELECT id FROM workspaces WHERE owner_user_id=$1)',[input.id]);await c.query('DELETE FROM workspaces WHERE owner_user_id=$1',[input.id]);await c.query('DELETE FROM user_sessions WHERE user_id=$1',[input.id]);await c.query('UPDATE audit_log SET actor_user_id=NULL WHERE actor_user_id=$1',[input.id]);await c.query('DELETE FROM users WHERE id=$1',[input.id]);await c.query('COMMIT');}catch(e){await c.query('ROLLBACK');throw e;}finally{c.release();}`,{id});}
