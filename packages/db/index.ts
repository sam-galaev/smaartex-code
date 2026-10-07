import pg from 'pg';
import { readFileSync, readdirSync } from 'node:fs';
import {createHash} from 'node:crypto';
export const pool = new pg.Pool({host:process.env.PGHOST||'postgres',port:Number(process.env.PGPORT||5432),database:process.env.POSTGRES_DB||'smaartex-code',user:process.env.POSTGRES_USER||'smaartex-code',password:readFileSync(process.env.POSTGRES_PASSWORD_FILE||'/run/secrets/postgres_password','utf8').trim(),max:12});
export async function migrate(){
 const c=await pool.connect();
 try{
  await c.query('BEGIN');await c.query('SELECT pg_advisory_xact_lock(73198021)');
  await c.query('CREATE TABLE IF NOT EXISTS schema_migrations(name text PRIMARY KEY,checksum text NOT NULL,applied_at timestamptz NOT NULL DEFAULT now())');
  for(const name of readdirSync(new URL('./migrations/',import.meta.url)).filter(x=>x.endsWith('.sql')).sort()){
   const sql=readFileSync(new URL('./migrations/'+name,import.meta.url),'utf8');const checksum=createHash('sha256').update(sql).digest('hex');
   const {rows}=await c.query('SELECT checksum FROM schema_migrations WHERE name=$1',[name]);
   if(rows.length){if(rows[0].checksum!==checksum)throw new Error('Applied database migration was modified');continue;}
   await c.query(sql);await c.query('INSERT INTO schema_migrations(name,checksum) VALUES($1,$2)',[name,checksum]);
  }
  await c.query('COMMIT');
 }catch(e){await c.query('ROLLBACK');throw e;}finally{c.release();}
}
