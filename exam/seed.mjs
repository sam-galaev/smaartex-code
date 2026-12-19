import { text } from "node:stream/consumers";

const account = JSON.parse(await text(process.stdin));
const base = "http://127.0.0.1:3001";
const headers = { origin: process.env.APP_PUBLIC_URL, "content-type": "application/json" };
const login = await fetch(base + "/api/auth/login", {
  method: "POST", headers, body: JSON.stringify(account),
});
if (!login.ok) throw Error(`Demo login failed (${login.status})`);
headers.cookie = login.headers.get("set-cookie").split(";")[0];
headers["x-csrf-token"] = (await login.json()).csrfToken;

const response = await fetch(base + "/api/workspaces", { headers });
if (!response.ok) throw Error(`Demo workspace list failed (${response.status})`);
if (!(await response.json()).workspaces.length) {
  const name = account.username === "exam-a" ? "Сайт учебной команды" : "Каталог макетов";
  const created = await fetch(base + "/api/workspaces", {
    method: "POST", headers, body: JSON.stringify({ name }),
  });
  if (created.status !== 201) throw Error(`Demo project creation failed (${created.status})`);
}
await fetch(base + "/api/auth/logout", { method: "POST", headers });
