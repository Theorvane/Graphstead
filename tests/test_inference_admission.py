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
from unittest.mock import patch
from app.infra import inference_admission as admission
from app.infra import embedding_runtime as runtime

REPO = str(Path(__file__).resolve().parent.parent)


def child_stopped(status):
    """Open a canonical target, then attribute one read to that owned fd."""
    expected = os.fspath(status)
    parts = Path(expected).parts
    if not (len(parts) == 4 and parts[:2] == ('/', 'proc') and parts[3] == 'stat'
            and parts[2].isascii() and parts[2].isdigit()
            and int(parts[2]) > 0 and str(int(parts[2])) == parts[2]):
        raise ValueError('Noncanonical proc target')
    try:
        descriptor = os.open(expected, os.O_RDONLY | os.O_CLOEXEC | os.O_NOFOLLOW)
    except (FileNotFoundError, ProcessLookupError) as error:
        matching_code = ((isinstance(error, FileNotFoundError) and error.errno == errno.ENOENT)
                         or (isinstance(error, ProcessLookupError) and error.errno == errno.ESRCH))
        if matching_code and isinstance(error.filename, str) and error.filename == expected:
            return True
        raise
    try:
        try:
            raw = os.read(descriptor, 65536)
        except ProcessLookupError as error:
            # CPython read() ESRCH has no filename. This particular read is
            # attributable because this fd was just opened on the exact target.
            if error.errno == errno.ESRCH and (error.filename is None
                    or (isinstance(error.filename, str) and error.filename == expected)):
                return True
            raise
    finally:
        os.close(descriptor)  # Also close on disappearance, permission/I/O failure.
    if len(raw) == 65536:
        raise ValueError('Proc stat exceeds observation bound')
    text = raw.decode('utf-8')
    # comm can contain spaces/parentheses; the state follows its final ')'.
    _, separator, tail = text.rpartition(')')
    fields = tail.split()
    if not separator or not fields or len(fields[0]) != 1:
        raise ValueError('Malformed proc stat observation')
    return fields[0] == 'Z'


class ProcessObservation(unittest.TestCase):
    status = Path('/proc/123/stat')

    def observe_read(self, value=None, error=None):
        with patch.object(os,'open',return_value=97) as opened, \
                patch.object(os,'read',return_value=value,side_effect=error) as read, \
                patch.object(os,'close') as closed, \
                patch.object(Path,'exists',side_effect=AssertionError('check/read race restored')), \
                patch.object(Path,'read_text',side_effect=AssertionError('unattributed read restored')):
            try:return child_stopped(self.status)
            finally:
                opened.assert_called_once_with(str(self.status),os.O_RDONLY|os.O_CLOEXEC|os.O_NOFOLLOW)
                read.assert_called_once_with(97,65536)
                closed.assert_called_once_with(97)

    def test_open_disappearance_requires_exact_target_filename(self):
        for cls,code in ((FileNotFoundError,errno.ENOENT),(ProcessLookupError,errno.ESRCH)):
            error=cls(code,'gone',str(self.status))
            with patch.object(os,'open',side_effect=error) as opened,patch.object(os,'read') as read,patch.object(os,'close') as closed:
                self.assertTrue(child_stopped(self.status))
                opened.assert_called_once();read.assert_not_called();closed.assert_not_called()

    def test_open_missing_or_mismatched_filename_propagates(self):
        for cls,code in ((FileNotFoundError,errno.ENOENT),(ProcessLookupError,errno.ESRCH)):
            for filename in (None,'/unrelated/path','/proc/999999/stat','/proc/123/status','/proc/123/../123/stat',b'/proc/123/stat'):
                with self.subTest(error=cls.__name__,filename=filename):
                    error=cls(code,'gone',filename)
                    with patch.object(os,'open',side_effect=error),patch.object(os,'read') as read,patch.object(os,'close') as closed:
                        with self.assertRaises(cls) as failure:child_stopped(self.status)
                        self.assertIs(failure.exception,error);read.assert_not_called();closed.assert_not_called()

    def test_open_other_errors_do_not_imply_disappearance(self):
        for error in (PermissionError(errno.EACCES,'denied',str(self.status)),OSError(errno.EIO,'I/O',str(self.status)),
                      FileNotFoundError(errno.EIO,'wrong code',str(self.status)),ProcessLookupError(errno.EPERM,'wrong code',str(self.status))):
            with patch.object(os,'open',side_effect=error),patch.object(os,'close') as closed:
                with self.assertRaises(type(error)) as failure:child_stopped(self.status)
                self.assertIs(failure.exception,error);closed.assert_not_called()

    def test_actual_shape_filename_less_read_esrch_is_target_bound_and_closed(self):
        error=ProcessLookupError(errno.ESRCH,'No such process')
        self.assertIsNone(error.filename)
        self.assertTrue(self.observe_read(error=error))
        self.assertTrue(self.observe_read(error=ProcessLookupError(errno.ESRCH,'gone',str(self.status))))

    @unittest.skipUnless(sys.platform=='linux','real procfs descriptor fault-injection probe')
    def test_real_owned_proc_fd_read_with_injected_filename_less_esrch_closes(self):
        status=Path('/proc/'+str(os.getpid())+'/stat');opened=[];closed=[]
        real_open,real_read,real_close=os.open,os.read,os.close
        def open_target(name,flags):
            self.assertEqual(name,str(status));fd=real_open(name,flags);opened.append(fd);return fd
        def read_then_fault(fd,size):
            self.assertEqual(fd,opened[0]);self.assertTrue(real_read(fd,size))
            error=ProcessLookupError(errno.ESRCH,'No such process')
            self.assertIsNone(error.filename);raise error
        def close_target(fd):closed.append(fd);real_close(fd)
        with patch.object(os,'open',side_effect=open_target),patch.object(os,'read',side_effect=read_then_fault),patch.object(os,'close',side_effect=close_target):
            self.assertTrue(child_stopped(status))
        self.assertEqual(closed,opened);self.assertEqual(len(opened),1)
        with self.assertRaises(OSError) as failure:os.fstat(opened[0])
        self.assertEqual(failure.exception.errno,errno.EBADF)

    def test_read_unrelated_filename_and_other_errors_propagate_and_close(self):
        errors=[ProcessLookupError(errno.ESRCH,'gone',name) for name in ('/unrelated/path','/proc/999999/stat',b'/proc/123/stat')]
        errors += [PermissionError(errno.EACCES,'denied'),PermissionError(errno.EPERM,'denied'),OSError(errno.EIO,'I/O'),
                   OSError(errno.EINVAL,'invalid'),OSError(errno.ESTALE,'stale'),ProcessLookupError(errno.EIO,'wrong code'),
                   FileNotFoundError(errno.ENOENT,'not a read ESRCH'),FileNotFoundError(errno.ENOENT,'not a read ESRCH',str(self.status))]
        for error in errors:
            with self.subTest(error=type(error).__name__,filename=error.filename):
                with self.assertRaises(type(error)) as failure:self.observe_read(error=error)
                self.assertIs(failure.exception,error)

    def test_noncanonical_target_is_rejected_before_open(self):
        for name in ('/unrelated/path','/proc/0/stat','/proc/00123/stat','/proc/not-a-pid/stat','/proc/123/status'):
            with patch.object(os,'open') as opened:
                with self.assertRaises(ValueError):child_stopped(Path(name))
                opened.assert_not_called()

    def test_live_states_remain_false_zombie_true_and_fd_closed(self):
        for state in ('R','S','D','T','t','I','Z'):
            with self.subTest(state=state):
                self.assertEqual(self.observe_read(('123 (worker Z with ) parentheses) '+state+' 1 2 3').encode()),state=='Z')

    def test_malformed_oversized_and_decode_failures_close_and_fail(self):
        for value in (b'',b'123 no delimiter',b'123 (worker)',b'123 (worker) ZZ 1',b'x'*65536):
            with self.assertRaises(ValueError):self.observe_read(value)
        with self.assertRaises(UnicodeDecodeError):self.observe_read(b'\xff')

    def test_close_failure_is_not_swallowed_even_on_read_disappearance(self):
        for read_error in (None,ProcessLookupError(errno.ESRCH,'gone')):
            close_error=OSError(errno.EIO,'close failed')
            with patch.object(os,'open',return_value=97),patch.object(os,'read',return_value=b'123 (p) Z 1',side_effect=read_error), \
                    patch.object(os,'close',side_effect=close_error) as closed:
                with self.assertRaises(OSError) as failure:child_stopped(self.status)
                self.assertIs(failure.exception,close_error);closed.assert_called_once_with(97)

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
