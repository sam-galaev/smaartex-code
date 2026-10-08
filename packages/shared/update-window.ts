// IANA zones are persisted, never a fixed UTC offset (DST is applied by Intl).
export function validTimezone(zone:unknown):zone is string {
  if(typeof zone!=='string'||zone.length>100)return false;
  try {new Intl.DateTimeFormat('en-US',{timeZone:zone});return true;}catch{return false;}
}
export function updateWindow(zone:string|null|undefined,now=new Date()) {
  if(!validTimezone(zone))return {open:false,key:null};
  const p=Object.fromEntries(new Intl.DateTimeFormat('en-CA',{timeZone:zone,weekday:'short',year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',hourCycle:'h23'}).formatToParts(now).map(x=>[x.type,x.value]));
  return {open:p.weekday==='Mon'&&Number(p.hour)>=3&&Number(p.hour)<5,key:`${p.year}-${p.month}-${p.day}`};
}
export function nextUpdateWindow(zone:string|null|undefined,now=new Date()):string|null {
  if(!validTimezone(zone))return null;
  if(updateWindow(zone,now).open)return now.toISOString();
  // Walk UTC instants, so non-existent/repeated local times do not cause double runs.
  for(let t=Math.ceil(now.getTime()/900000)*900000;t<now.getTime()+8*86400000;t+=900000){if(updateWindow(zone,new Date(t)).open)return new Date(t).toISOString();}
  return null;
}
