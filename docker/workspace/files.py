#!/usr/bin/env python3
"""Narrow project filesystem RPC. Every lookup uses directory FDs and NOFOLLOW.

The caller cannot supply a root directory. No file is opened via realpath/check/use.
"""
import errno, hashlib, json, os, stat, sys, secrets

ROOT = '/workspace'
MAX_SIZE = 2 * 1024 * 1024
FLAGS = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC

def parts(path, allow_empty=False):
    if not isinstance(path, str) or '\x00' in path or '\\' in path or path.startswith('/'):
        raise ValueError('Invalid relative project path')
    if path == '' and allow_empty:
        return []
    pieces = path.split('/')
    if not pieces or any(p in ('', '.', '..') or len(p.encode()) > 255 for p in pieces):
        raise ValueError('Invalid relative project path')
    return pieces

def walk(root, pieces):
    fd = os.dup(root)
    try:
        for name in pieces:
            nxt = os.open(name, FLAGS, dir_fd=fd)
            os.close(fd)
            fd = nxt
        return fd
    except BaseException:
        os.close(fd)
        raise

def parent(root, path):
    p = parts(path)
    return walk(root, p[:-1]), p[-1]

def regular(fd):
    s = os.fstat(fd)
    if not stat.S_ISREG(s.st_mode) or s.st_size > MAX_SIZE:
        raise ValueError('Only text files up to 2 MiB are supported')
    return s

def read_file(root, path):
    d, name = parent(root, path)
    try:
        fd = os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=d)
        try:
            regular(fd)
            data = os.read(fd, MAX_SIZE + 1)
            if len(data) > MAX_SIZE or b'\x00' in data:
                raise ValueError('Binary or oversized file')
            return data.decode('utf-8')
        finally:
            os.close(fd)
    finally:
        os.close(d)

def write_file(root, path, content, exclusive=False):
    if not isinstance(content, str) or len(content.encode()) > MAX_SIZE or '\x00' in content:
        raise ValueError('Only UTF-8 text up to 2 MiB is supported')
    d, name = parent(root, path)
    temp = '.smaartex-save-' + secrets.token_hex(16)
    try:
        try:
            old = os.stat(name, dir_fd=d, follow_symlinks=False)
            if exclusive:
                raise FileExistsError('File already exists')
            if not stat.S_ISREG(old.st_mode):
                raise ValueError('Cannot replace a symlink or non-regular file')
        except FileNotFoundError:
            old = None
        fd = os.open(temp, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW,
                     (stat.S_IMODE(old.st_mode) & 0o777) if old else 0o644, dir_fd=d)
        try:
            data = content.encode()
            view = memoryview(data)
            while view:
                view = view[os.write(fd, view):]
            os.fsync(fd)
        finally:
            os.close(fd)
        if exclusive:
            os.link(temp, name, src_dir_fd=d, dst_dir_fd=d, follow_symlinks=False)
            os.unlink(temp, dir_fd=d)
        else:
            os.replace(temp, name, src_dir_fd=d, dst_dir_fd=d)
        os.fsync(d)
    finally:
        try:
            os.unlink(temp, dir_fd=d)
        except FileNotFoundError:
            pass
        os.close(d)
    return {'saved': True}

def scan_policy(root):
    found, count = [], [0]
    instruction_names = {'AGENTS.md', 'AGENTS.override.md', 'SPEC.md', 'roadmap.md'}
    def recurse(fd, prefix, depth):
        if depth > 30:
            raise ValueError('Project nesting limit exceeded')
        for entry in os.scandir(fd):
            count[0] += 1
            if count[0] > 30000:
                raise ValueError('Project policy inspection limit exceeded')
            name = entry.name
            path = prefix + name
            if entry.is_symlink():
                if name in instruction_names or name in {'.codex', '.agents', 'hooks.json', '.mcp.json'}:
                    found.append({'path':path,'kind':'forbidden','sha256':'symlink'})
                continue
            if entry.is_dir(follow_symlinks=False):
                if name in {'.git', 'node_modules', '.next', '.venv', 'venv', 'dist', 'build'}:
                    continue
                if name in {'.codex', '.agents', '.claude'}:
                    found.append({'path':path,'kind':'forbidden','sha256':'directory'})
                    continue
                child = os.open(name, FLAGS, dir_fd=fd)
                try:
                    recurse(child, path+'/', depth+1)
                finally:
                    os.close(child)
            elif name in instruction_names or name in {'hooks.json', '.mcp.json', 'mcp.json'}:
                content = read_file(root, path)
                found.append({'path':path, 'kind':'instructions' if name in instruction_names else 'forbidden',
                              'sha256':hashlib.sha256(content.encode()).hexdigest()})
    recurse(root, '', 0)
    found.sort(key=lambda x: x['path'])
    digest = hashlib.sha256(json.dumps(found, sort_keys=True).encode()).hexdigest()
    return {'files':found, 'digest':digest, 'forbidden':any(x['kind']=='forbidden' for x in found)}

def handle(req):
    root = os.open(ROOT, FLAGS)
    try:
        action, path = req['action'], req.get('path', '')
        if action == 'list':
            fd = walk(root, parts(path, True))
            try:
                items = []
                for entry in os.scandir(fd):
                    s = entry.stat(follow_symlinks=False)
                    items.append({'name':entry.name, 'type':'symlink' if stat.S_ISLNK(s.st_mode) else 'directory' if stat.S_ISDIR(s.st_mode) else 'file', 'size':s.st_size})
                return {'path':path, 'entries':sorted(items, key=lambda x:(x['type']!='directory',x['name']))}
            finally:
                os.close(fd)
        if action == 'read':
            return {'path':path,'content':read_file(root,path)}
        if action in ('write','create'):
            if req.get('type') == 'directory':
                d,name = parent(root,path)
                try:
                    os.mkdir(name,0o755,dir_fd=d)
                finally:
                    os.close(d)
                return {'created':True}
            return write_file(root,path,req.get('content',''),action=='create')
        if action == 'rename':
            src,name = parent(root,path)
            dst,new = parent(root,req['newPath'])
            try:
                if stat.S_ISLNK(os.stat(name,dir_fd=src,follow_symlinks=False).st_mode):
                    raise ValueError('Symlinks cannot be renamed through the editor')
                try:
                    os.stat(new,dir_fd=dst,follow_symlinks=False)
                    raise FileExistsError('Destination already exists')
                except FileNotFoundError:
                    pass
                # Linux renameat2 RENAME_NOREPLACE closes the check/rename race.
                import ctypes
                libc = ctypes.CDLL(None,use_errno=True)
                if libc.renameat2(src,name.encode(),dst,new.encode(),1) != 0:
                    e=ctypes.get_errno(); raise OSError(e,os.strerror(e))
                return {'renamed':True}
            finally:
                os.close(src); os.close(dst)
        if action == 'delete':
            d,name = parent(root,path)
            try:
                s=os.stat(name,dir_fd=d,follow_symlinks=False)
                if stat.S_ISDIR(s.st_mode):
                    os.rmdir(name,dir_fd=d) # Deliberately only empty directories.
                else:
                    os.unlink(name,dir_fd=d)
                return {'deleted':True}
            finally:
                os.close(d)
        if action == 'policy':
            return scan_policy(root)
        raise ValueError('Unknown operation')
    finally:
        os.close(root)

if __name__ == '__main__':
    try:
        req = json.loads(sys.stdin.buffer.read(MAX_SIZE*2+4096))
        print(json.dumps({'ok':True,'result':handle(req)}))
    except (OSError, ValueError, KeyError, UnicodeError) as exc:
        # Never echo host paths or file content into error responses.
        print(json.dumps({'ok':False,'error':str(exc)[:200] if isinstance(exc,ValueError) else 'Project operation refused', 'code':getattr(exc,'errno',None)}))
        sys.exit(1)
