/** Last measured context, scoped to one native Codex thread. */
export type ContextUsage = {
  usedTokens: number;
  contextWindow: number | null;
  turnId: string;
  updatedAt: string;
  revision: number;
};

const tokens = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0;

export function isContextUsage(value: unknown): value is ContextUsage {
  if (!value || typeof value !== 'object') return false;
  const usage = value as ContextUsage;
  return tokens(usage.usedTokens) && (usage.contextWindow === null || tokens(usage.contextWindow) && usage.contextWindow > 0)
    && typeof usage.turnId === 'string' && usage.turnId.length > 0
    && typeof usage.updatedAt === 'string' && Number.isFinite(Date.parse(usage.updatedAt))
    && tokens(usage.revision) && usage.revision > 0;
}

export function measureContextUsage(tokenUsage: unknown, turnId: unknown, previous?: ContextUsage): ContextUsage | null {
  if (!tokenUsage || typeof tokenUsage !== 'object' || typeof turnId !== 'string' || !turnId) return null;
  const usage = tokenUsage as { last?: { totalTokens?: unknown }; modelContextWindow?: unknown };
  if (!tokens(usage.last?.totalTokens)) return null;
  const limit = usage.modelContextWindow;
  if (limit !== undefined && limit !== null && (!Number.isSafeInteger(limit))) return null;
  return {
    usedTokens: usage.last.totalTokens,
    contextWindow: typeof limit === 'number' && limit > 0 ? limit : null,
    turnId,
    updatedAt: new Date().toISOString(),
    revision: (previous?.revision || 0) + 1,
  };
}

/** HTTP reads and WebSocket replay may arrive after newer live measurements. */
export function latestContextUsage(current: ContextUsage | null | undefined, incoming: unknown): ContextUsage | null {
  if (!isContextUsage(incoming)) return current || null;
  return !current || incoming.revision > current.revision ? incoming : current;
}

export function contextUsageDisplay(usage: ContextUsage | null | undefined) {
  const percent = usage?.contextWindow ? usage.usedTokens / usage.contextWindow * 100 : null;
  return {
    percent: percent === null ? null : Math.round(percent),
    width: percent === null ? 0 : Math.min(100, Math.max(0, percent)),
    level: percent !== null && percent >= 95 ? 'critical' : percent !== null && percent >= 80 ? 'warning' : 'normal',
  };
}
