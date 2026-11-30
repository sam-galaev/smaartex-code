// Platform credentials never belong to the workspace application.
function platformCookie(name:string){
  return name==='__Host-smaartex'||name==='smaartex_session'||name.startsWith('smaartex_');
}

export function projectRequestCookies(header:string|undefined):string|undefined{
  const cookies=(header||'').split(';').map(value=>value.trim()).filter(value=>{
    const equals=value.indexOf('=');
    return equals>0&&!platformCookie(value.slice(0,equals).trim());
  });
  return cookies.length?cookies.join('; '):undefined;
}

export function projectResponseCookies(headers:string[]|undefined,secure:boolean):string[]|undefined{
  const cookies=(headers||[]).flatMap(header=>{
    const [pair,...attributes]=header.split(';');
    const equals=pair.indexOf('=');
    if(equals<=0||platformCookie(pair.slice(0,equals).trim()))return [];
    // A project may set cookies only on its own preview host, never siblings
    // or the parent platform domain. Preserve expiry/deletion and app flags.
    const scoped=attributes.map(value=>value.trim()).filter(value=>value&&value.split('=',1)[0].trim().toLowerCase()!=='domain');
    if(secure&&!scoped.some(value=>value.toLowerCase()==='secure'))scoped.push('Secure');
    return [[pair.trim(),...scoped].join('; ')];
  });
  return cookies.length?cookies:undefined;
}
