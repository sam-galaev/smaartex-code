# Pinned official Codex protocol

`generated/` contains unmodified TypeScript types emitted by the deployed official `codex 0.161.0 app-server generate-ts`. The bridge consumes the initialization and token-usage types and validates the actual per-container CODEX_HOME and Linux platform before accepting RPC calls.

The remaining workspace RPC operations are a narrow server-selected allowlist verified against the same generated protocol and exercised by `tests/codex-runtime.test.mjs`, `tests/manager-thread-live.mjs`, and the real binary privacy tests. They are never a generic browser-facing RPC tunnel.

## Workflow adapter

Conversation modes are application types in `packages/shared/workflow.ts`, not modifications to the generated native protocol. The public API accepts `discuss`, `plan` or `execute`; the manager translates each turn into explicit `approvalPolicy`, `sandboxPolicy`, `collaborationMode`, model/reasoning and developer instructions. Only `plan` uses native collaboration mode `plan`; discussion and execution use `default` with different server-owned instructions and Docker permissions.

All modes use `externalSandbox`. Discussion/planning enforce read-only project and Git credential mounts by recreating the idle Agent container, retaining CODEX_HOME and the independent Shell container. Execution restores writable mounts. The manager verifies the project mount before the turn and refuses to start if permissions cannot be applied. This is not the native nested `readOnly` sandbox, which failed under the deployed Docker restrictions. See [compatibility findings](../../docs/CODEX_COMPATIBILITY.md#conversation-modes-and-runtime-state-2026-10-08).

The bridge maps `item/tool/requestUserInput` into a session-scoped `runtime/requestUserInput`; replies use the authenticated HTTP API. It persists `turn/plan/updated`, completed native plan items and `<proposed_plan>` text through the manager's plan callback. Browser reconnect receives `runtime/connected` with epoch, busy state and per-thread snapshots, then sequenced events. Matching live start/completion events reconcile temporarily stale native `thread/read` turn statuses. Pending questions and status overlays are in-memory; saved plans and native history survive runtime replacement.

`tests/workflow-modes.test.mjs`, `tests/workflow-routes.test.mjs`, `tests/chat-state.test.mjs` and `tests/workflow-runtime.test.mjs` cover the workflow contract, permissions and recovery. Existing generated files remain unchanged. The SIWC `workspace_agents`/web-search wire adaptation belongs to auth-broker, not this protocol package.

## Context usage

The bridge normalizes `thread/tokenUsage/updated` into `runtime/contextUsageUpdated`, using `last.totalTokens` and the event's `modelContextWindow`. The last measurement and a per-thread revision are saved in manager metadata and included in `thread/read` and `runtime/connected` snapshots, even after replay-buffer eviction or runtime replacement. Children keep their own native thread IDs; their usage never replaces their parent's measurement. The UI shows only the selected session, excludes unsent drafts, and displays an unknown state until the first measurement. An unknown/nonpositive window omits the percentage. Compaction may decrease usage; accumulated `total` is not a context measurement.

`tests/context-usage.test.mjs` covers calculation, validation, isolation, persistence, replay, archival and native ID replacement. `apps/web/tests/context-usage.mjs` exercises live UI updates, HTTP/WebSocket races, reconnect, reload, keyboard access and narrow layouts with fixtures.

## Regeneration

Regeneration for a reviewed pinned version:

```sh
CODEX_HOME=/path/to/empty/protected/home vendor/codex app-server generate-ts --out /tmp/codex-generated
```

Copy the initialization types and `ThreadTokenUsageUpdatedNotification`, `ThreadTokenUsage`, `TokenUsageBreakdown` unchanged, review protocol changes and rerun the privacy, first-thread, context-usage, workflow-mode and reconnect compatibility tests before deploying an upgrade. Version selection and idle-workspace rollout are managed by the update workflow described in [OPERATIONS.md](../../OPERATIONS.md).
