# Codex / ChatGPT-plan compatibility research

Date: 2026-10-07 UTC. SPEC.md read in full. No personal /root/.codex credential or configuration files were read, copied, or changed.

## Pinned official implementation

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

Broker admin8082 uses service bearer. Inference8083 exposes exactly `GET /v1/models` and `POST /v1/responses`, rejects redirects, ignores inbound Authorization and injects centrally owned access token. It streams SSE and cancels upstream when client disconnects. Responses enforce `store:false`, `stream:true`, array input; only a narrow audited set of local tools is admitted. No native `chatgpt.com/backend-api` route.

This proxy is an additional engineering layer. Real inference through it now passed in two separate app-servers; `tests/chatgpt-live-evidence.json` records the actual results. Refresh has a separate provider timing prerequisite and live evidence. Synthetic OAuth fixtures remain labeled and do not substitute for either result.

## Verified clean policy

Files: `/opt/smaartex-code/docker/workspace/policy/{requirements.toml,config.toml}`.

Important source evidence:

- `config/src/config_requirements.rs` supports exact managed `model_provider`, complete managed `model_providers`, feature requirements, allow_browser_and_computer_use, allow_appshots, allow_remote_control, allow_managed_hooks_only, and mcp_servers.
- `core/src/config/managed_features.rs` pins managed feature values over configured/runtime values. Unknown feature requirements only produce warnings, so arbitrary keys must not be treated as effective.
- `core/src/config/config_tests.rs:filter_mcp_servers_by_allowlist_blocks_all_when_empty` proves `mcp_servers = {}` blocks all ordinary MCP entries.
- `skip_host_skill_discovery=true` is insufficient by itself: the official app-server extension installs a HostSkillProvider that can require host skill discovery. The verified controls are `[skills] include_instructions=false` and `[skills.bundled] enabled=false`, plus an empty effective `skills/list` result before every thread/turn. `[agents] enabled=false` independently disables model-selected multi-agent behavior.
- `features list` on pinned binary verified every used feature name. Apps/plugins/browser/computer/multi-agent/goals/hooks are otherwise enabled by default in this release; an empty home by itself is insufficient.
- `features.personality` is removed/ignored; configuration `personality="none"` remains accepted. Do not claim personality feature pin is a security control.
- Verified RPCs: `config/read`, `configRequirements/read`, `experimentalFeature/list`, `mcpServerStatus/list`, `skills/list`. These are preferable to inventing `doctor` endpoints.
- No custom executor is required by this architecture: native official Codex executes local tools inside the dedicated non-root agent container. Use the restricted backend stdio bridge; never accept arbitrary browser RPC overrides.

Root-owned, read-only requirements force the exact custom broker provider, no web search/browser/computer/appshots/remote-control, empty MCP allowlist, disabled plugins/apps/hooks/memory/goals/multi-agent/image generation/discovery, and the host-skill discovery flag. The workspace config additionally disables agents, skill instruction injection and bundled skills, sets both memory use/generation false, and supplies an empty developer instruction. `project_doc_max_bytes=0` disables implicit project AGENTS until explicit review; approved local instructions may be enabled by a server-controlled override. Project configuration/skill/hook files need scan/review before turn start, and override RPC fields must never be user supplied.

Each workspace uses independent HOME/CODEX_HOME, no auth.json, no host mounts, root-owned policy. The broker wire allowlist is a second fail-closed tool boundary. This does not mathematically prove all future server context behavior; official SIWC scope is the supported route that does not grant conversations/account context. Personal ChatGPT settings are never changed.

## Tests run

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

`tests/privacy-codex.test.mjs` runs two real pinned app-server processes as UID1000 in an isolated filesystem root, with root-owned managed requirements. It supplies hostile project settings and conflicting CLI overrides. The test passed: managed feature settings remain enforced; MCP registrations are empty; the actual outgoing tool definitions are only `exec_command`, `request_user_input`, `view_image`, and `write_stdin`; unapproved AGENTS instructions are absent. Separate CODEX_HOME values prevent cross-thread listing/resume. After restarting process A, its persisted test thread resumes and excludes B's user message. The local capture server **deliberately rejects inference**, so this validates integration and context boundaries without claiming a model turn succeeded. Safe evidence is recorded in `tests/privacy-evidence.json`.

A diagnostic distinction was verified experimentally: `config/read` returns merged requested configuration and can still display a project-requested `web_search="live"` or `features.apps=true`. It is not by itself evidence that those capabilities are effective. Managed constraints appear in `configRequirements/read` under camelCase keys such as `featureRequirements` and `allowedWebSearchModes`. Actual feature booleans are returned by `experimentalFeature/list` under `data[].enabled`; actual MCP registrations come from `mcpServerStatus/list`. The negative test confirms the managed constraints win even when `config/read` exposes the conflicting request. Runtime validation may reject any such request outright as an additional fail-closed rule.

The pinned binary can leave its own `.system` skill files in persistent homes. The original skip-host-discovery flag did not prevent their automatic instruction injection. The explicit skills switches above fix that behavior. Tests now seed a preexisting `.system` skill and verify empty active skill registration and no skill catalog in the real outgoing payload; old files alone do not mean they are loaded. No personal skills or credentials are imported.

The shell environment policy uses `inherit="all"` followed by a strict `include_only` allowlist and Codex's default secret exclusions. Source inspection showed `inherit="none"` followed by `include_only` yields an empty environment, which would break HOME/Git configuration and the permitted egress proxy. The actual OAuth credential remains absent from the entire agent container.

`tests/broker-oauth-fixture.test.mjs` is explicitly a **simulated OAuth transport test** with temporary RSA keys. It passed JWT/scope validation, eight concurrent inference-proxy requests sharing one refresh rotation, SSE byte/request-ID preservation, upstream body cancellation when a client disconnects, denial of remote tools, disconnect during in-flight refresh, retention of issued client registration, and cancellation of an in-flight OAuth callback. A generation guard prevents a canceled callback from reactivating credentials. This test provides no real OpenAI authentication, inference, or quota evidence.

The broker accepts only known local Responses input item types; unknown future/hosted context types fail closed. All logs remain safe metadata only. OAuth refresh may reuse the already validated stored identity if the provider omits a new ID token; an expired old ID token is not incorrectly revalidated as a fresh grant.

An additional fail-closed payload guard rejects recognizable GitHub token prefixes with token-shaped contents and private-key headers, including function tool outputs. A meaningful unit test covers all supported GitHub prefixes and PEM/OpenSSH forms without exposing any match in error messages. This is a narrow extra safeguard: arbitrary/encoded/user-pasted secrets cannot be reliably inferred. Agent access to its own Git credentials remains intentionally allowed by SPEC §9.2; other owners' credentials and actual ChatGPT credentials remain outside its mounts.

## Model-specific tool modes

A real GPT-6.1-Sol request was refused by the broker before upstream inference. In official Codex 0.161.0, model metadata can force `tool_mode=code_mode_only` and multi-agent v2 independently of feature flags. Even after explicitly disabling agents, that profile advertises code orchestration and clock tools beyond this platform's audited local allowlist. The allowlist was not broadened.

`packages/shared/clean-models.ts` therefore permits only native catalog entries for GPT-5.5 and GPT-5.4 whose real pinned request builders have passed the clean-context capture. GPT-5.5 is the default and has completed real SIWC turns. GPT-5.4 capture compatibility is not an entitlement claim. Unsupported or old unverified sessions require a new session; their history remains readable and archivable. The chosen model is persisted and checked on subsequent turns/resume.

Evidence: `tests/codex-model-compatibility-evidence.json`, `tests/privacy-evidence.json`, `tests/connected-privacy-evidence.json`, `tests/chatgpt-live-evidence.json`, `tests/browser-codex-live-evidence.json`. The broker also independently rejects automatic `<skills_instructions>` catalogs in privileged instructions; explicit user code mentioning that tag remains allowed.
