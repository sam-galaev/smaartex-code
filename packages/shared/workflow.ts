/** Public conversation modes. The server, never the browser, chooses permissions. */
export type ConversationMode = 'discuss' | 'plan' | 'execute';
export type PlanStep = {step:string;status:'pending'|'inProgress'|'completed'};
export type SavedPlan = {last_plan:string|null;plan:PlanStep[];plan_explanation:string|null};
export type ReviewDraft = {id:string;path:string;side:'old'|'new';line:number;revision:string;text:string};

export function conversationMode(value:unknown, fallback:ConversationMode='execute'):ConversationMode {
  if(value===undefined)return fallback;
  if(value!=='discuss'&&value!=='plan'&&value!=='execute')throw Object.assign(new Error('Неизвестный режим беседы'),{statusCode:400});
  return value;
}

/** Explicitly overwrite sticky settings on every turn, including a return to execute. */
export function modeSettings(mode:ConversationMode,model:string,effort?:string) {
  return {
    approvalPolicy:'never',
    // The manager verifies the Docker mount before every turn. Its immutable
    // project bind is inherited by shell commands and all local subagents.
    sandboxPolicy:{type:'externalSandbox',networkAccess:'enabled'},
    collaborationMode:{mode:mode==='plan'?'plan':'default',settings:{model,reasoning_effort:effort??null,developer_instructions:mode==='discuss'
      ?'Discuss the project with the user. Read and inspect files when useful, answer questions, and clarify requirements. Do not implement changes, edit files, or run commands that write files. Even if asked to implement, explain that the user must switch to the Execute mode. Any subagent must obey the same read-only scope. Ask concise questions when needed.'
      :mode==='plan'?'Plan the requested work. Inspect and read the project as needed, clarify requirements, and present a decision-complete implementation plan inside <proposed_plan> tags. Do not implement changes or write project files. The project is mounted read-only; all subagents must follow the same scope. The user must switch to Execute to implement the plan.':null}},
  };
}
