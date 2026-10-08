export type ChatMode = "discuss" | "plan" | "execute";
export type PlanStep = { step: string; status: "pending" | "inProgress" | "completed" };
export type ChatMessage = {
  id: string;
  role: "user" | "assistant" | "tool";
  text: string;
  status?: string;
  kind?: string;
  detail?: any;
  optimistic?: boolean;
};

export function itemText(item: any): string {
  if (typeof item.text === "string") return item.text;
  if (Array.isArray(item.content)) return item.content.map((c: any) => c.text || "").join("\n");
  if (item.type === "commandExecution") return [item.command, item.aggregatedOutput].filter(Boolean).join("\n");
  if (item.type === "fileChange") return (item.changes || []).map((c: any) => `${c.kind?.type || "Изменён"} ${c.path}`).join("\n");
  if (item.type === "reasoning") return (item.summary || []).map((s: any) => typeof s === "string" ? s : s.text || "").join("\n");
  if (item.type === "webSearch") return `Веб-поиск: ${item.query || item.action?.query || item.status || "поиск"}`;
  if (item.type === "subAgentActivity") return `Субагент ${item.agentPath || item.agentThreadId || ""}: ${({ started: "запущен", interacted: "сообщение", interrupted: "остановлен", completed: "завершён" } as Record<string, string>)[item.kind] || item.kind}`;
  if (item.type?.startsWith("collabAgent")) return `Субагент · ${item.status || item.type.replace("collabAgent", "")}`;
  if (item.type === "codeMode") return item.code || item.output || "Выполнение инструментов";
  if (item.type === "plan") return item.plan || "";
  return "";
}

export function messageFromItem(item: any, status?: string): ChatMessage {
  return { id: item.id, role: item.type === "userMessage" ? "user" : item.type === "agentMessage" ? "assistant" : "tool", text: itemText(item), kind: item.type, detail: item, status: item.status || status };
}

export function upsertMessage(messages: ChatMessage[], incoming: ChatMessage): ChatMessage[] {
  const existing = messages.findIndex((m) => m.id === incoming.id || (m.optimistic && incoming.role === "user" && m.text === incoming.text));
  if (existing < 0) return [...messages, incoming];
  return messages.map((m, i) => i === existing ? incoming : m);
}

export function threadHistory(thread: any): ChatMessage[] {
  return (thread?.turns || []).flatMap((turn: any) => (turn.items || []).map((item: any) => messageFromItem(item, turn.status))).filter((m: ChatMessage) => m.text);
}

// Preserve deltas received after a history request began, while restoring earlier items.
export function mergeHistory(history: ChatMessage[], live: ChatMessage[]): ChatMessage[] {
  return live.reduce((result, item) => {
    if (item.optimistic && result.some((m) => m.role === "user" && m.text === item.text)) return result;
    return upsertMessage(result, item);
  }, history);
}

export function eventBelongsToThread(params: any, thread: { id: string; codex_thread_id?: string } | null): boolean {
  if (!thread) return false;
  const id = params.rootThreadId || params.threadId || params.thread?.id;
  return !!id && (id === thread.id || id === thread.codex_thread_id);
}

export function proposedPlan(text: string): string | null {
  const match = text.match(/<proposed_plan>\s*([\s\S]*?)\s*<\/proposed_plan>/);
  return match?.[1]?.trim() || null;
}

export function mentionAt(text: string, cursor: number): { start: number; query: string } | null {
  const match = text.slice(0, cursor).match(/(?:^|\s)@([^\s@]*)$/);
  return match ? { start: cursor - match[1].length - 1, query: match[1] } : null;
}
