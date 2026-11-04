const operationsAllowedBeforeProjectApproval = new Set([
  'thread/read',
  'turn/interrupt',
]);

/** Preserve session inspection and stop controls while project instructions are awaiting review. */
export function mayRunBeforeProjectApproval(method: string): boolean {
  return operationsAllowedBeforeProjectApproval.has(method);
}

/** A stop request may use an already-authorized runtime even if policy later changes. */
export function shouldInterruptUsingExistingBridge(method: string, bridgeReady: boolean): boolean {
  return method === 'turn/interrupt' && bridgeReady;
}

export async function bridgeForCodexOperation<T>(
  method: string,
  existingBridge: T | undefined,
  bridgeReady: boolean,
  ensureBridge: (allowUnapprovedRead: boolean) => Promise<T>,
): Promise<T> {
  if (existingBridge !== undefined && shouldInterruptUsingExistingBridge(method, bridgeReady)) return existingBridge;
  return ensureBridge(mayRunBeforeProjectApproval(method));
}
