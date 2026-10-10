import fs from 'node:fs';

let input='';for await(const chunk of process.stdin){input+=chunk;if(input.length>4096)throw new Error('Operator request is too large');}
const ids=JSON.parse(input);
const uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
if(!ids||Object.keys(ids).sort().join(',')!=='requestId,sourceThreadId,workspaceId'||!['requestId','sourceThreadId','workspaceId'].every(k=>uuid.test(ids[k])))throw new Error('Expected exact workspaceId, sourceThreadId, and requestId UUIDs');
const key=fs.readFileSync('/run/secrets/manager_key','utf8').trim();
const response=await fetch('http://127.0.0.1:3001/internal/operator/archive-transfer/retry',{method:'POST',headers:{authorization:`Bearer ${key}`,'content-type':'application/json'},body:JSON.stringify(ids),signal:AbortSignal.timeout(10000)});
const result=await response.json().catch(()=>({}));
if(!response.ok)throw new Error(`Operator retry rejected (${response.status})`);
console.log(JSON.stringify({accepted:true,status:result.status,sameDestination:result.sameDestination===true}));
