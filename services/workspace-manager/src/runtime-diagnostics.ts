type DiagnosticFields = Record<string, string | number | boolean | undefined>;

const safeErrorCategory = (error: unknown): string => {
  if (!error || typeof error !== 'object') return 'Error';
  const value = error as { code?: unknown; statusCode?: unknown; name?: unknown };
  if (typeof value.statusCode === 'number') return `http_${value.statusCode}`;
  if (typeof value.code === 'string' && /^[A-Z0-9_]{1,48}$/.test(value.code)) return value.code;
  if (typeof value.name === 'string' && /^[A-Za-z][A-Za-z0-9]{0,47}$/.test(value.name)) return value.name;
  return 'Error';
};

export function createRuntimeDiagnostics(
  targetWorkspaceId = process.env.RUNTIME_DIAGNOSTICS_WORKSPACE || '',
  write: (line: string) => void = line => process.stderr.write(`${line}\n`),
) {
  function emit(workspaceId: string, method: string, phase: string, event: string, fields: DiagnosticFields = {}) {
    if (!targetWorkspaceId || workspaceId !== targetWorkspaceId) return;
    write(JSON.stringify({
      service: 'workspace-manager',
      event: `runtime.diagnostic.${event}`,
      workspaceId,
      method,
      phase,
      ...fields,
    }));
  }

  async function measure<T>(workspaceId: string, method: string, phase: string, operation: () => Promise<T>): Promise<T> {
    const startedAt = Date.now();
    emit(workspaceId, method, phase, 'phase_started');
    try {
      const result = await operation();
      emit(workspaceId, method, phase, 'phase_finished', { durationMs: Date.now() - startedAt });
      return result;
    } catch (error) {
      emit(workspaceId, method, phase, 'phase_failed', { durationMs: Date.now() - startedAt, errorCategory: safeErrorCategory(error) });
      throw error;
    }
  }

  return { emit, measure };
}
