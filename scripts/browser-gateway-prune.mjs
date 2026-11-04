import path from 'node:path';
import {createBrowserArtifactStore,createBrowserJobStateStore} from '../services/browser-gateway/storage.mjs';

const root=process.env.DATA_ROOT||'/srv/smaartex-code';
const artifacts=await createBrowserArtifactStore(path.join(root,'manager','browser-artifacts'));
const jobs=await createBrowserJobStateStore(path.join(root,'manager','browser-job-state'));
try{
  const artifactsRemoved=await artifacts.pruneExpired();
  const jobsRemoved=await jobs.pruneExpired();
  process.stdout.write(JSON.stringify({artifacts_removed:artifactsRemoved,jobs_removed:jobsRemoved})+'\n');
}finally{await artifacts.close();await jobs.close();}
