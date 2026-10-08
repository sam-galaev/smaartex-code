"""Container-side Git operations. Input/output are JSON; paths never enter a shell."""
import hashlib, json, os, pathlib, re, subprocess, sys
ROOT = pathlib.Path.cwd().resolve()
LIMIT = 1024 * 1024
class Refused(Exception):
    def __init__(self, message, code=400): self.message, self.code = message, code

def run(args, ok=(0,), timeout=25):
    p = subprocess.run(args, cwd=ROOT, capture_output=True, timeout=timeout)
    if p.returncode not in ok:
        message = p.stderr.decode('utf-8', 'replace').strip() or p.stdout.decode('utf-8', 'replace').strip()
        message = re.sub(r'https?://[^\s/@]+:[^\s/@]+@', 'https://', message)
        raise Refused(message[-2000:] or 'Операция Git не выполнена', 409)
    return p.stdout

def git(*args, **kw): return run(['git', '--literal-pathspecs', '-c', 'core.quotepath=false', *args], **kw)
def path(value):
    if not isinstance(value, str) or not value or '\0' in value or value.startswith('/') or any(p in ('.git', '..') for p in pathlib.PurePosixPath(value).parts):
        raise Refused('Недопустимый путь файла')
    try: (ROOT / value).resolve().relative_to(ROOT)
    except ValueError: raise Refused('Путь находится за пределами проекта')
    return value

def head(): return git('rev-parse', '--verify', 'HEAD', ok=(0,128)).decode().strip()
def repo(): return subprocess.run(['git','rev-parse','--is-inside-work-tree'],cwd=ROOT,capture_output=True).returncode == 0

def state():
    if not repo(): return {'isRepo':False,'branch':None,'head':None,'remote':None,'base':'main','files':[], 'revision':'no-repository'}
    raw = git('status','--porcelain=v1','-z','--untracked-files=all')
    tokens=raw.split(b'\0'); entries=[]; i=0; digest=hashlib.sha256(); digest.update(raw)
    h=head(); digest.update(h.encode()); digest.update(git('diff','--cached','--raw','--no-abbrev','--no-ext-diff','--no-textconv'))
    while i<len(tokens):
        entry=tokens[i]; i+=1
        if not entry: continue
        xy=entry[:2].decode(); name=entry[3:].decode('utf-8','replace'); old=None
        if 'R' in xy or 'C' in xy:
            old=tokens[i].decode('utf-8','replace'); i+=1
        f=ROOT/name; binary=False; large=False
        if f.is_file() and not f.is_symlink():
            large=f.stat().st_size>LIMIT
            with f.open('rb') as stream:
                first=True
                while True:
                    chunk=stream.read(65536)
                    if not chunk: break
                    if first: binary=b'\0' in chunk; first=False
                    digest.update(chunk)
        elif f.is_symlink(): digest.update(os.readlink(f).encode())
        digest.update(b'\0')
        entries.append({'path':name,'oldPath':old,'status':xy,'staged':xy[0] not in (' ','?'),'unstaged':xy[1] not in (' ','?'),'untracked':xy=='??','additions':None,'deletions':None,'binary':binary,'tooLarge':large})
    branch=git('branch','--show-current').decode().strip()
    remote=git('remote','get-url','origin',ok=(0,2,128)).decode().strip()
    remote=re.sub(r'(https?://)[^/@]+@',r'\1',remote)
    base=git('symbolic-ref','--short','refs/remotes/origin/HEAD',ok=(0,1,128)).decode().strip().removeprefix('origin/')
    if not base: base='main' if git('show-ref','--verify','refs/heads/main',ok=(0,1,128)) else 'master' if git('show-ref','--verify','refs/heads/master',ok=(0,1,128)) else 'main'
    # The user reviews the destination as well as files before commit/push.
    # A branch switch at the same commit must invalidate that review.
    digest.update(json.dumps([branch,remote,base],ensure_ascii=False).encode())
    return {'isRepo':True,'branch':branch,'head':h or None,'remote':remote or None,'base':base,'files':entries,'revision':digest.hexdigest()}

def difference(name, scope='all'):
    if scope not in ('all','staged','working'): raise Refused('Недопустимый вид сравнения')
    path(name); s=state(); f=next((f for f in s['files'] if f['path']==name),None)
    if not f: raise Refused('Изменение больше не существует; обновите список',409)
    result={'path':name,'scope':scope,'revision':s['revision'],'diff':'','binary':f['binary'],'tooLarge':f['tooLarge']}
    def checked():
        if state()['revision']!=s['revision']: raise Refused('Файлы изменились во время чтения diff. Обновите изменения.',409)
        return result
    if s['head']:
        original=f['oldPath'] or name
        size=git('cat-file','-s',s['head']+':'+original,ok=(0,128)).decode().strip()
        result['tooLarge'] = result['tooLarge'] or (size.isdigit() and int(size)>LIMIT)
    if result['binary'] or result['tooLarge']: return checked()
    if f['untracked'] and scope=='staged': return checked()
    if scope=='staged': raw=git('diff','--cached','--no-ext-diff','--no-textconv','--no-color','--',*([f['oldPath']] if f['oldPath'] else []),name)
    elif scope=='working' and not f['untracked']: raw=git('diff','--no-ext-diff','--no-textconv','--no-color','--',*([f['oldPath']] if f['oldPath'] else []),name)
    elif f['untracked']: raw=git('diff','--no-index','--no-ext-diff','--no-textconv','--','/dev/null',name,ok=(0,1))
    elif s['head']: raw=git('diff','--no-ext-diff','--no-textconv','--no-color','HEAD','--',*([f['oldPath']] if f['oldPath'] else []),name)
    else:
        # Empty tree is stable across SHA-1 repos; obtain it from the repository hash format.
        empty=run(['git','hash-object','-t','tree','--stdin']).decode().strip()
        raw=git('diff','--no-ext-diff','--no-textconv','--no-color',empty,'--',name)
    result['binary']=b'GIT binary patch' in raw or b'Binary files ' in raw
    result['tooLarge']=len(raw)>LIMIT
    if not result['binary'] and not result['tooLarge']: result['diff']=raw.decode('utf-8','replace')
    return checked()

def action(v):
    name=v.get('action'); before=state()
    if v.get('expectedRevision') and v['expectedRevision']!=before['revision']: raise Refused('Файлы изменились. Обновите изменения перед операцией.',409)
    if name=='init':
        if before['isRepo']: raise Refused('Git уже настроен',409)
        output=git('init','-b','main')
    else:
        if not before['isRepo']: raise Refused('Сначала создайте Git-репозиторий',409)
        if name in ('stage','unstage'):
            paths=v.get('paths');
            if not isinstance(paths,list) or not 1<=len(paths)<=500: raise Refused('Выберите файлы')
            for p in paths: path(p)
            # A rename is one UI row but includes two paths in Git's index.
            selected=set(paths)
            for entry in before['files']:
                if entry['path'] in selected and entry['oldPath']:
                    original=path(entry['oldPath'])
                    if original not in selected: paths.append(original);selected.add(original)
            # --literal-pathspecs disables special path expressions such as :(top).
            output=git('add','--',*paths) if name=='stage' else git('restore','--staged','--',*paths) if before['head'] else git('rm','--cached','--force','--ignore-unmatch','--',*paths)
        elif name=='branch':
            branch=v.get('name','')
            if not isinstance(branch,str) or not re.fullmatch(r'[A-Za-z0-9][A-Za-z0-9._/-]{0,150}',branch): raise Refused('Недопустимое имя ветки')
            git('check-ref-format','--branch',branch)
            output=git('switch','-c',branch)
        elif name=='commit':
            message=v.get('message','')
            if not isinstance(message,str) or not message.strip() or len(message)>10000 or '\0' in message: raise Refused('Введите сообщение коммита')
            if not any(f['staged'] for f in before['files']): raise Refused('Сначала выберите файлы через stage',409)
            output=git('commit','-m',message.strip(),timeout=60)
        elif name in ('push','pr'):
            if not before['remote'] or not before['branch']: raise Refused('Для отправки нужны origin и выбранная ветка',409)
            if name=='push': output=git('push','--set-upstream','origin',before['branch'],timeout=90)
            else:
                base=v.get('base') or before['base']; title=v.get('title',''); body=v.get('body','')
                if not isinstance(base,str) or base.startswith('-') or not re.fullmatch(r'[A-Za-z0-9][A-Za-z0-9._/-]{0,150}',base): raise Refused('Недопустимая базовая ветка')
                if base==before['branch']: raise Refused('Создайте отдельную ветку для pull request',409)
                if not isinstance(title,str) or not title.strip() or len(title)>250 or not isinstance(body,str) or len(body)>20000: raise Refused('Укажите заголовок pull request')
                output=run(['gh','pr','create','--draft','--base',base,'--head',before['branch'],'--title',title,'--body',body],timeout=90)
        else: raise Refused('Неизвестная операция Git')
    return {'ok':True,'output':output.decode('utf-8','replace')[-4000:],'changes':state()}

try:
    v=json.load(sys.stdin)
    result=state() if v.get('operation')=='changes' else difference(v.get('path'),v.get('scope','all')) if v.get('operation')=='diff' else action(v)
    print(json.dumps({'ok':True,'result':result}))
except Refused as e: print(json.dumps({'ok':False,'error':e.message,'status':e.code}))
except subprocess.TimeoutExpired: print(json.dumps({'ok':False,'error':'Операция не завершилась вовремя. Проверьте состояние перед повтором.','status':504}))
except Exception: print(json.dumps({'ok':False,'error':'Не удалось прочитать состояние Git','status':500}))
