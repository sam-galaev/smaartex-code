import {pool,migrate} from '../packages/db/index.ts';
import {username,password} from '../apps/control-plane/src/security.ts';
import {randomUUID,randomBytes} from 'node:crypto';
import argon2 from 'argon2';
let input='';for await(const c of process.stdin)input+=c;const v=JSON.parse(input);username.parse(v.username);password.parse(v.password);if(!['admin','user'].includes(v.role))throw new Error('Invalid role');
await migrate();const hashed=await argon2.hash(v.password,{type:argon2.argon2id,memoryCost:65536,timeCost:3});
await pool.query('INSERT INTO users(id,username,password_hash,role) VALUES($1,$2,$3,$4) ON CONFLICT(username) DO UPDATE SET password_hash=EXCLUDED.password_hash,disabled=false,updated_at=now()',[randomUUID(),v.username,hashed,v.role]);
await pool.query('DELETE FROM user_sessions WHERE user_id=(SELECT id FROM users WHERE username=$1)',[v.username]);
await pool.end();console.log('Profile saved; previous sessions revoked.');
