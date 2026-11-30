import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { DockerPackageBuilder, PACKAGE_INSTALL_SCRIPT } from '../services/workspace-manager/src/package-builder.ts';

test('installer compiles and writes valid signed HTTPS repository entries with apt arguments and policy cleanup', () => {
  const temp = mkdtempSync(path.join(tmpdir(), 'package-builder-'));
  const harness = String.raw`import builtins, io, os, subprocess, sys
script, root = sys.argv[1:]
compile(script, 'package-installer.py', 'exec')
real_open, real_exists, real_chmod, real_unlink, real_stat = builtins.open, os.path.exists, os.chmod, os.unlink, os.stat
sys.argv = ['installer', '["curl"]']
sys.excepthook = lambda *args: None
files = {'source': root+'/sources.list', 'policy': root+'/policy-rc.d'}
fixture = io.StringIO('ID=debian\nVERSION_CODENAME=bookworm\n')
original_policy = b'#!/bin/sh\nexit 101\n# stock image policy\n'
with real_open(files['policy'],'wb') as policy_file: policy_file.write(original_policy)
real_chmod(files['policy'],0o751)
def fake_open(name, mode='r', *args, **kwargs):
    if name == '/etc/os-release': return fixture
    if name == '/etc/apt/sources.list.d/smaartex-managed.list': return real_open(files['source'], mode)
    if name == '/usr/sbin/policy-rc.d': return real_open(files['policy'], mode)
    raise AssertionError('unexpected installer file: '+str(name))
builtins.open = fake_open
os.path.isfile = lambda name: name == '/usr/share/keyrings/debian-archive-keyring.gpg'
os.path.exists = lambda name: real_exists(files['policy']) if name == '/usr/sbin/policy-rc.d' else real_exists(name)
os.chmod = lambda name, mode: real_chmod(files['policy'] if name == '/usr/sbin/policy-rc.d' else name, mode)
os.stat = lambda name, *args, **kwargs: real_stat(files['policy'] if name == '/usr/sbin/policy-rc.d' else name, *args, **kwargs)
os.unlink = lambda name: real_unlink(files['policy'] if name == '/usr/sbin/policy-rc.d' else name)
calls=[]
def fake_run(args, **kwargs):
    calls.append((args, kwargs))
    assert real_open(files['policy']).read() == '#!/bin/sh\nexit 101\n'
    return type('Result',(),{'returncode':0,'stdout':''})()
subprocess.run=fake_run
subprocess.check_output=lambda args, **kwargs: 'curl\t8.5.0\n'
exec(script,{})
source=real_open(files['source']).read()
assert source.splitlines() == ['deb [signed-by=/usr/share/keyrings/debian-archive-keyring.gpg] https://deb.debian.org/debian bookworm main', 'deb [signed-by=/usr/share/keyrings/debian-archive-keyring.gpg] https://security.debian.org/debian-security bookworm-security main']
assert source.endswith('\n')
assert calls[0][0] == ['apt-get','-o','Dir::Etc::main=/dev/null','-o','Dir::Etc::parts=-','-o','Dir::Etc::sourcelist=/etc/apt/sources.list.d/smaartex-managed.list','-o','Dir::Etc::sourceparts=-','-o','APT::Get::AllowUnauthenticated=false','-o','Acquire::AllowInsecureRepositories=false','-o','DPkg::Use-Pty=0','update']
assert calls[1][0][-2:] == ['--no-install-recommends','curl']
assert calls[2][0] == ['dpkg','--audit'] and calls[2][1]['stdout'] == subprocess.PIPE
assert calls[0][1]['env']['DEBIAN_FRONTEND'] == 'noninteractive'
assert real_open(files['policy'],'rb').read() == original_policy
assert real_stat(files['policy']).st_mode & 0o7777 == 0o751
`;
  try {
    const output = execFileSync('python3', ['-c', harness, PACKAGE_INSTALL_SCRIPT, temp], { encoding: 'utf8' }).trim();
    assert.deepEqual(JSON.parse(output.slice('SMAARTEX_MANIFEST:'.length)), { curl: '8.5.0' });
  } finally { rmSync(temp, { recursive: true, force: true }); }
});

test('timed out build removes its disposable container and never commits an image', async () => {
  let removed = false, committed = false;
  const docker = {
    getImage(ref) { return { async inspect() { return { Id: ref.startsWith('sha256:') ? ref : `sha256:${'a'.repeat(64)}` }; } }; },
    async createContainer() {
      return {
        async attach() { return new PassThrough(); },
        async start() {},
        async wait() { return new Promise(() => {}); },
        async commit() { committed = true; return { Id: `sha256:${'b'.repeat(64)}` }; },
        async remove() { removed = true; }
      };
    },
    modem: { demuxStream() {} }
  };
  const builder = new DockerPackageBuilder({ docker, proxyNetwork: 'isolated-proxy', proxyUrl: 'http://10.0.0.2:3128', builderIp: '10.0.0.6', timeoutMs: 10 });
  await assert.rejects(builder.build({ workspaceId: 'w', jobId: 'j', packages: ['curl'], baseImages: { shell: 'shell', agent: 'agent' } }), /timed out/);
  assert.equal(removed, true);
  assert.equal(committed, false);
});

test('separate builder instances share one global build slot', async () => {
  let releaseFirst, active = 0, peak = 0, creates = 0;
  const firstGate = new Promise(resolve => { releaseFirst = resolve; });
  const docker = {
    getImage(ref) { return { async inspect() { return { Id: ref.startsWith('sha256:') ? ref : `sha256:${'c'.repeat(64)}` }; } }; },
    async createContainer(options) {
      creates++;
      const stream = new PassThrough();
      return {
        id: `serial-${creates}`,
        async attach() { return stream; },
        async start() { stream.end('SMAARTEX_MANIFEST:{"tree":"2.1"}\n'); },
        async wait() { active++; peak = Math.max(peak, active); if (options.Labels['smaartex.package-job'] === 'first' && options.Labels['smaartex.role'] === 'shell') await firstGate; active--; return { StatusCode: 0 }; },
        async commit() { return { Id: `sha256:${String(creates).padStart(64, '0')}` }; },
        async remove() {}
      };
    },
    modem: { demuxStream(source, stdout, stderr) { source.on('data', chunk => stdout.write(chunk)); source.on('end', () => { stdout.end(); stderr.end(); }); } }
  };
  const options = { docker, proxyNetwork: 'serial-test', proxyUrl: 'http://10.0.0.2:3128', builderIp: '10.0.0.6' };
  const input = jobId => ({ workspaceId: jobId, jobId, packages: ['tree'], baseImages: { shell: 'shell', agent: 'agent' } });
  const first = new DockerPackageBuilder(options).build(input('first'));
  for (let i = 0; i < 100 && creates === 0; i++) await new Promise(resolve => setTimeout(resolve, 1));
  const second = new DockerPackageBuilder(options).build(input('second'));
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(creates, 1, 'second builder must wait until first has built both roles');
  releaseFirst();
  await Promise.all([first, second]);
  assert.equal(creates, 4);
  assert.equal(peak, 1);
});

for (const truncated of [true,false]) test(truncated
  ? 'truncated attach releases the build slot even when container.start is pending'
  : 'the package build deadline also covers a stalled start acknowledgement', async () => {
  const gate = Promise.withResolvers();
  const timeoutMs = 80;
  let removed = false;
  const stream = new PassThrough();
  const docker = {
    modem: {demuxStream(source) { source.resume(); }},
    getImage() { return {inspect:async()=>({Id:'sha256:'+'a'.repeat(64)})}; },
    async createContainer() {return {
      async attach(){return stream;},
      async start(){if(truncated)stream.destroy();await gate.promise;},
      async wait(){return {StatusCode:0};},
      async remove(){removed=true;}
    };}
  };
  const builder = new DockerPackageBuilder({docker, proxyNetwork:'fixture', proxyUrl:'http://fixture:3128',builderIp:'10.0.0.6',timeoutMs});
  // A watchdog lets the original implementation unwind, including its configured timeout.
  let expired=false;
  const watchdog = setTimeout(()=>{expired=true;gate.resolve();},timeoutMs*4);
  try {
    await assert.rejects(builder.build({workspaceId:'w',jobId:'j',packages:['curl'],baseImages:{shell:'a',agent:'b'}}), truncated ? /premature close|disconnected/i : /timed out/i);
    assert.equal(expired,false);
    assert.equal(removed,true);
  } finally {clearTimeout(watchdog);gate.resolve();}
});
