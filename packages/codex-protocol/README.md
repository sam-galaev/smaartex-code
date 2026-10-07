# Pinned official Codex protocol

`generated/` contains unmodified TypeScript types emitted by the deployed official `codex 0.161.0 app-server generate-ts`. The bridge consumes the initialization types and validates the actual per-container CODEX_HOME and Linux platform before accepting RPC calls.

The remaining workspace RPC operations are a narrow server-selected allowlist verified against the same generated protocol and exercised by `tests/codex-runtime.test.mjs`, `tests/manager-thread-live.mjs`, and the real binary privacy tests. They are never a generic browser-facing RPC tunnel.

Regeneration for a reviewed pinned version:

```sh
CODEX_HOME=/path/to/empty/protected/home vendor/codex app-server generate-ts --out /tmp/codex-generated
```

Copy these three files unchanged, review protocol changes and rerun the privacy/first-thread compatibility tests before deploying an upgrade.
