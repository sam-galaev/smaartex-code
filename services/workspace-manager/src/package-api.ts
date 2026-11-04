import { timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { chmod, chown, lstat, mkdir, unlink } from 'node:fs/promises';
import { validatePackageNames } from './packages.ts';

export type PackageRole = 'shell' | 'agent';
export type PackageSocketOptions = {
  directory: string;
  tokens: Record<PackageRole, string>;
  canInstall: (role: PackageRole) => boolean | Promise<boolean>;
  install: (packages: string[], role: PackageRole) => unknown | Promise<unknown>;
  status: () => unknown | Promise<unknown>;
};

const socketName = 'api.sock';
const bodyLimit = 16 * 1024;
const json = (res: ServerResponse, status: number, value: unknown) => {
  const body = JSON.stringify(value);
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(body), 'cache-control': 'no-store' });
  res.end(body);
};

function validToken(actual: string | undefined, expected: string): boolean {
  if (!actual || !expected) return false;
  const a = Buffer.from(actual), b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

async function readBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const part of req) {
    const chunk = Buffer.isBuffer(part) ? part : Buffer.from(part);
    size += chunk.length;
    if (size > bodyLimit) throw Object.assign(new Error('body too large'), { statusCode: 413 });
    chunks.push(chunk);
  }
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); }
  catch { throw Object.assign(new Error('invalid JSON'), { statusCode: 400 }); }
}

/** Creates a credential-scoped, per-workspace Unix socket API. No workspace key or id crosses this boundary. */
export async function createPackageSocket(options: PackageSocketOptions): Promise<{ close(): Promise<void> }> {
  await mkdir(options.directory, { recursive: true, mode: 0o711 });
  await chmod(options.directory, 0o711);
  await chown(options.directory, 0, 0);
  const path = `${options.directory}/${socketName}`;
  try {
    const old = await lstat(path);
    if (!old.isSocket() || old.isSymbolicLink()) throw new Error('unsafe existing package socket path');
    await unlink(path);
  } catch (error: any) { if (error.code !== 'ENOENT') throw error; }

  const server: Server = createServer(async (req, res) => {
    res.setTimeout(10_000, () => { res.destroy(); });
    try {
      const authorization = req.headers.authorization;
      const token = typeof authorization === 'string' && authorization.startsWith('Bearer ')
        ? authorization.slice(7) : undefined;
      // Evaluate both tokens to avoid leaking which role was supplied.
      const shellMatch = validToken(token, options.tokens.shell);
      const agentMatch = validToken(token, options.tokens.agent);
      if (!shellMatch && !agentMatch) return json(res, 401, { error: 'Unauthorized' });
      const role: PackageRole = shellMatch ? 'shell' : 'agent';
      const url = new URL(req.url ?? '/', 'http://workspace-packages');
      if (url.search || url.hash) return json(res, 404, { error: 'Not found' });
      if (req.method === 'GET' && url.pathname === '/status') {
        if (req.headers['content-length'] && Number(req.headers['content-length']) > bodyLimit) return json(res, 413, { error: 'Request too large' });
        return json(res, 200, await options.status());
      }
      if (req.method === 'POST' && url.pathname === '/install') {
        const input = await readBody(req);
        if (!input || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).length !== 1 || !('packages' in input)) return json(res, 400, { error: 'Expected {packages: string[]}' });
        let packages: string[];
        try {
          packages = validatePackageNames((input as { packages: unknown }).packages);
          if (packages.some(name => !/^[a-z0-9][a-z0-9+.-]+$/.test(name))) throw new Error('Invalid Debian package name');
        }
        catch (error: any) { return json(res, 400, { error: error.message }); }
        if (!await options.canInstall(role)) return json(res, 403, { error: 'Package installation is disabled for this role' });
        return json(res, 202, await options.install(packages, role));
      }
      return json(res, 404, { error: 'Not found' });
    } catch (error: any) {
      if (res.headersSent) return res.destroy();
      const code = Number.isInteger(error?.statusCode) ? error.statusCode : 503;
      json(res, code, { error: code === 400 ? 'Invalid request' : code === 413 ? 'Request too large' : 'Package service unavailable' });
    }
  });
  server.requestTimeout = 10_000;
  server.headersTimeout = 5_000;
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(path, () => { server.off('error', reject); resolve(); });
  });
  await chmod(path, 0o600);
  // Workspace containers run as UID 1000. The root-owned 0711 parent protects
  // socket discovery while the socket itself is usable only by that UID.
  await chown(path, 1000, 1000);
  return {
    close: async () => {
      await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
      try { const stat = await lstat(path); if (stat.isSocket() && !stat.isSymbolicLink()) await unlink(path); } catch (error: any) { if (error.code !== 'ENOENT') throw error; }
    }
  };
}
