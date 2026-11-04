export async function withWorkspaceReady<T>(
  alreadyReady: boolean,
  ensureRunning: () => Promise<unknown>,
  operation: () => Promise<T>,
): Promise<T> {
  if (!alreadyReady) await ensureRunning();
  return operation();
}
