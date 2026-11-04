import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {managedCodexConfigBootstrap,withManagedShellEnvironmentPolicy} from '../services/workspace-manager/src/runtime-codex-config.ts';

const managed=['HTTP_PROXY','HTTPS_PROXY','http_proxy','https_proxy','NO_PROXY','no_proxy','NODE_USE_ENV_PROXY','WORKSPACE_PACKAGES_TOKEN','WORKSPACE_PACKAGES_SOCKET'];

test('legacy pinned Codex config gains only the fixed proxy shell variables, idempotently',()=>{
 const old='approval_policy = "never"\nsandbox_mode = "danger-full-access"\n[shell_environment_policy]\ninherit = "all"\ninclude_only = ["PATH", "HOME", "USER"]\n[features]\napps = false\n';
 const updated=withManagedShellEnvironmentPolicy(old);
 for(const name of ['PATH','HOME','USER',...managed])assert.match(updated,new RegExp(`"${name}"`));
 assert.equal((updated.match(/include_only\s*=/g)||[]).length,1);
 assert.match(updated,/approval_policy = "never"/);assert.match(updated,/sandbox_mode = "danger-full-access"/);assert.match(updated,/inherit = "all"/);assert.match(updated,/apps = false/);
 assert.equal(withManagedShellEnvironmentPolicy(updated),updated);
});

test('multiline arrays and a missing allowlist retain other settings and table contents',()=>{
 const old='[shell_environment_policy]\ninherit = "core"\n# managed allowlist\ninclude_only = [\n "PATH",\n "HOME", # base\n]\n[shell_environment_policy.filters]\n"GIT_*" = "exclude"\n[features]\napps = false\n';
 const updated=withManagedShellEnvironmentPolicy(old);
 assert.match(updated,/inherit = "core"/);assert.match(updated,/"GIT_\*" = "exclude"/);assert.match(updated,/apps = false/);
 for(const name of ['PATH','HOME',...managed])assert.match(updated,new RegExp(`"${name}"`));
 const without='approval_policy = "never"\n[shell_environment_policy]\ninherit = "all"\n[features]\napps = false\n';
 const added=withManagedShellEnvironmentPolicy(without);
 assert.match(added,/include_only = \[/);assert.match(added,/\[features\]/);
});

test('runtime bootstrap patches a legacy image config and its approved names reach a child shell',async()=>{
 const dir=await fs.mkdtemp(path.join(os.tmpdir(),'codex-runtime-policy-'));
 try{
  const source=path.join(dir,'image-config.toml'),target=path.join(dir,'home','.codex','config.toml');
  await fs.writeFile(source,'approval_policy = "never"\n[shell_environment_policy]\ninherit = "all"\ninclude_only = ["PATH", "HOME"]\n[features]\napps = false\n');
  await fs.mkdir(path.dirname(target),{recursive:true});await fs.writeFile(target,'legacy readonly config');await fs.chmod(target,0o444);
  const bootstrap=spawnSync(process.execPath,['-e',managedCodexConfigBootstrap(source,target,path.join(dir,'home'))],{encoding:'utf8'});
  assert.equal(bootstrap.status,0,bootstrap.stderr);
  const config=await fs.readFile(target,'utf8');
  assert.equal((await fs.stat(target)).mode&0o777,0o600);
  const match=config.match(/include_only\s*=\s*(\[[^\]]*\])/s);assert.ok(match);
  const allowed=JSON.parse(match[1]);for(const name of managed)assert.ok(allowed.includes(name));
  // Codex applies include_only to spawned commands: exercise the resulting
  // allowlist against the same fixed environment passed to managed containers.
  const sourceEnv={PATH:'/usr/bin:/bin',HOME:'/home/dev',HTTP_PROXY:'http://smaartex-egress:3128',HTTPS_PROXY:'http://smaartex-egress:3128',http_proxy:'http://smaartex-egress:3128',https_proxy:'http://smaartex-egress:3128',NO_PROXY:'localhost,127.0.0.1,auth-broker',no_proxy:'localhost,127.0.0.1,auth-broker',NODE_USE_ENV_PROXY:'1',WORKSPACE_PACKAGES_TOKEN:'per-workspace-role-token',WORKSPACE_PACKAGES_SOCKET:'/run/workspace-packages/api.sock',UNRELATED_SECRET:'must-not-pass'};
  const childEnv=Object.fromEntries(allowed.filter(name=>name in sourceEnv).map(name=>[name,sourceEnv[name]]));
  const child=spawnSync('/bin/sh',['-c','printf "%s\\n" "$NODE_USE_ENV_PROXY" "$http_proxy" "$https_proxy" "$NO_PROXY" "$WORKSPACE_PACKAGES_TOKEN" "$WORKSPACE_PACKAGES_SOCKET"; test -z "${UNRELATED_SECRET+x}"'],{env:childEnv,encoding:'utf8'});
  assert.equal(child.status,0,child.stderr);assert.deepEqual(child.stdout.trim().split('\n'),['1','http://smaartex-egress:3128','http://smaartex-egress:3128','localhost,127.0.0.1,auth-broker','per-workspace-role-token','/run/workspace-packages/api.sock']);
 }finally{await fs.rm(dir,{recursive:true,force:true});}
});

test('malformed legacy allowlists fail closed instead of replacing policy',()=>{
 assert.throws(()=>withManagedShellEnvironmentPolicy('[shell_environment_policy]\ninclude_only = [42]\n'),/TOML string array/);
});

test('bootstrap atomically replaces a symlink target without writing through it',async()=>{
 const dir=await fs.mkdtemp(path.join(os.tmpdir(),'codex-runtime-symlink-'));
 try{
  const source=path.join(dir,'image.toml'),home=path.join(dir,'home'),targetDir=path.join(home,'.codex'),target=path.join(targetDir,'config.toml'),outside=path.join(dir,'outside.toml');
  await fs.mkdir(targetDir,{recursive:true});await fs.writeFile(source,'[shell_environment_policy]\ninclude_only = ["PATH"]\n');await fs.writeFile(outside,'do not change');await fs.symlink(outside,target);
  const result=spawnSync(process.execPath,['-e',managedCodexConfigBootstrap(source,target,home)],{encoding:'utf8'});
  assert.equal(result.status,0,result.stderr);assert.equal(await fs.readFile(outside,'utf8'),'do not change');assert.equal((await fs.lstat(target)).isSymbolicLink(),false);assert.match(await fs.readFile(target,'utf8'),/"NODE_USE_ENV_PROXY"/);
 }finally{await fs.rm(dir,{recursive:true,force:true});}
});

test('bootstrap rejects a symlinked Codex home directory without touching its destination',async()=>{
 const dir=await fs.mkdtemp(path.join(os.tmpdir(),'codex-runtime-parent-symlink-'));
 try{
  const source=path.join(dir,'image.toml'),home=path.join(dir,'home'),outside=path.join(dir,'outside');
  await fs.mkdir(home);await fs.mkdir(outside);await fs.writeFile(source,'[shell_environment_policy]\ninclude_only = ["PATH"]\n');await fs.symlink(outside,path.join(home,'.codex'));
  const result=spawnSync(process.execPath,['-e',managedCodexConfigBootstrap(source,path.join(home,'.codex/config.toml'),home)],{encoding:'utf8'});
  assert.notEqual(result.status,0);assert.deepEqual(await fs.readdir(outside),[]);
 }finally{await fs.rm(dir,{recursive:true,force:true});}
});
