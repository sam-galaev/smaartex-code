import fs from 'node:fs/promises';
import path from 'node:path';
import {randomBytes, createCipheriv, createDecipheriv, createHash} from 'node:crypto';

export class Vault {
  constructor(directory, keyFile) { this.directory = directory; this.keyFile = keyFile; }
  async init() {
    await fs.mkdir(this.directory, {recursive:true, mode:0o700});
    await fs.chmod(this.directory, 0o700);
    const raw = await fs.readFile(this.keyFile);
    if (raw.length < 32) throw new Error('Vault key must contain at least 32 bytes');
    this.key = createHash('sha256').update(raw).digest();
  }
  async atomic(name, value, mode=0o600) {
    const target = path.join(this.directory, name), tmp = `${target}.${randomBytes(8).toString('hex')}.tmp`;
    const f = await fs.open(tmp, 'wx', mode);
    try { await f.writeFile(value); await f.sync(); } finally { await f.close(); }
    await fs.rename(tmp, target);
    const d = await fs.open(this.directory, 'r'); try { await d.sync(); } finally { await d.close(); }
  }
  async save(record) {
    const nonce = randomBytes(12), cipher = createCipheriv('aes-256-gcm', this.key, nonce);
    const ciphertext = Buffer.concat([cipher.update(JSON.stringify(record)), cipher.final()]);
    await this.atomic('oauth-record', JSON.stringify({version:1, nonce:nonce.toString('base64'), tag:cipher.getAuthTag().toString('base64'), ciphertext:ciphertext.toString('base64')}));
  }
  async load() {
    let blob;
    try { blob = JSON.parse(await fs.readFile(path.join(this.directory,'oauth-record'), 'utf8')); }
    catch (err) { if(err.code === 'ENOENT') return null; throw err; }
    if (blob.version !== 1) throw new Error('Unsupported vault format');
    const decipher = createDecipheriv('aes-256-gcm', this.key, Buffer.from(blob.nonce,'base64'));
    decipher.setAuthTag(Buffer.from(blob.tag,'base64'));
    return JSON.parse(Buffer.concat([decipher.update(Buffer.from(blob.ciphertext,'base64')), decipher.final()]).toString());
  }
  async clear() { await fs.rm(path.join(this.directory,'oauth-record'),{force:true}); }
  async withLock(fn) {
    const lock = path.join(this.directory,'refresh.lock');
    let f;
    for(let i=0;i<300;i++) {
      try { f = await fs.open(lock,'wx',0o600); await f.writeFile(String(Date.now())); break; }
      catch(err) {
        if (err.code !== 'EEXIST') throw err;
        const stat = await fs.stat(lock).catch(()=>null);
        if(stat && Date.now()-stat.mtimeMs > 120000) await fs.rm(lock,{force:true});
        await new Promise(r=>setTimeout(r,100));
      }
    }
    if(!f) throw new Error('Credential operation is busy');
    try { return await fn(); } finally { await f.close(); await fs.rm(lock,{force:true}); }
  }
}
