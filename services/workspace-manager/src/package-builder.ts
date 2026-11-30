import Docker from 'dockerode';
import { PassThrough, type Duplex } from 'node:stream';
import { finished } from 'node:stream/promises';
import type { PackageImages, PackageManifest } from './packages.ts';

export const PACKAGE_INSTALL_SCRIPT = String.raw`import json, os, re, subprocess, sys
packages=json.loads(sys.argv[1])
if not packages or any(not re.fullmatch(r'[a-z0-9][a-z0-9+.-]{1,49}', p) for p in packages): sys.exit(20)
release={}
for line in open('/etc/os-release'):
    if '=' in line:
        k,v=line.rstrip().split('=',1); release[k]=v.strip().strip('"')
if release.get('ID') != 'debian': sys.exit(21)
suite=release.get('VERSION_CODENAME','')
if not re.fullmatch(r'[a-z0-9-]{1,32}', suite): sys.exit(22)
key='/usr/share/keyrings/debian-archive-keyring.gpg'
if not os.path.isfile(key): sys.exit(23)
open('/etc/apt/sources.list.d/smaartex-managed.list','w').write('deb [signed-by='+key+'] https://deb.debian.org/debian '+suite+' main\n'+'deb [signed-by='+key+'] https://security.debian.org/debian-security '+suite+'-security main\n')
env={'PATH':'/usr/sbin:/usr/bin:/sbin:/bin','HOME':'/root','LANG':'C.UTF-8','DEBIAN_FRONTEND':'noninteractive','http_proxy':os.environ.get('http_proxy',''),'https_proxy':os.environ.get('https_proxy',''),'HTTP_PROXY':os.environ.get('HTTP_PROXY',''),'HTTPS_PROXY':os.environ.get('HTTPS_PROXY',''),'no_proxy':'','NO_PROXY':''}
apt=['apt-get','-o','Dir::Etc::main=/dev/null','-o','Dir::Etc::parts=-','-o','Dir::Etc::sourcelist=/etc/apt/sources.list.d/smaartex-managed.list','-o','Dir::Etc::sourceparts=-','-o','APT::Get::AllowUnauthenticated=false','-o','Acquire::AllowInsecureRepositories=false','-o','DPkg::Use-Pty=0']
policy='/usr/sbin/policy-rc.d'
policy_exists=os.path.exists(policy)
policy_backup=open(policy,'rb').read() if policy_exists else None
policy_mode=os.stat(policy).st_mode & 0o7777 if policy_exists else None
try:
    open(policy,'w').write('#!/bin/sh\nexit 101\n')
    os.chmod(policy,0o755)
    if subprocess.run(apt+['update'],env=env,stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL).returncode: sys.exit(24)
    if subprocess.run(apt+['install','-y','--no-install-recommends']+packages,env=env,stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL).returncode: sys.exit(27)
    audit=subprocess.run(['dpkg','--audit'],env=env,stdout=subprocess.PIPE,stderr=subprocess.DEVNULL,text=True)
    if audit.returncode or audit.stdout.strip(): sys.exit(25)
    rows=subprocess.check_output(['dpkg-query','-W','-f='+chr(36)+'{binary:Package}\\t'+chr(36)+'{Version}\\n'],env=env,text=True,stderr=subprocess.DEVNULL)
finally:
    if policy_exists:
        open(policy,'wb').write(policy_backup)
        os.chmod(policy,policy_mode)
    else:
        os.unlink(policy)
print('SMAARTEX_MANIFEST:'+json.dumps({p:v for p,v in (line.split('\t',1) for line in rows.splitlines()) if p.split(':',1)[0] in packages},sort_keys=True))`;

export class PackageBuildError extends Error {
  constructor(readonly code: 'repository' | 'install' | 'audit' | 'timeout' | 'manifest' | 'builder') {
    super(code === 'repository' ? 'Could not refresh the Debian package repository' : code === 'install' ? 'Requested package or dependency could not be installed' : code === 'audit' ? 'Package database audit failed' : code === 'timeout' ? 'Package build timed out' : code === 'manifest' ? 'Package manifest was unavailable' : 'Package builder failed');
    this.name = 'PackageBuildError';
  }
}

type BuilderOptions = {
  docker: Docker;
  /** An internal network whose only egress is the managed HTTP(S) proxy. */
  proxyNetwork: string;
  proxyUrl: string;
  /** Static address on the isolated proxy network, reserved for package builders. */
  builderIp: string;
  memoryBytes?: number;
  nanoCpus?: number;
  timeoutMs?: number;
};

// Package requests and runtime updates share Docker storage. Keep only one
// disposable build active per manager process, even across builder instances.
let buildQueue: Promise<void> = Promise.resolve();

/** Docker adapter for disposable, mount-free Debian package builders. */
export class DockerPackageBuilder {
  constructor(private readonly options: BuilderOptions) {}

  async cleanupOrphans(workspaceId?: string): Promise<void> {
    const filters = { label: ['smaartex.package-builder=true', ...(workspaceId ? [`smaartex.workspace=${workspaceId}`] : [])] };
    const containers = await this.options.docker.listContainers({ all: true, filters });
    for (const item of containers) await this.options.docker.getContainer(item.Id).remove({ force: true }).catch(() => {});
  }

  async build(input: { workspaceId: string; jobId: string; packages: string[]; baseImages: PackageImages }): Promise<{ images: PackageImages; installedVersions: PackageManifest }> {
    const previous = buildQueue;
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    buildQueue = previous.then(() => gate);
    await previous;
    try { return await this.buildPair(input); }
    finally { release(); }
  }

  private async buildPair(input: { workspaceId: string; jobId: string; packages: string[]; baseImages: PackageImages }): Promise<{ images: PackageImages; installedVersions: PackageManifest }> {
    const images = {} as PackageImages;
    const installedVersions: PackageManifest = {};
    for (const role of ['shell', 'agent'] as const) {
      const source = input.baseImages[role];
      const baseInfo = await this.options.docker.getImage(source).inspect();
      if (!baseInfo.Id || !/^sha256:[a-f0-9]{64}$/.test(baseInfo.Id)) throw new Error('Package base image is not immutable');
      const base = baseInfo.Id;
      const proxyPort = new URL(this.options.proxyUrl).port || '3128';
      const runtimeProxyUrl = `http://smaartex-egress:${proxyPort}`;
      const container = await this.options.docker.createContainer({
        Image: base,
        name: `smaartex-pkg-${input.jobId}-${role}`,
        Entrypoint: ['/usr/bin/python3'],
        Cmd: ['-c', PACKAGE_INSTALL_SCRIPT, JSON.stringify(input.packages)],
        User: '0:0',
        Env: [`PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin`, `HOME=/home/dev`, `LANG=C.UTF-8`, `http_proxy=${runtimeProxyUrl}`, `https_proxy=${runtimeProxyUrl}`, `HTTP_PROXY=${runtimeProxyUrl}`, `HTTPS_PROXY=${runtimeProxyUrl}`, 'no_proxy=localhost,127.0.0.1,auth-broker', 'NO_PROXY=localhost,127.0.0.1,auth-broker'],
        Labels: { 'smaartex.package-builder': 'true', 'smaartex.workspace': input.workspaceId, 'smaartex.package-job': input.jobId, 'smaartex.role': role },
        HostConfig: {
          NetworkMode: this.options.proxyNetwork,
          CapDrop: ['NET_RAW'],
          SecurityOpt: ['no-new-privileges:true'],
          Memory: this.options.memoryBytes ?? 1024 * 1024 * 1024,
          NanoCpus: this.options.nanoCpus ?? 1_000_000_000,
          PidsLimit: 256,
          MemorySwap: this.options.memoryBytes ?? 1024 * 1024 * 1024,
          LogConfig: { Type: 'json-file', Config: { 'max-size': '8m', 'max-file': '2' } },
          AutoRemove: false
        },
        NetworkingConfig: { EndpointsConfig: { [this.options.proxyNetwork]: { IPAMConfig: { IPv4Address: this.options.builderIp } } } }
      });
      try {
        const stream = await container.attach({ stream: true, stdout: true, stderr: true }) as Duplex;
        const output = new PassThrough().setEncoding('utf8');
        const stderr = new PassThrough();
        stderr.resume();
        this.options.docker.modem.demuxStream(stream, output, stderr);
        const attachedOutputEnded = finished(stream, {writable:false, cleanup:true});
        let text = '';
        output.on('data', chunk => { text += chunk; if (text.length > 64 * 1024) text = text.slice(-64 * 1024); });
        const timeoutMs = this.options.timeoutMs ?? 5 * 60_000;
        let timeout: ReturnType<typeof setTimeout>;
        const timedOut = new Promise<never>((_, reject) => { timeout = setTimeout(() => reject(new PackageBuildError('timeout')), timeoutMs); timeout.unref?.(); });
        let result: { StatusCode: number };
        try {
          const run = container.start().then(() => container.wait());
          result = await Promise.race([Promise.all([run, attachedOutputEnded]).then(([status]) => status), timedOut]);
        } finally {
          clearTimeout(timeout!);
          stream.destroy();
        }
        if (result.StatusCode !== 0) throw new PackageBuildError(result.StatusCode === 24 ? 'repository' : result.StatusCode === 27 ? 'install' : result.StatusCode === 25 ? 'audit' : 'builder');
        const line = text.split(/\r?\n/).find(value => value.startsWith('SMAARTEX_MANIFEST:'));
        if (!line) throw new PackageBuildError('manifest');
        try { installedVersions[role] = JSON.parse(line.slice('SMAARTEX_MANIFEST:'.length)); }
        catch { throw new PackageBuildError('manifest'); }
        const imageConfig = structuredClone(baseInfo.Config ?? {});
        imageConfig.Labels = { ...(imageConfig.Labels ?? {}), 'smaartex.package-image': 'true', 'smaartex.workspace': input.workspaceId, 'smaartex.package-job': input.jobId, 'smaartex.role': role };
        // Docker commit merges Labels from the stopped builder container into
        // the image config. Override its lifecycle label so image/container
        // cleanup filters for package-builder=true cannot match the runtime.
        imageConfig.Labels['smaartex.package-builder'] = 'false';
        const committed = await container.commit({ _query: { container: container.id, repo: `smaartex-workspace-packages-${role}`, tag: input.jobId }, _body: imageConfig });
        const committedInfo = await this.options.docker.getImage(committed.Id).inspect();
        images[role] = committedInfo.Id;
      } finally {
        await container.remove({ force: true }).catch(() => {});
      }
    }
    return { images, installedVersions };
  }
}
