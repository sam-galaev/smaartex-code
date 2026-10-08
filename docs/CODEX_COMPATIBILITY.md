# Codex / ChatGPT-plan compatibility research

Updated: 2026-10-08 UTC. Initial research: 2026-10-07. No personal `/root/.codex` credential or configuration files were read, copied, or changed during that research.

Current production policy permits Code Mode, local subagents and Responses web search. The earlier classic-tools-only profile and GPT-5.4/GPT-5.5 model allowlist are superseded. Personal ChatGPT memory, Apps/Plugins/MCP, automatic skills, hooks and browser/computer use remain disabled. The current workflow uses three conversation modes with Docker-enforced project mounts; see below. Deployment results and evidence are recorded in [DEPLOYMENT_REPORT.md](../DEPLOYMENT_REPORT.md).

## Initial pinned implementation (still deployed at the 2026-10-08 release)

- Official GitHub latest stable release resolved to `rust-v0.161.0`.
- Pinned source commit: `979011409de0a60b52f179721948e65531d26144`.
- Source checkout: `/tmp/smaartex-research/codex` (detached tag).
- Official standalone binary installed only into project vendor: `/opt/smaartex-code/vendor/codex`.
- Binary SHA256: `9a820c17865fa825d04db416818679a9d63bd72e50835c396f496e5684626c9c`.
- `codex-cli 0.161.0` verified. Real `app-server --strict-config --listen stdio://` initialize succeeded with isolated HOME/CODEX_HOME and clean project policy.
- Generated protocol schema: `/tmp/smaartex-research/schema` using this binary.

## Important compatibility finding

Native device login exists, but is not the documented direct-plan OAuth registration. Source `codex-rs/login/src/device_code_auth.rs` calls `/api/accounts/deviceauth/usercode` with a fixed Codex client, then polls `/deviceauth/token` and exchanges an authorization code. Its redirect is the issuer's `/deviceauth/callback`. Source `login/src/server.rs:build_authorize_url` requests native scopes `openid profile email offline_access api.connectors.read api.connectors.invoke` and has `resource: None`. The native client ID is `app_EMoamEEZ73f0CkXaXp7hrann`.

The official public SIWC flow instead requires dynamic registration, issued client ID, `resource=https://api.openai.com/v1`, and `chatgpt.tokens.use.direct resource.invoke`. Thus the device flow must not be declared compatible simply because a code is issued. Actual token scope/route success remain owner-dependent. Native `chatgptAuthTokens` injection is explicitly marked **UNSTABLE / FOR OPENAI INTERNAL USE ONLY** in `app-server-protocol/src/protocol/v2/account.rs`; it is excluded.

Real spike: at `2026-10-07T20:03:26Z`, isolated official app-server `account/login/start` with `type=chatgptDeviceCode` succeeded, returning verification URL `https://auth.openai.com/codex/device`. Code was saved only to protected owner-only `/srv/smaartex-code/secrets/openai/device-code.json`. Pending login was canceled because no owner confirmation occurred and its compatibility was not established. No secret/code appears in this report. Safe metadata: `/tmp/smaartex-research/device-spike-result.json`.

**Owner authorization and real inference passed on 2026-10-07.** Two independent workspaces completed code creation, Node execution, local Git commits and resume after container restart using the single SIWC session and GPT-5.5. Real rotation and both post-refresh existing-session turns passed on 2026-10-08; evidence is in `tests/refresh-live-evidence.json`. This is not API-key billing.

## Implemented supported production route

`services/auth-broker/index.mjs` supplies official SIWC public-client PKCE:

1. Retain stable VPS `urn:uuid` host ID.
2. Fresh state, OIDC nonce, PKCE S256 per attempt.
3. Authorize endpoint `https://auth.openai.com/api/accounts/authorize` with initial `dynamic_agent_client`, consistent app name `smaartex-code`, direct-plan scopes, resource, and exact loopback callback.
4. `http://127.0.0.1:1455/auth/callback` reaches the VPS only through SSH `-L 1455:127.0.0.1:1455`. Only host loopback should publish the listener.
5. Exchange code at `/api/accounts/oauth/token` with **issued** client ID and exact callback/resource.
6. Validate JWT RS256 signature against same-origin JWKS; issuer, audience, expiry, nonce, subject and granted direct-inference scopes.
7. Atomically encrypt credentials with AES-256-GCM in central vault. Agent containers never receive any actual OAuth credential.
8. Serialize refresh in-process and through a filesystem lock; replace rotating pair together. Use official resource-scoped refresh. Follow actual expiry/earliest refresh. Terminal invalid grant requires reconnection.
9. Official revoke endpoint discovered from OIDC metadata; disconnect reports unconfirmed remote revocation separately.

Live public OIDC discovery checked: issuer `https://auth.openai.com`, JWKS `https://auth.openai.com/.well-known/jwks.json`, RS256, revocation `/api/accounts/oauth/revoke`.

Broker admin8082 uses service bearer. Inference8083 exposes exactly `GET /v1/models` and `POST /v1/responses`, rejects redirects, ignores inbound Authorization and injects centrally owned access token. It streams SSE and cancels upstream when client disconnects. Responses enforce `store:false`, `stream:true`, array input; only the audited local-tool namespaces and Responses web search are admitted. No native `chatgpt.com/backend-api` route.

This proxy is an additional engineering layer. Real inference through it now passed in two separate app-servers; `tests/chatgpt-live-evidence.json` records the actual results. Refresh has a separate provider timing prerequisite and live evidence. Synthetic OAuth fixtures remain labeled and do not substitute for either result.

## Verified clean policy

Files: `/opt/smaartex-code/docker/workspace/policy/{requirements.toml,config.toml}`.

Important source evidence:

- `config/src/config_requirements.rs` supports exact managed `model_provider`, complete managed `model_providers`, feature requirements, allow_browser_and_computer_use, allow_appshots, allow_remote_control, allow_managed_hooks_only, and mcp_servers.
- `core/src/config/managed_features.rs` pins managed feature values over configured/runtime values. Unknown feature requirements only produce warnings, so arbitrary keys must not be treated as effective.
- `core/src/config/config_tests.rs:filter_mcp_servers_by_allowlist_blocks_all_when_empty` proves `mcp_servers = {}` blocks all ordinary MCP entries.
- `skip_host_skill_discovery=true` is insufficient by itself: the official app-server extension installs a HostSkillProvider that can require host skill discovery. The verified controls are `[skills] include_instructions=false` and `[skills.bundled] enabled=false`, plus no enabled skills or discovery errors in the effective `skills/list` result before every thread/turn. The current policy intentionally enables local agents, with four total thread slots and depth one; the former `[agents] enabled=false` profile is historical.
- `features list` on pinned binary verified every used feature name. Apps/plugins/browser/computer/multi-agent/goals/hooks are otherwise enabled by default in this release; an empty home by itself is insufficient.
- `features.personality` is removed/ignored; configuration `personality="none"` remains accepted. Do not claim personality feature pin is a security control.
- Verified RPCs: `config/read`, `configRequirements/read`, `experimentalFeature/list`, `mcpServerStatus/list`, `skills/list`. These are preferable to inventing `doctor` endpoints.
- No custom executor is required by this architecture: native official Codex executes local tools inside the dedicated non-root agent container. Use the restricted backend stdio bridge; never accept arbitrary browser RPC overrides.

Root-owned, read-only requirements force the exact custom broker provider, no browser/computer/appshots/remote-control, empty MCP allowlist, disabled plugins/apps/hooks/memory/goals/image generation/discovery, and the host-skill discovery flag. Code Mode, local multi-agent execution and cached/live web search are allowed. The workspace config enables agents with four total thread slots and depth one, disables skill instruction injection and bundled skills, sets both memory use/generation false, and supplies an empty base developer instruction. The server adds short mode-specific instructions for discussion/planning; physical mounts enforce the write boundary. `project_doc_max_bytes=0` disables implicit project AGENTS until explicit review; approved local instructions may be enabled by a server-controlled override. Project configuration/skill/hook files need scan/review before turn start, and override RPC fields must never be user supplied.

Each workspace uses independent HOME/CODEX_HOME, no auth.json, no host mounts, root-owned policy. The broker wire allowlist is a second fail-closed tool boundary. This does not mathematically prove all future server context behavior; official SIWC scope is the supported route that does not grant conversations/account context. Personal ChatGPT settings are never changed.

## Initial compatibility tests (historical results)

- Pinned version and generated schemas: PASS.
- Clean isolated app-server strict config + initialize: PASS.
- Native DeviceCode issue/cancel: PASS (authentication/inference NOT completed).
- `node --test tests/broker.test.mjs tests/broker-http.test.mjs`: 5 PASS.
- Tests cover real HTTP listener authorization/path boundaries, actual PKCE URL contract, state rejection, remote/unknown/historical tools rejection, no storage/unstreamed calls, encrypted atomic vault, serialized credential writes, tamper detection.
- Container managed-policy overrides, actual wire audit, real two-workspace inference/local tool execution/history isolation, and browser streaming are PASS. Real refresh is checked separately at the provider-permitted time. Remote GitHub authentication/push/PR remain owner-dependent.

## Official references fetched

- https://developers.openai.com/siwc/token-sharing-open-source/sign-in
- https://developers.openai.com/siwc/token-sharing-open-source/profiles-and-sessions
- https://developers.openai.com/siwc/token-sharing-open-source/token-reference
- https://developers.openai.com/siwc/token-sharing-open-source/codex-app-server
- https://developers.openai.com/siwc/token-sharing-open-source/preview-limitations
- https://developers.openai.com/codex/app-server
- https://github.com/openai/codex/tree/rust-v0.161.0
- https://auth.openai.com/.well-known/openid-configuration

## Additional runtime evidence and security review

The initial `tests/privacy-codex.test.mjs` capture used two real pinned app-server processes as UID1000 in an isolated filesystem root, with root-owned managed requirements, hostile project settings and conflicting CLI overrides. That historical profile advertised only `exec_command`, `request_user_input`, `view_image`, and `write_stdin`; this is not the current tool allowlist. Managed constraints held, MCP registrations were empty and unapproved AGENTS instructions were absent. Separate CODEX_HOME values prevented cross-thread listing/resume. After restarting process A, its persisted test thread resumed and excluded B's user message. The local capture server **deliberately rejects inference**, so this validates integration and context boundaries without claiming a model turn succeeded. Initial evidence is recorded in `tests/privacy-evidence.json`; current permitted-capability results are listed below.

A diagnostic distinction was verified experimentally: `config/read` returns merged requested configuration and can still display a project-requested `features.apps=true`. It is not by itself evidence that those capabilities are effective. Managed constraints appear in `configRequirements/read` under camelCase keys such as `featureRequirements` and `allowedWebSearchModes`. Actual feature booleans are returned by `experimentalFeature/list` under `data[].enabled`; actual MCP registrations come from `mcpServerStatus/list`. The negative test confirms the managed constraints win even when `config/read` exposes the conflicting request. Runtime validation may reject any such request outright as an additional fail-closed rule. `web_search="live"` is now allowed and is no longer a negative-policy example.

The pinned binary can leave its own `.system` skill files in persistent homes. The original skip-host-discovery flag did not prevent their automatic instruction injection. The explicit skills switches above fix that behavior. Tests now seed a preexisting `.system` skill and verify empty active skill registration and no skill catalog in the real outgoing payload; old files alone do not mean they are loaded. No personal skills or credentials are imported.

The shell environment policy uses `inherit="all"` followed by a strict `include_only` allowlist and Codex's default secret exclusions. Source inspection showed `inherit="none"` followed by `include_only` yields an empty environment, which would break HOME/Git configuration and the permitted egress proxy. The actual OAuth credential remains absent from the entire agent container.

`tests/broker-oauth-fixture.test.mjs` is explicitly a **simulated OAuth transport test** with temporary RSA keys. It passed JWT/scope validation, eight concurrent inference-proxy requests sharing one refresh rotation, SSE byte/request-ID preservation, upstream body cancellation when a client disconnects, denial of remote tools, disconnect during in-flight refresh, retention of issued client registration, and cancellation of an in-flight OAuth callback. A generation guard prevents a canceled callback from reactivating credentials. This test provides no real OpenAI authentication, inference, or quota evidence.

The broker accepts only known local Responses input item types; unknown future/hosted context types fail closed. All logs remain safe metadata only. OAuth refresh may reuse the already validated stored identity if the provider omits a new ID token; an expired old ID token is not incorrectly revalidated as a fresh grant.

An additional fail-closed payload guard rejects recognizable GitHub token prefixes with token-shaped contents and private-key headers, including function tool outputs. A meaningful unit test covers all supported GitHub prefixes and PEM/OpenSSH forms without exposing any match in error messages. This is a narrow extra safeguard: arbitrary/encoded/user-pasted secrets cannot be reliably inferred. Agent access to its own Git credentials remains intentionally allowed by SPEC §9.2; other owners' credentials and actual ChatGPT credentials remain outside its mounts.

## Current model catalog and SIWC tool adaptation

In the original restricted profile, a real GPT-6.1-Sol request was refused by the broker before upstream inference. Official Codex 0.161.0 model metadata can force `tool_mode=code_mode_only` and multi-agent v2 independently of feature flags. That finding led to a temporary GPT-5.4/GPT-5.5 allowlist. On 2026-10-08 the owner explicitly enabled Code Mode, local subagents and web search; the reviewed policy and transport adapter now support those capabilities.

`packages/shared/clean-models.ts` now uses the paginated native `model/list` catalog, excludes hidden/duplicate entries, and derives the default model and reasoning levels from that catalog. There is no fixed model-name allowlist. Missing models require an explicit replacement; history is preserved. A session without a recorded model requires a new session. The chosen model is persisted and checked on subsequent turns/resume. A catalog entry or a successful request-builder capture is not a claim of account entitlement.

The broker validates local `functions`, `clock` and `collaboration` namespaces and known historical tool items, then maps local collaboration tools to ordinary plaintext `workspace_agents` functions on the SIWC wire. It maps names back in streamed responses and preserves full inter-agent payloads as text with author/recipient. Native plaintext wrappers are unwrapped; genuinely opaque legacy `gAAAA…` encrypted messages fail with a new-session instruction. Actual local agents still execute in official Codex. Responses web search is added when Code Mode omits its declaration. Successful streaming Responses are parsed even when the upstream labels SSE as `application/json`.

The broker independently rejects automatic `<skills_instructions>` catalogs in privileged instructions; explicit user code mentioning that tag remains allowed. Apps/Plugins/MCP, personal memory and browser/computer tools remain outside the allowlist.

Current capability evidence: `tests/capabilities-live-evidence.json` and `tests/capabilities-gpt-6-luna-live-evidence.json` record real GPT-6.1 Sol/GPT-6 Luna code execution, isolated local subagent (`fork_turns="none"`) and web search. Child results were checked in the child's own saved transcript. `tests/browser-models-updates-evidence.json` records the dynamic model UI and timezone/update settings. Earlier captures in `tests/codex-model-compatibility-evidence.json`, `tests/privacy-evidence.json` and `tests/connected-privacy-evidence.json` remain historical evidence, not the current feature policy. Weekly version checks, candidate validation and rollback are documented in [OPERATIONS.md](../OPERATIONS.md).

## Conversation modes and runtime state (2026-10-08)

`packages/shared/workflow.ts` defines `discuss`, `plan`, `execute`. New sessions default to `discuss`; database migration `003_workflow.sql` defaults existing sessions to `execute` and adds message/review drafts. Every turn explicitly sets server-chosen approval, sandbox, collaboration mode, model/reasoning and developer instructions so an earlier mode does not leak into the next one. The browser cannot submit arbitrary runtime policy.

The native nested bubblewrap read-only sandbox could not create its namespace under the deployed Docker restrictions. The implementation keeps seccomp/AppArmor unchanged and uses `externalSandbox` with Docker bind mounts: `/workspace` and agent Git credential mounts are `ro` for discussion/planning and `rw` for execution. Before a turn, manager verifies `/workspace` access and fails closed if it cannot apply it. An access change recreates only the idle agent container; persisted project files, CODEX_HOME/history and Shell survive. Subagents and child processes inherit the same mount. The agent's HOME, CODEX_HOME and `/tmp` remain writable for runtime state; this is a project-write restriction, not a wholly immutable container or a network-write prohibition.

User editor/terminal actions still write via Shell. Agent preview cannot start under a read-only mount, and access changes terminate agent-side background processes; Shell is the default preview target. There is one primary active turn per workspace, with local subagents included in its busy state. Git mutations wait until the agent and other workflow operations finish.

Plans persist in manager `threadPlans`; message/review drafts and selected mode persist in PostgreSQL. Native `thread/read` is supplemented with saved plans, pending questions and active-turn snapshots. Its temporarily stale turn status is reconciled only with matching thread/turn start/completion events known to the live bridge. WebSocket reconnect uses sequence/epoch and does not start a second turn; API `requestId` makes message submission idempotent. Pending questions recover across browser reconnect, but are cleared if the Codex process itself restarts. A never-used native thread without a rollout can be recreated after a mode switch while retaining its public database ID; a session with real history is never silently replaced.

Recorded workflow validation: 21 backend/workflow tests, 6 chat-state tests, 3 runtime tests and one rollout test passed at release, alongside 42 existing unit/integration tests. Runtime validation covered read-only rejection from the agent and child process. `tests/workflow-ai-evidence.json` records real GPT-6 Luna discuss → plan → execute in one session, with reading/planning followed by intended project-file creation. `tests/workflow-live-evidence.json` covers Git, preview and reload. Push used a local bare remote; draft PR command/body handling used a GitHub CLI fixture, not a real owner-account PR. These are prior release results; this documentation update does not claim a fresh live run.
