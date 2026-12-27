"""Finite model-free OS admission/resource probes; not blanket model load proof."""
import contextlib
import errno
import json
import os
from pathlib import Path
import select
import signal
import subprocess
import sys
import tempfile
import time
import unittest
from unittest.mock import Mock, patch
from app.infra import inference_admission as admission
from app.infra import embedding_runtime as runtime

REPO = str(Path(__file__).resolve().parent.parent)


def child_stopped(status):
    """Observe proc once: disappearance during open/read is expected after kill."""
    try:
        text = status.read_text()
    except (FileNotFoundError, ProcessLookupError) as error:
        matching_code = ((isinstance(error, FileNotFoundError) and error.errno == errno.ENOENT)
                         or (isinstance(error, ProcessLookupError) and error.errno == errno.ESRCH))
        if matching_code and isinstance(error.filename, str):
            expected = os.fspath(status)
            parts = Path(expected).parts
            proc_target = (len(parts) == 4 and parts[:2] == ('/', 'proc') and parts[3] == 'stat'
                           and parts[2].isascii() and parts[2].isdigit()
                           and int(parts[2]) > 0 and str(int(parts[2])) == parts[2])
            # Exact lexical filename only: no resolve/alias/PID inference, and
            # an absent filename (including read-time ESRCH) fails closed.
            if proc_target and error.filename == expected:
                return True
        raise
    # comm is parenthesized and may contain spaces/parentheses. Its contents
    # must not be mistaken for the kernel state field following the final ')'.
    _, separator, tail = text.rpartition(')')
    fields = tail.split()
    if not separator or not fields or len(fields[0]) != 1:
        raise ValueError('Malformed proc stat observation')
    return fields[0] == 'Z'


class ProcessObservation(unittest.TestCase):
    def test_disappearance_during_read_accepts_only_missing_or_no_process(self):
        status = Path('/proc/123/stat')
        for error in (FileNotFoundError(errno.ENOENT, 'gone', str(status)), ProcessLookupError(errno.ESRCH, 'gone', str(status))):
            with self.subTest(error=type(error).__name__):
                with patch.object(Path, 'read_text', side_effect=error) as read, \
                        patch.object(Path, 'exists', side_effect=AssertionError('check/read race restored')):
                    self.assertTrue(child_stopped(status))
                    read.assert_called_once_with()

    def test_missing_or_mismatched_exception_filename_propagates(self):
        status = Path('/proc/123/stat')
        for cls,code in ((FileNotFoundError,errno.ENOENT),(ProcessLookupError,errno.ESRCH)):
            for filename in (None,'/unrelated/path','/proc/999999/stat','/proc/123/status',
                             '/proc/123/../123/stat',b'/proc/123/stat'):
                with self.subTest(error=cls.__name__,filename=filename):
                    error=cls(code,'gone',filename)
                    with patch.object(Path,'read_text',side_effect=error):
                        with self.assertRaises(cls) as failure:child_stopped(status)
                    self.assertIs(failure.exception,error)

    def test_noncanonical_proc_target_is_not_evidence_of_child_exit(self):
        for name in ('/unrelated/path','/proc/0/stat','/proc/00123/stat','/proc/not-a-pid/stat','/proc/123/status'):
            with self.subTest(target=name):
                status=Path(name);error=FileNotFoundError(errno.ENOENT,'gone',str(status))
                with patch.object(Path,'read_text',side_effect=error):
                    with self.assertRaises(FileNotFoundError) as failure:child_stopped(status)
                self.assertIs(failure.exception,error)

    def test_permission_and_other_io_failures_are_not_termination(self):
        status=Path('/proc/123/stat');name=str(status)
        for error in (PermissionError(errno.EACCES, 'denied',name),PermissionError(errno.EPERM,'denied',name),
                      OSError(errno.EIO, 'I/O failure',name),OSError(errno.EINVAL,'invalid operation',name),
                      OSError(errno.ESTALE, 'stale handle',name),FileNotFoundError(errno.EIO, 'unexpected code',name),
                      ProcessLookupError(errno.EACCES, 'unexpected code',name)):
            with self.subTest(error=type(error).__name__):
                with patch.object(Path,'read_text',side_effect=error):
                    with self.assertRaises(type(error)) as failure:child_stopped(status)
                self.assertIs(failure.exception, error)

    def test_live_states_do_not_pass_and_zombie_state_does(self):
        for state in ('R', 'S', 'D', 'T', 't', 'I', 'Z'):
            with self.subTest(state=state):
                status = Mock(spec=Path)
                status.read_text.return_value = '123 (worker Z with ) parentheses) '+state+' 1 2 3'
                self.assertEqual(child_stopped(status), state == 'Z')

    def test_malformed_observations_fail_instead_of_passing(self):
        for text in ('', '123 without delimiter', '123 (worker)', '123 (worker) ZZ 1'):
            with self.subTest(text=text):
                status = Mock(spec=Path);status.read_text.return_value = text
                with self.assertRaises(ValueError):child_stopped(status)


class Admission(unittest.TestCase):
    def setUp(self):
        self.temp=tempfile.TemporaryDirectory(prefix='graphstead-admission-')
        self.root=Path(self.temp.name)/'slots'
        self.patcher=patch.object(admission,'SLOT_ROOT',self.root);self.patcher.start()

    def tearDown(self):self.patcher.stop();self.temp.cleanup()

    def test_two_slots_immediate_backpressure_and_release(self):
        with admission.admit(),admission.admit():
            before=time.monotonic()
            with self.assertRaisesRegex(RuntimeError,'capacity reached'): 
                with admission.admit():self.fail('third native admission')
            self.assertLess(time.monotonic()-before,1)
        with admission.admit() as descriptor:self.assertEqual(os.fstat(descriptor).st_size,0)

    def test_cross_process_budget_and_crash_release(self):
        code='import sys,time;from pathlib import Path;sys.path.insert(0,'+repr(REPO)+');from app.infra import inference_admission as a;a.SLOT_ROOT=Path(sys.argv[1]);\nwith a.admit():\n print("admitted",flush=True)\n time.sleep(60)\n'
        processes=[]
        try:
            for _ in range(admission.MAX_PROCESSES):
                child=subprocess.Popen([sys.executable,'-I','-c',code,str(self.root)],stdout=subprocess.PIPE,stderr=subprocess.DEVNULL,text=True,env={'PATH':os.defpath})
                processes.append(child)
                self.assertTrue(select.select([child.stdout],[],[],5)[0]);self.assertEqual(child.stdout.readline().strip(),'admitted')
            with self.assertRaisesRegex(RuntimeError,'capacity reached'):
                with admission.admit():self.fail('cross-process quota bypass')
            processes[0].kill();processes[0].wait(timeout=5)
            with admission.admit():pass
        finally:
            for child in processes:
                if child.poll() is None:child.kill()
                child.wait(timeout=5)
                if child.stdout:child.stdout.close()

    def test_unsafe_admission_inode_fails_closed(self):
        self.root.mkdir(mode=0o700)
        target=Path(self.temp.name)/'other';target.write_text('synthetic')
        (self.root/'0').symlink_to(target)
        with self.assertRaises(RuntimeError):
            with admission.admit():self.fail('symlink accepted')
        (self.root/'0').unlink();(self.root/'0').write_text('not-empty')
        (self.root/'0').chmod(0o600)
        with self.assertRaises(RuntimeError):
            with admission.admit():self.fail('nonempty descriptor inherited')

    def test_bounded_profiles_change_fingerprint_without_new_model(self):
        cache=Path(self.temp.name)/'cache';cache.mkdir()
        for name in ('model.onnx','config.json','tokenizer.json'):(cache/name).write_text('{}')
        with patch.dict(os.environ,{'EMBEDDING_BATCH_SIZE':'32'}):old=runtime.fingerprint(cache)
        with patch.dict(os.environ,{'EMBEDDING_BATCH_SIZE':'16'}):self.assertNotEqual(runtime.fingerprint(cache),old)
        with patch.dict(os.environ,{'EMBEDDING_BATCH_SIZE':'1024'}):
            with self.assertRaises(RuntimeError):runtime.fingerprint(cache)


@unittest.skipUnless(sys.platform=='linux','Linux kernel resource enforcement probe')
class LinuxResourceFaults(unittest.TestCase):
    def program(self,body):
        return 'import os,sys;sys.path.insert(0,'+repr(REPO)+');from app.infra.inference_admission import child_limits;'+body

    def test_actual_address_space_denies_native_allocation_and_default_limits(self):
        code=self.program('child_limits(os.getppid());import ctypes,resource,json;libc=ctypes.CDLL(None);libc.malloc.restype=ctypes.c_void_p;p=libc.malloc(ctypes.c_size_t(3*1024**3));assert not p;print(json.dumps({"cpu":resource.getrlimit(resource.RLIMIT_CPU),"as":resource.getrlimit(resource.RLIMIT_AS),"core":resource.getrlimit(resource.RLIMIT_CORE)}))')
        result=subprocess.run([sys.executable,'-I','-c',code],capture_output=True,text=True,timeout=5,env={'PATH':os.defpath})
        self.assertEqual(result.returncode,0)
        value=json.loads(result.stdout);self.assertEqual(value,{'cpu':[20,20],'as':[2*1024**3]*2,'core':[0,0]})

    def test_actual_cpu_limit_terminates_finite_test_process(self):
        # Tighter one-second test quota exercises the same kernel setter; this
        # does not label a small model call as 20-second sustained-load proof.
        code=self.program('child_limits(os.getppid(),cpu_seconds=1);\nwhile True: pass\n')
        result=subprocess.run([sys.executable,'-I','-c',code],stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL,timeout=5,env={'PATH':os.defpath})
        self.assertEqual(result.returncode,-signal.SIGKILL)

    def test_actual_output_file_limit(self):
        code=self.program('child_limits(os.getppid(),output_bytes=8192);\nwhile True: os.write(1,b"x"*16384)\n')
        with tempfile.TemporaryFile() as output:
            result=subprocess.run([sys.executable,'-I','-c',code],stdout=output,stderr=subprocess.DEVNULL,timeout=5,env={'PATH':os.defpath})
            self.assertNotEqual(result.returncode,0);self.assertLessEqual(os.fstat(output.fileno()).st_size,8192)

    def test_parent_crash_kills_native_child_and_keeps_slot_until_exit(self):
        with tempfile.TemporaryDirectory(prefix='graphstead-parent-death-') as folder:
            root=Path(folder)/'slots';pidfile=Path(folder)/'native-pid'
            native='import os,sys,time;from pathlib import Path;sys.path.insert(0,'+repr(REPO)+');from app.infra.inference_admission import child_limits;child_limits(int(sys.argv[1]));Path(sys.argv[2]).write_text(str(os.getpid()));time.sleep(60)'
            parent='import os,sys,time,subprocess;from pathlib import Path;sys.path.insert(0,'+repr(REPO)+');from app.infra import inference_admission as a;a.SLOT_ROOT=Path(sys.argv[1]);\nwith a.admit() as fd:\n p=subprocess.Popen([sys.executable,"-I","-c",'+repr(native)+',str(os.getpid()),sys.argv[2]],pass_fds=(fd,),stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL)\n print(p.pid,flush=True)\n time.sleep(60)\n'
            child=subprocess.Popen([sys.executable,'-I','-c',parent,str(root),str(pidfile)],stdout=subprocess.PIPE,stderr=subprocess.DEVNULL,text=True,env={'PATH':os.defpath})
            grandchild=None
            try:
                self.assertTrue(select.select([child.stdout],[],[],5)[0]);grandchild=int(child.stdout.readline())
                end=time.monotonic()+5
                while not pidfile.exists() and time.monotonic()<end:time.sleep(.01)
                self.assertTrue(pidfile.exists());child.kill();child.wait(timeout=5)
                end=time.monotonic()+3
                while time.monotonic()<end:
                    status=Path('/proc/'+str(grandchild)+'/stat')
                    if child_stopped(status):break
                    time.sleep(.01)
                else:self.fail('native work survived parent death')
                with patch.object(admission,'SLOT_ROOT',root),admission.admit(),admission.admit():pass
            finally:
                if child.poll() is None:child.kill()
                child.wait(timeout=5)
                if child.stdout:child.stdout.close()
                if grandchild:
                    with contextlib.suppress(ProcessLookupError):os.kill(grandchild,signal.SIGKILL)
