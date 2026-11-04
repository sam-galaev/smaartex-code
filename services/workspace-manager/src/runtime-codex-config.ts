/** Add only the fixed workspace proxy variables to an image's existing Codex allowlist. */
export function withManagedShellEnvironmentPolicy(config:string):string{
  const managedShellVariables=['HTTP_PROXY','HTTPS_PROXY','http_proxy','https_proxy','NO_PROXY','no_proxy','NODE_USE_ENV_PROXY','WORKSPACE_PACKAGES_TOKEN','WORKSPACE_PACKAGES_SOCKET'];
  const lines=config.split(/\r?\n/);
  let section=-1,end=lines.length;
  for(let i=0;i<lines.length;i++){
    if(/^\s*\[shell_environment_policy\]\s*(?:#.*)?$/.test(lines[i])){section=i;continue;}
    if(section>=0&&/^\s*\[[^\]]+\]\s*(?:#.*)?$/.test(lines[i])){end=i;break;}
  }
  if(section<0){
    const separator=config.length===0||config.endsWith('\n')?'':'\n';
    return `${config}${separator}\n[shell_environment_policy]\ninclude_only = ${JSON.stringify(managedShellVariables)}\n`;
  }

  let startLine=-1,start=-1;
  for(let i=section+1;i<end;i++){
    const match=/^\s*include_only\s*=/.exec(lines[i]);
    if(match){startLine=i;start=lines[i].indexOf('=')+1;break;}
  }
  if(startLine<0){
    lines.splice(end,0,`include_only = ${JSON.stringify(managedShellVariables)}`);
    return lines.join('\n');
  }

  const source=lines.slice(startLine,end).join('\n');
  let cursor=start,open=-1,quoted=false,escaped=false,comment=false;
  for(;cursor<source.length;cursor++){
    const ch=source[cursor];
    if(comment){if(ch==='\n')comment=false;continue;}
    if(quoted){if(escaped)escaped=false;else if(ch==='\\')escaped=true;else if(ch==='"')quoted=false;continue;}
    if(ch==='#'){comment=true;continue;}
    if(ch==='"'){quoted=true;continue;}
    if(ch==='['){open=cursor;break;}
    if(!/\s/.test(ch))throw new Error('Managed Codex shell environment include_only is not a TOML string array');
  }
  if(open<0)throw new Error('Managed Codex shell environment include_only is missing its array');

  const values:string[]=[];let close=-1;quoted=false;escaped=false;comment=false;
  for(cursor=open+1;cursor<source.length;cursor++){
    const ch=source[cursor];
    if(comment){if(ch==='\n')comment=false;continue;}
    if(quoted){if(escaped)escaped=false;else if(ch==='\\')escaped=true;else if(ch==='"')quoted=false;continue;}
    if(ch==='#'){comment=true;continue;}
    if(ch==='"'){
      const begin=cursor;cursor++;let stringEscaped=false;
      for(;cursor<source.length;cursor++){
        if(stringEscaped){stringEscaped=false;continue;}
        if(source[cursor]==='\\'){stringEscaped=true;continue;}
        if(source[cursor]==='"')break;
      }
      if(cursor>=source.length)throw new Error('Managed Codex shell environment include_only has an unterminated string');
      let value:string;try{value=JSON.parse(source.slice(begin,cursor+1));}catch{throw new Error('Managed Codex shell environment include_only contains an unsupported string');}
      values.push(value);quoted=false;continue;
    }
    if(ch===']'){close=cursor;break;}
    if(ch===','||/\s/.test(ch))continue;
    throw new Error('Managed Codex shell environment include_only is not a TOML string array');
  }
  if(close<0)throw new Error('Managed Codex shell environment include_only is missing its closing bracket');
  const merged=[...values];for(const name of managedShellVariables)if(!merged.includes(name))merged.push(name);
  const updated=source.slice(0,open)+JSON.stringify(merged)+source.slice(close+1);
  const before=lines.slice(0,startLine),after=lines.slice(end);
  const replacementLines=updated.split('\n');
  // The array may span lines; preserve text after its closing bracket and the rest of the file.
  return [...before,...replacementLines,...after].join('\n');
}

/** Script evaluated inside any pinned workspace image before starting Codex. */
export function managedCodexConfigBootstrap(sourcePath='/etc/codex/config.toml',targetPath='/home/dev/.codex/config.toml',homePath='/home/dev'):string{
  return `const fs=require('node:fs');const path=require('node:path');const update=${withManagedShellEnvironmentPolicy.toString()};const source=${JSON.stringify(sourcePath)};const target=${JSON.stringify(targetPath)};const home=${JSON.stringify(homePath)};const dir=path.dirname(target);const realHome=fs.realpathSync(home);const homeStat=fs.lstatSync(home);if(homeStat.isSymbolicLink()||!homeStat.isDirectory()||path.resolve(dir)!==path.join(path.resolve(home),'.codex'))throw new Error('Managed Codex home must not be a symlink');try{const dirStat=fs.lstatSync(dir);if(dirStat.isSymbolicLink()||!dirStat.isDirectory())throw new Error('Managed Codex home must not be a symlink')}catch(error){if(error.code!=='ENOENT')throw error;fs.mkdirSync(dir)}if(fs.realpathSync(dir)!==path.join(realHome,'.codex'))throw new Error('Managed Codex home must not be a symlink');const next=update(fs.readFileSync(source,'utf8'));const tempDir=fs.mkdtempSync(path.join(dir,'.runtime-policy-'));try{const temp=path.join(tempDir,'config.toml');fs.writeFileSync(temp,next,{mode:0o600,flag:'wx'});fs.renameSync(temp,target)}finally{fs.rmSync(tempDir,{recursive:true,force:true})}`;
}
