// The official runtime catalog is the source of model IDs and capabilities.
export type CatalogModel = { id: string; model: string; isDefault?: boolean; hidden?: boolean; supportedReasoningEfforts?: {reasoningEffort:string;description?:string}[]; defaultReasoningEffort?:string; [key: string]: unknown };
function refused(message:string):never { throw Object.assign(new Error(message),{statusCode:409}); }
export function cleanModelCatalog(nativeModels:CatalogModel[]):CatalogModel[] {
  const seen=new Set<string>();
  return nativeModels.filter(m=>typeof m.id==='string'&&typeof m.model==='string'&&m.model.length>0&&!m.hidden&&!seen.has(m.model)&&(seen.add(m.model),true)).map(m=>({...m}));
}
export function requireVerifiedThreadModel(previous:unknown):string {
  if(typeof previous!=='string'||!previous) refused('This session has no saved model. Create a new session; existing history is preserved.');
  return previous;
}
export function selectCleanModel(catalog:CatalogModel[],requested?:unknown):string {
  if(!catalog.length)refused('No models are currently available. Check the ChatGPT connection.');
  if(requested===undefined)return (catalog.find(m=>m.isDefault)||catalog[0]).model;
  const selected=typeof requested==='string'?catalog.find(m=>m.model===requested||m.id===requested):undefined;
  if(!selected)refused('This model is no longer available. Select an available model before sending the next request; history is preserved.');
  return selected.model;
}
export function selectEffort(model:CatalogModel,requested:unknown):string|undefined {
  if(requested===undefined)return model.defaultReasoningEffort;
  if(typeof requested!=='string'||!model.supportedReasoningEfforts?.some(e=>e.reasoningEffort===requested))refused('Unsupported reasoning effort for the selected model.');
  return requested;
}
