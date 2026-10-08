# Workspace runtime

This private service is the only platform process that receives the Docker socket. It
accepts an internal bearer credential from `/run/secrets/manager_key`; the control
plane checks user ownership before invoking it. Caller-supplied Docker names,
images, mounts and commands are never accepted. The registry at
`/srv/smaartex-code/manager/registry.json` binds each UUID permanently to its owner,
network slot and known Codex thread IDs.

Each workspace has two non-root containers, each with a read-only image, no Linux
capabilities, no privilege escalation, a default seccomp profile, CPU/RAM/PID
limits and its own internal network. Agent and shell share only their project and
the owner's Git identity. The agent additionally has a private CODEX_HOME. Only
the agent network includes the broker. Package and Git HTTP traffic uses the
restricted Squid proxy. Direct internet connections are unavailable; SSH Git
transport therefore requires additional explicit policy, while HTTPS Git/gh works.

The fixed subnet pool is `10.203.0.0/16`; host firewall rules must reject this pool
on host INPUT. Every `/28` reserves `.2` for egress, `.3` for the broker (agent
networks only), `.4` for preview and `.5` for its workspace container. The firewall
allows the fixed preview address set to reach workspace TCP port 3000. Docker's
isolated networks are supplemented by the host policy.
Shared proxy/broker/gateway attachments are reconciled before every workspace
operation, including after Compose container replacement.

Files are read inside the shell through `docker/workspace/files.py`. It walks
directory descriptors using `O_NOFOLLOW`, rejects absolute/traversal paths,
refuses binary and oversized files, writes by atomic replacement, and renames
with Linux `renameat2(RENAME_NOREPLACE)`. Deleting a directory requires it to be
empty. The editor never reads the host's filesystem.

Codex's official versioned app-server uses stdio JSON-RPC. Only fixed thread,
turn and model operations are available. The manager validates known thread IDs
before RPC, checks the project review digest, and audits effective features,
managed requirements and active MCP registrations before new work. Project
`.codex`, `.agents`, `.claude`, MCP and lifecycle hook configuration fails closed.
AGENTS/SPEC/roadmap documents require explicit approval of their current hashes.
Neither shells nor agents contain real ChatGPT credentials.

Stopping preserves projects, home directories, Codex threads and Git credentials.
An explicit stop persists a guard against automatic preview, file and WebSocket
reconnections; only the Start action clears it. Idle stops permit later lazy
resume. Preview requests themselves never start a stopped workspace.
Deletion quarantines the registry entry and stops its containers; `/restore`
re-enables that entry. No user Git directory is deleted with a workspace. The
control plane manages idle timers; `status` reports live terminals, turns and
additional processes so an active build or preview is not silently stopped.

Run filesystem safety checks with:

```sh
python3 -m unittest discover -s docker/workspace/tests -v
```

The preview gateway runs on a different origin for every workspace,
`http://<workspace-uuid>.smaartex.localhost:8081`, reached through the SSH tunnel. The
application uses `http://app.smaartex.localhost:8080`, so embedded previews remain
same-site while retaining a different origin. Modern
Chromium browsers resolve `*.localhost` to loopback without public DNS. Its
encrypted, host-only, HttpOnly cookie is bound to the host workspace and the
application login session. Every HTTP request and every WebSocket upgrade checks
that session; established HMR sockets are rechecked every 30 seconds. Cookies and
Authorization are removed before forwarding to project port 3000. Project
Set-Cookie and CORS headers are suppressed, so application-specific cookie login
inside development previews is intentionally unavailable. No project can change
gateway authorization. Embedded and separate-tab previews use the same gateway.

## Conversation modes

New conversations default to **Discuss**; existing conversations keep **Execute**.
Discuss and Plan mount the agent's project and Git identity directories read-only.
Execute restores writable mounts. A change between these access levels recreates
only the agent container after all active parent/child turns finish; shell terminals
and shell previews continue running. An Agent-target preview stops on that change
and needs restarting. Use the default Shell preview while discussing or planning.

The native `readOnly` sandbox cannot start inside our Docker seccomp/AppArmor
boundary because its nested Bubblewrap namespace is prohibited. The manager uses
the documented `externalSandbox` protocol policy instead and verifies Docker's
actual `/workspace` mount before every turn. No host sandbox capability is relaxed.
The immutable mount applies to commands and child agents; Codex's private history
and temporary directories remain writable. Collaboration mode and permissions are
sent explicitly for each turn, so Execute clears earlier planning instructions.

Session titles, modes, message drafts and diff review drafts belong to the public
database session. Native plans persist in the manager registry. Unanswered questions
are scoped to their native thread/turn and carry a runtime epoch; reconnecting restores
live questions without re-submitting a turn. A native thread that has never received a
turn has no rollout file: its saved empty metadata is restored after recreation, and
its native ID can be replaced on first resume while the public session ID stays stable.

## Runtime releases

`model/list` is fully paginated; model IDs and reasoning efforts come from the runtime catalog. An immutable agent image is selected per workspace from `manager/codex-releases.json`. The image carries both config and managed requirements; the bridge restores the image configuration into the private home before startup.

Authenticated `/runtime/update-timezones` and `/runtime/updates/apply` endpoints support the host updater. Apply is guarded by the local Monday 03:00–05:00 window, a workspace admission gate, in-flight request checks, active turns/children, terminals, and process checks. `bootstrap` skips only the calendar gate. Rollback journals in registry.json are recovered before accepting requests. Shell containers are preserved, and an initially stopped agent stays stopped.

Enabled capabilities are Code Mode, local child agents (four total thread slots, one child depth), and web search through the broker. Personal memory, plugins, apps, MCP and browser/computer capabilities remain disabled and audited.
