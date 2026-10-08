// Verified against the unmodified Codex 0.161.0 request builder. A new model
// needs a captured tool/instruction audit before it can enter this list.
export const cleanModelPreference = ['gpt-5.5', 'gpt-5.4'] as const;

export type CatalogModel = { id: string; model: string; isDefault?: boolean; [key: string]: unknown };

function refused(message: string): never {
  throw Object.assign(new Error(message), { statusCode: 409 });
}

export function cleanModelCatalog(nativeModels: CatalogModel[]): CatalogModel[] {
  const available = cleanModelPreference.flatMap(model => {
    const native = nativeModels.find(entry => entry.model === model && typeof entry.id === 'string');
    return native ? [{ ...native }] : [];
  });
  return available.map((entry, index) => ({ ...entry, isDefault: index === 0 }));
}

export function requireVerifiedThreadModel(previous: unknown): string {
  if (typeof previous !== 'string' || !cleanModelPreference.some(model => model === previous)) {
    refused('This session has no verified clean-mode model. Create a new Codex session with GPT-5.5 or GPT-5.4; existing history is preserved.');
  }
  return previous as string;
}

export function selectCleanModel(catalog: CatalogModel[], requested?: unknown): string {
  if (!catalog.length) refused('No verified clean-mode model is available in the Codex catalog. GPT-5.5 or GPT-5.4 is required.');
  if (requested === undefined) return catalog[0].model;
  const selected = typeof requested === 'string'
    ? catalog.find(entry => entry.model === requested || entry.id === requested)
    : undefined;
  if (!selected || !cleanModelPreference.some(model => model === selected.model)) {
    refused('Requested model is unavailable or has not passed the clean-mode tool audit. Select GPT-5.5 or GPT-5.4 from the model list.');
  }
  return selected!.model;
}
