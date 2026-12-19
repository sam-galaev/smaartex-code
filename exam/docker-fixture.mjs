// The real workspace manager sees an empty Docker inventory in the exam.
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const socket = join(await mkdtemp(join(tmpdir(), "smaartex-exam-")), "docker.sock");
const server = createServer((req, res) => {
  const path = new URL(req.url, "http://localhost").pathname;
  res.setHeader("Content-Type", "application/json");
  if (req.method === "GET" && path === "/containers/json") {
    res.end("[]");
  } else if (req.method === "GET" && /^\/containers\/[^/]+\/json$/.test(path)) {
    res.writeHead(404).end('{"message":"No such container"}');
  } else {
    res.writeHead(503).end('{"message":"Workspace runtime is disabled for the exam"}');
  }
});
await new Promise(resolve => server.listen(socket, resolve));

const child = spawn(process.execPath, [
  "--import", "tsx", "services/workspace-manager/src/index.ts",
], { stdio: "inherit", env: { ...process.env, WORKSPACE_DOCKER_SOCKET: socket } });
for (const signal of ["SIGTERM", "SIGINT"]) {
  process.on(signal, () => child.kill(signal));
}
child.on("exit", code => server.close(() => process.exit(code ?? 1)));
