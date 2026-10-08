import {promises as fs} from 'node:fs';
import path from 'node:path';
import {updateWindow,nextUpdateWindow,validTimezone} from '../../../packages/shared/update-window.ts';
export type Release={version:string;image:string;imageId:string;verifiedAt:string;models:{model:string;ok:boolean}[]};
export type UpdateState={state:string;checkedAt:string;reason?:string;version?:string;candidateImage?:string;previousImage?:string;snapshot?:string;wasRunning?:boolean};
export async function readReleases(root:string):Promise<{candidate?:Release;lastCheck?:string;error?:string}> {
  try{return JSON.parse(await fs.readFile(path.join(root,'manager/codex-releases.json'),'utf8'));}catch(e:any){if(e.code==='ENOENT')return {};throw e;}
}
export {updateWindow,nextUpdateWindow,validTimezone};
