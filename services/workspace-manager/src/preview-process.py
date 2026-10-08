"""Manage one explicitly started preview process per container, surviving manager reconnect."""
import json, os, pathlib, signal, socket, subprocess, sys, time, uuid
STATE=pathlib.Path.home()/'.local/state/smaartex-preview'
STATE.mkdir(parents=True,exist_ok=True,mode=0o700)
PID=STATE/'process.json'; LOG=STATE/'output.log'

def alive(info):
    try:
        command=pathlib.Path('/proc/%s/cmdline'%info['pid']).read_bytes()
        return info['token'].encode() in command and b'smaartex-preview-supervisor' in command
    except (OSError,KeyError): return False

def ready():
    try:
        with socket.create_connection(('127.0.0.1',3000),timeout=.3): return True
    except OSError: return False

def group_alive(group):
    # A supervisor may exit before a child that ignores SIGTERM. Do not mistake
    # its exit (or unreaped zombies) for termination of the entire process tree.
    for entry in pathlib.Path('/proc').iterdir():
        if not entry.name.isdigit(): continue
        try:
            fields=(entry/'stat').read_text().rsplit(')',1)[1].split()
            if fields[0]!='Z' and int(fields[2])==group: return True
        except (OSError,ValueError,IndexError): pass
    return False

def status():
    try: info=json.loads(PID.read_text())
    except (OSError,ValueError): info={}
    managed=alive(info); listening=ready()
    try: log=LOG.read_text(errors='replace')[-32000:]
    except OSError: log=''
    try: exit_code=json.loads((STATE/'exit.json').read_text()).get('code')
    except (OSError,ValueError): exit_code=None
    return {'status':'running' if listening else 'starting' if managed else 'failed' if info else 'stopped','managed':managed,'log':log,'exitCode':exit_code}

SUPERVISOR=r'''
import json, os, pathlib, signal, subprocess, sys, time
state=pathlib.Path(sys.argv[3]); token=sys.argv[2]; cmd=sys.argv[4]
proc=subprocess.Popen(['bash','-c',cmd],cwd='/workspace',env={**os.environ,'PORT':'3000','HOST':'0.0.0.0'},stdout=subprocess.PIPE,stderr=subprocess.STDOUT)
(state/'process.json').write_text(json.dumps({'pid':os.getpid(),'token':token,'child':proc.pid}))
def stop(sig,frame):
    try: proc.terminate()
    except ProcessLookupError: pass
    sys.exit(0)
signal.signal(signal.SIGTERM,stop)
log=b''
try:
    while True:
        chunk=os.read(proc.stdout.fileno(),4096)
        if not chunk: break
        log=(log+chunk)[-32000:]
        (state/'output.log').write_bytes(log)
    proc.wait()
finally:
    (state/'exit.json').write_text(json.dumps({'code':proc.poll()}))
    if proc.poll() is not None:
        (state/'output.log').write_bytes((log+('\nПроцесс завершён с кодом %s\n'%proc.returncode).encode())[-32000:])
'''
try:
    req=json.load(sys.stdin); op=req['operation']
    if op=='start':
        old=status()
        if old['managed'] or old['status']=='running': raise ValueError('Порт 3000 уже занят или превью запускается')
        command=req.get('command','')
        if not isinstance(command,str) or not command.strip() or len(command)>4000 or '\0' in command: raise ValueError('Укажите команду запуска')
        LOG.write_text(''); (STATE/'exit.json').unlink(missing_ok=True); token=uuid.uuid4().hex
        proc=subprocess.Popen(['python3','-c',SUPERVISOR,'smaartex-preview-supervisor',token,str(STATE),command],stdin=subprocess.DEVNULL,stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL,start_new_session=True)
        # Record ownership before returning; the detached supervisor updates child metadata.
        PID.write_text(json.dumps({'pid':proc.pid,'token':token}))
        time.sleep(.15)
    elif op=='stop':
        try: info=json.loads(PID.read_text())
        except (OSError,ValueError): info={}
        if alive(info):
            os.killpg(info['pid'],signal.SIGTERM)
            for _ in range(20):
                if not group_alive(info['pid']): break
                time.sleep(.05)
            if group_alive(info['pid']):
                try: os.killpg(info['pid'],signal.SIGKILL)
                except ProcessLookupError: pass
                for _ in range(20):
                    if not group_alive(info['pid']): break
                    time.sleep(.05)
        elif ready(): raise ValueError('Этот сервер запущен агентом или терминалом. Остановите его там.')
        PID.unlink(missing_ok=True)
    elif op!='status': raise ValueError('Неизвестная операция')
    print(json.dumps({'ok':True,'result':status()}))
except ValueError as e: print(json.dumps({'ok':False,'error':str(e),'status':409}))
except Exception: print(json.dumps({'ok':False,'error':'Не удалось управлять процессом превью','status':500}))
