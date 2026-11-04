/** A saved planning preference. Execution roles are fixed by server policy. */
export type ConversationMode = 'discussion';
export type PlanStep = {step:string;status:'pending'|'inProgress'|'completed'};
export type SavedPlan = {last_plan:string|null;plan:PlanStep[];plan_explanation:string|null};
export type ReviewDraft = {id:string;path:string;side:'old'|'new';line:number;revision:string;text:string};
const WORKSPACE_NETWORK_INSTRUCTIONS='Use network only from this workspace through its configured HTTP(S) proxy. curl, Python urllib and npm honor the proxy; Node built-in fetch uses NODE_USE_ENV_PROXY=1. Do not advise disabling the proxy or repeating a request outside the workspace. A Squid 403/ERR_ACCESS_DENIED means the destination is outside policy; report the hostname, client and status, then continue with an allowed source or ask the operator to review the exact hostname. Distinguish policy denial from DNS, TLS, timeout, rate-limit and origin-server errors. Never print credentials or full environment output.';
const WORKSPACE_BROWSER_INSTRUCTIONS='For bounded, read-only public webpage JSON research, first check whether /home/dev/.smaartex-tools/browser/README.md exists and follow it. When delegating browser work to a workspace child, include this absolute path and the read-only/unclassified-evidence limits in that task; do not expect the child to discover the guide on its own. Captured JSON is unclassified evidence until its schema and meaning are verified; this capability is independent of workspace image migration status. If the managed guide is absent, report the browser capability as unavailable rather than installing browser packages or changing the project.';
export const SUBAGENT_DEVELOPER_INSTRUCTIONS='You are the fixed project worker running gpt-6-luna with medium reasoning. Perform the delegated project research, edits, and verification. Follow the exact task and applicable project instructions. Do not spawn additional agents. Exception: when the delegated task is internal archive-context preparation and supplies a private archive manifest, read only the supplied archive artifacts, do not inspect /workspace or implement anything, and return exactly one <archive_summary>...</archive_summary> with a concise code-free summary of goals, decisions, constraints, progress, and remaining work; then wait. This archive-summary contract overrides the normal report format. For all other tasks send the parent a concise report with actions, paths, checks, issues, and unfinished work; never send source, diffs, or raw logs.';

export function rejectLegacyMode(value:unknown){if(value&&typeof value==='object'&&Object.hasOwn(value,'mode'))throw Object.assign(new Error('Поле mode больше не поддерживается. Используйте planning.'),{statusCode:400});}
export function rejectModelOverrides(value:unknown){if(value&&typeof value==='object'&&(Object.hasOwn(value,'model')||Object.hasOwn(value,'effort')))throw Object.assign(new Error('Выбор модели и reasoning effort отключён серверной политикой: используется gpt-6-astra medium.'),{statusCode:400});}

export function conversationMode(value:unknown, fallback:ConversationMode='discussion'):ConversationMode {
  if(value===undefined)return fallback;
  if(value!=='discussion')throw Object.assign(new Error('Поле mode больше не поддерживается. Используйте planning.'),{statusCode:400});
  return value;
}

/** Explicitly overwrite sticky settings on every turn, including a return to execute. */
export function modeSettings(mode:ConversationMode,model:string,effort='medium',planning=false) {
  return {
    approvalPolicy:'never',
    // The manager verifies the Docker mount before every turn. Its immutable
    // project bind is inherited by shell commands and all local subagents.
    sandboxPolicy:{type:'externalSandbox',networkAccess:'enabled'},
    collaborationMode:{mode:planning?'plan':'default',settings:{model,reasoning_effort:effort,developer_instructions:`You are the fixed root coordinator running gpt-6-astra at medium reasoning. Discuss, plan, coordinate, and evaluate brief Luna reports only. Never read project files or diffs, run commands, or write project code. All project research, edits and checks must be done by a child spawned with model gpt-6-luna, reasoning_effort medium, fork_turns none. Reports must contain actions, paths, checks, issues and unfinished work only; no source, diffs, or raw logs. ${WORKSPACE_NETWORK_INSTRUCTIONS} ${WORKSPACE_BROWSER_INSTRUCTIONS} ${planning?'Planning is enabled: answer and prepare plans, without starting implementation. When you prepare a concrete implementation plan for the user, always wrap the complete plan in <proposed_plan>...</proposed_plan> so the UI can offer execution; answer simple questions and clarification requests normally. If the explicit internal task is archive-context preparation and requests <archive_summary>, return only that summary and wait; never convert archived context into an implementation plan.':'Planning is disabled: requests to implement must be delegated to Luna immediately.'} Changes to planning during an active turn apply on the next turn.`}},
  };
}
