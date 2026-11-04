# Browser and system packages in workspaces

Every new workspace has Playwright and a matching Chromium headless shell. Both
Shell and Agent use the managed HTTP proxy. Direct public DNS from a workspace
is intentionally unavailable; the egress proxy resolves destination names.

```sh
smaartex-http-diagnostic https://rutube.ru/
smaartex-browser --smoke
smaartex-browser https://rutube.ru/
smaartex-browser https://rutube.ru/ --capture-json rutube-responses.json --wait-ms 5000
workspace-packages install ffmpeg
workspace-packages status
```

Package installation accepts 1–50 bare Debian package names per request, from
the base distribution's signed HTTPS Debian repositories. Names are individual
arguments; URLs, paths, version selectors and apt flags are not accepted. A
request retains previously applied packages. Repeating the same request on the
same base images does not create a new job. Agent requests are refused while
the agent has read-only project access.

Jobs move through `queued`, `building`, `pending_restart`, and `applied`.
`failed` includes a bounded error category, not the raw apt output. A failed
build leaves the active workspace intact. Only one package job builds at a time
per manager. Each role is built from an immutable base in a disposable container
without user files, credentials, host mounts or Docker socket. A root installer
is used only in that disposable container. The resulting runtime remains UID
1000 with read-only rootfs, dropped capabilities and Chromium sandbox enabled.

When the UI or command reports `pending_restart`, finish the current task and
use **Stop**, then **Start**. Installation never stops a running agent turn.
Start verifies both containers and their persistent mounts, journals their old
images, creates and probes the new pair, then marks the job applied. A failed
probe restores the old images. A manager restart recovers interrupted builds
and rolls back interrupted image replacement before accepting requests. Files,
Git identity and Codex history remain on their existing persistent mounts.

The public API is owner-scoped `POST /api/workspaces/:id/packages` with
`{"packages":["ffmpeg"]}` and `GET /api/workspaces/:id/packages`. Mutating browser
requests use the existing session and CSRF checks. Both return
`{job:{id,state,packages,error?,updatedAt}|null,applied:string[]}`.
The terminal command uses a per-workspace Unix socket and a role-scoped
credential. It cannot select a different workspace or execute arbitrary root
commands. Platform credentials never enter the workspace.

State is in the manager-owned `manager/packages/<workspace-id>.json`, outside
workspace mounts. It records immutable bases, requested packages, per-role
resolved versions, resulting image IDs and previous applied image references.
Do not prune package or compatibility images referenced by this state, registry
runtime images, update journals or any existing container. Disk admission stops
new builds when less than 2 GiB remains; builders have CPU, memory and time limits.

## Build and verify before rollout

```sh
npm run typecheck
npm run typecheck --workspace=@smaartex/web
npm run test:capabilities
docker build -t smaartex-workspace:0.161.0-browser-packages-v1 -f docker/workspace/Dockerfile .
scripts/workspace-browser-smoke.sh smaartex-workspace:0.161.0-browser-packages-v1 services/workspace-manager/src/browser-seccomp.json
RUN_WORKSPACE_CAPABILITIES_LIVE=1 WORKSPACE_CAPABILITIES_IMAGE=smaartex-workspace:0.161.0-browser-packages-v1 npm run test:capabilities-live
```

The live test is opt-in and creates its own manager state, service containers
and networks. It must not attach to production services. The seccomp profile is
based on Moby's default profile, with the namespace and `chroot` syscalls needed
inside Chromium's user namespace; it does not grant `SYS_ADMIN` or `SYS_CHROOT`.

Rollout is a separate operator action: build the workspace image **before**
restarting the updated manager, control-plane and web services. Existing busy
workspaces remain on their current images until Stop → Start. The UI reports
pending runtime migration. Older pinned Codex versions are copied unchanged
onto the new capability base; managed packages are rebuilt when their bases
change. Codex updates defer while a package job is active and preserve installed
packages when they proceed.

Before releasing, check one disposable workspace's browser launch, real
proxied JSON response, package installation, failed-package recovery and file
preservation. For RUTUBE, use an actual observed data request; a channel's HTML
document is not evidence of a broken proxy or a successful JSON import.
This change does not import videos, enable publishing or establish production
server access.
