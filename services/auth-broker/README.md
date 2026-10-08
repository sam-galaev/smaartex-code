# Central ChatGPT authorization broker

This service uses **ChatGPT-plan SIWC OAuth**, not an OpenAI API key. Production inference is restricted to `https://api.openai.com/v1/models` and `/v1/responses`. It never uses the native ChatGPT backend route.

The official Codex 0.161.0 device login is retained as a compatibility experiment. Its fixed Codex client does not request the public SIWC direct-inference scope. A successful device login is therefore **not** treated as a connected production account. The service reports the incompatibility and offers the documented SIWC public-client PKCE registration. Internal-only `chatgptAuthTokens` RPC is deliberately unused.

The registered client ID, validated identity and rotating token pair live in an AES-256-GCM encrypted, atomically replaced record. Only the broker receives the vault key. Refresh operations are serialized in-process and through a filesystem lock; both token values are replaced together. Invalid grants require reconnection. Disconnect attempts official revocation before clearing local credentials and reports when remote revocation was not confirmed.

Admin listener `8082` requires a separate bearer service key. Agent listener `8083` exposes only inference. Callback listener `1455` must be published on **host loopback only**. No credential is returned by status, health or admin APIs; browser responses contain only the short-lived device code or PKCE authorization URL.

For browser authorization, keep this additional SSH forward active:

```sh
ssh -N -L 8080:127.0.0.1:8080 -L 1455:127.0.0.1:1455 USER@VPS
```

In administration choose **Continue with ChatGPT**, authorize the app, and let the local browser redirect to `http://127.0.0.1:1455/auth/callback`. The redirect reaches the broker through SSH. The exact loopback URI is used in both authorization and token exchange.

Protected credential import is supported through an owner-only regular `/data/import.json` file followed by authenticated `POST /import`. It must contain this VPS's `ext_agent_host_id`; JWT issuer, signatures, audience, issued client ID, identity and direct-plan scopes are validated before encryption. Import JSON is removed after successful import. Tokens must never be sent through browser APIs or CLI arguments.

Configuration:

- `SECRET_DIR=/data`
- `BROKER_KEY_FILE=/run/secrets/broker_key`
- `VAULT_KEY_FILE=/run/secrets/vault_key` (at least 32 random bytes)
- `CODEX_BINARY=/app/vendor/codex`
- `BROKER_ADMIN_PORT=8082`, `BROKER_INFERENCE_PORT=8083`, `BROKER_CALLBACK_PORT=1455`

All HTTP redirects from OpenAI endpoints are rejected. Prompts and OAuth responses are never logged. The proxy validates every outgoing request, rejects unapproved hosted/remote/unknown tools including historical tool calls (documented web search is permitted), and reports only tool names plus pass/fail metadata. It requires `store:false`, `stream:true`, and the documented array input format.

Validation: `node --test tests/broker.test.mjs`. These tests verify wire restrictions, encrypted storage, atomic pair rotation, lock exclusion and tamper rejection. They do **not** substitute for owner-approved OAuth, two real inference turns, or real token refresh.

Official references: [registration](https://developers.openai.com/siwc/token-sharing-open-source/sign-in), [sessions and refresh](https://developers.openai.com/siwc/token-sharing-open-source/profiles-and-sessions), [app-server provider](https://developers.openai.com/siwc/token-sharing-open-source/codex-app-server), [protocol restrictions](https://developers.openai.com/siwc/token-sharing-open-source/preview-limitations), [pinned source](https://github.com/openai/codex/tree/rust-v0.161.0).

Recognizable GitHub credentials and PEM/OpenSSH private-key headers are rejected anywhere in the outgoing request, including tool output/history. Matches are never logged and the payload is not silently modified. This narrow check cannot identify arbitrary or encoded secrets consciously supplied by the owner. Agent Git credentials remain owner-scoped under SPEC §9.2; other identities and central ChatGPT credentials are outside its mounts.

## Code Mode and local subagents

The wire policy accepts explicit `functions`, `clock`, and `collaboration` namespaces and checks historical calls, including the separate `namespace` field. Unknown connector/tool namespaces remain rejected. Native web search is allowed on the documented Responses route; when Code Mode metadata omits it, the broker supplies `web_search`. Account/model restrictions are returned without switching authentication.

Codex V2 persists `agent_message` items that SIWC currently rejects. The broker converts these to plain user-role text messages labelled with the local author and recipient, preserves plaintext message payloads, and drops internal passthrough metadata. Opaque legacy encrypted payloads fail explicitly; they are never silently discarded. OAuth credentials, private keys, and personal integrations are not introduced into agent containers. Regression tests cover these transformations and rejection of hosted connectors.

Поддержка SIWC-субагентов использует обычные текстовые параметры `message`: broker удаляет аннотацию `encrypted:true` из схем collaboration tools. Это не меняет HTTPS/OAuth. Внутренние `agent_message` переводятся в текст без потери payload; старые сообщения с `encrypted_content` отклоняются с предложением новой сессии, а не превращаются в пустые задачи.

The reserved `collaboration.*` model schemas cannot be modified in place. The SIWC adapter exposes plaintext developer functions under `workspace_agents`, translates historical calls on outbound requests, and maps SSE function-call namespaces back to `collaboration` for the official app-server. It handles split UTF-8, CRLF framing, multiline data and final response objects. User text and argument strings are not rewritten. No replacement agent loop is introduced.

Нативный runtime сохраняет plaintext-параметры адаптированных tools внутри оболочки `encrypted_content`; адаптер извлекает такой текст целиком. Настоящие старые opaque-значения с префиксом `gAAAA` не расшифровываются и отклоняются явно. Live-проверка проверяет именно собственный ответ дочернего агента, а не пересказ/вычисление родителя.
