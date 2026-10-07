import importlib.util, os, tempfile, unittest, pathlib, threading

spec=importlib.util.spec_from_file_location('files',str(pathlib.Path(__file__).parents[1]/'files.py'))
files=importlib.util.module_from_spec(spec);spec.loader.exec_module(files)

class ProjectFiles(unittest.TestCase):
    def setUp(self):
        self.root=tempfile.TemporaryDirectory();self.outside=tempfile.TemporaryDirectory();files.ROOT=self.root.name
        self.secret=pathlib.Path(self.outside.name)/'secret';self.secret.write_text('PRIVATE')
    def tearDown(self):
        self.root.cleanup();self.outside.cleanup()
    def runop(self,action,path='',**extra):
        return files.handle({'action':action,'path':path,**extra})
    def test_text_lifecycle_and_atomic_replacement(self):
        self.runop('create','src',type='directory');self.runop('create','src/привет.ts',content='const x=1;')
        self.runop('write','src/привет.ts',content='const x=2;');self.assertEqual(self.runop('read','src/привет.ts')['content'],'const x=2;')
        self.runop('rename','src/привет.ts',newPath='src/a.ts');self.assertEqual(self.runop('list','src')['entries'][0]['name'],'a.ts')
        with self.assertRaises(FileExistsError):self.runop('create','src/a.ts',content='replace')
        self.runop('delete','src/a.ts');self.runop('delete','src')
    def test_traversal_absolute_and_null_rejected(self):
        for name in ['../secret','/etc/passwd','a/../../secret','a//b','a\\b','a\0b','./a']:
            with self.assertRaises((ValueError,OSError)):self.runop('read',name)
    def test_symlink_final_and_parent_cannot_escape(self):
        os.symlink(self.secret,pathlib.Path(self.root.name)/'secret-link');os.symlink(self.outside.name,pathlib.Path(self.root.name)/'dir-link')
        for name in ['secret-link','dir-link/secret']:
            for action in ['read','write']:
                with self.assertRaises((ValueError,OSError)):self.runop(action,name,content='EXPOSED')
        self.assertEqual(self.secret.read_text(),'PRIVATE')
    def test_symlink_race_does_not_touch_other_mount(self):
        directory=pathlib.Path(self.root.name)/'race';directory.mkdir();(directory/'secret').write_text('local')
        stop=threading.Event()
        def swap():
            parked=directory.with_name('parked')
            while not stop.is_set():
                try:os.rename(directory,parked);os.symlink(self.outside.name,directory);os.unlink(directory);os.rename(parked,directory)
                except OSError:pass
        thread=threading.Thread(target=swap);thread.start()
        try:
            for _ in range(400):
                try:self.runop('write','race/secret',content='updated')
                except (OSError,ValueError):pass
        finally:stop.set();thread.join()
        self.assertEqual(self.secret.read_text(),'PRIVATE')
    def test_fifo_and_binary_rejected_without_blocking(self):
        os.mkfifo(pathlib.Path(self.root.name)/'fifo');(pathlib.Path(self.root.name)/'binary').write_bytes(b'a\x00b')
        for name in ['fifo','binary']:
            with self.assertRaises(ValueError):self.runop('read',name)
    def test_policy_digests_changes_and_forbidden_configs(self):
        self.runop('create','AGENTS.md',content='Use Python');p1=self.runop('policy');self.assertFalse(p1['forbidden']);self.assertEqual(p1['files'][0]['kind'],'instructions')
        self.runop('write','AGENTS.md',content='Use Node');self.assertNotEqual(self.runop('policy')['digest'],p1['digest'])
        self.runop('create','.codex',type='directory');self.assertTrue(self.runop('policy')['forbidden'])

if __name__=='__main__':unittest.main()
