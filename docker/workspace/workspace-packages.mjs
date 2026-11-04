#!/usr/bin/env node
import http from 'node:http';

const command = process.argv[2];
const socketPath = process.env.WORKSPACE_PACKAGES_SOCKET || '/run/workspace-packages/api.sock';
const token = process.env.WORKSPACE_PACKAGES_TOKEN;

function usage() {
  console.error('Usage: workspace-packages status | workspace-packages install <package> [...]');
  process.exit(2);
}

if (!token) {
  console.error('Workspace package API token is unavailable.');
  process.exit(1);
}
if (command !== 'status' && command !== 'install') usage();
const packages = process.argv.slice(3);
if (command === 'status' && packages.length) usage();
if (command === 'install' && (packages.length < 1 || packages.length > 50)) usage();

let result;
try {
result = await new Promise((resolve, reject) => {
  const body = command === 'install' ? JSON.stringify({ packages }) : undefined;
  const req = http.request({
    socketPath,
    path: command === 'status' ? '/status' : '/install',
    method: command === 'status' ? 'GET' : 'POST',
    headers: { authorization: `Bearer ${token}`, ...(body ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) } : {}) },
    timeout: 12_000
  }, res => {
    const chunks = [];
    res.on('data', chunk => chunks.push(chunk));
    res.on('end', () => {
      let data;
      try { data = JSON.parse(Buffer.concat(chunks).toString('utf8')); }
      catch { reject(new Error('Package service returned an invalid response.')); return; }
      if (res.statusCode < 200 || res.statusCode >= 300) reject(new Error(data.error || 'Package request failed.'));
      else resolve(data);
    });
  });
  req.on('timeout', () => req.destroy(new Error('Package service request timed out.')));
  req.on('error', reject);
  if (body) req.end(body); else req.end();
});
} catch (error) {
  // Keep Node's exception stack (which can contain internal paths) out of the terminal.
  console.error(error instanceof Error ? error.message : 'Package request failed.');
  process.exit(1);
}

console.log(JSON.stringify(result, null, 2));
if (result?.job?.state === 'pending_restart') {
  console.log('Packages are ready. Finish the active task, then use Stop and Start in the workspace to apply them.');
} else if (result?.job?.state === 'applied') {
  console.log('Packages are available in Shell and Agent.');
} else if (command === 'install') {
  console.log('Package installation was accepted. Run `workspace-packages status` to follow progress.');
}
