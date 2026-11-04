import {readFileSync} from 'node:fs';

// Keep the Docker default deny profile; allow the namespace syscalls needed
// by Chromium's own sandbox without granting SYS_ADMIN or using host IPC.
const browserSeccomp=JSON.parse(readFileSync(new URL('./browser-seccomp.json',import.meta.url),'utf8'));
export const browserSecurityOptions=['no-new-privileges:true',`seccomp=${JSON.stringify(browserSeccomp)}`];
export const browserShmSize=512*1024*1024;
