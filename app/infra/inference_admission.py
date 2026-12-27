"""Nonblocking OS admission shared by parent processes within one container."""
import contextlib
import fcntl
import os
from pathlib import Path
import stat
import sys

SLOT_ROOT = Path('/tmp/graphstead-native-inference')
MAX_PROCESSES = 2


@contextlib.contextmanager
def admit():
    selected = None
    try:
        SLOT_ROOT.mkdir(mode=0o700, exist_ok=True)
        root = SLOT_ROOT.lstat()
        if not stat.S_ISDIR(root.st_mode) or root.st_uid != os.geteuid() or root.st_mode & 0o077:
            raise RuntimeError('Local inference admission unavailable')
        for slot in range(MAX_PROCESSES):
            descriptor = os.open(SLOT_ROOT/str(slot), os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW, 0o600)
            try:
                info = os.fstat(descriptor)
                if not stat.S_ISREG(info.st_mode) or info.st_uid != os.geteuid() or info.st_nlink != 1 or info.st_size or info.st_mode & 0o077:
                    raise RuntimeError('Local inference admission unavailable')
                fcntl.flock(descriptor, fcntl.LOCK_EX | fcntl.LOCK_NB)
            except BlockingIOError:
                os.close(descriptor); continue
            except BaseException:
                os.close(descriptor); raise
            selected = descriptor; break
        if selected is None: raise RuntimeError('Local inference capacity reached')
        # The child inherits only this empty admission descriptor. If the parent
        # crashes, the slot stays occupied until the native child actually exits.
        yield selected
    except OSError:
        raise RuntimeError('Local inference admission unavailable') from None
    finally:
        if selected is not None: os.close(selected)


def child_limits(expected_parent, cpu_seconds=20, address_space=2*1024**3, output_bytes=32*1024**2):
    if sys.platform != 'linux': raise RuntimeError('Bounded Linux process required')
    import ctypes
    import resource
    import signal
    libc = ctypes.CDLL(None, use_errno=True)
    if libc.prctl(1, signal.SIGKILL, 0, 0, 0) != 0 or os.getppid() != expected_parent:
        raise RuntimeError('Inference parent changed')
    resource.setrlimit(resource.RLIMIT_CPU, (cpu_seconds, cpu_seconds))
    resource.setrlimit(resource.RLIMIT_CORE, (0, 0))
    resource.setrlimit(resource.RLIMIT_FSIZE, (output_bytes, output_bytes))
    resource.setrlimit(resource.RLIMIT_AS, (address_space, address_space))
