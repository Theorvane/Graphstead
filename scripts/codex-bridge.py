"""User-session connector for Graphstead. OAuth callback on temporary loopback only."""
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
from chatgpt_oauth import Session
import sys
import time

QUEUE = Path(__file__).resolve().parents[1] / 'data' / 'codex-bridge'
ENV = {k: v for k, v in os.environ.items() if k.upper() in {
    'USERPROFILE', 'HOME', 'SYSTEMROOT', 'WINDIR', 'PATH', 'TEMP', 'TMP',
    'LOCALAPPDATA', 'APPDATA', 'PROGRAMDATA', 'COMSPEC', 'PATHEXT', 'USERNAME',
}}
OPTIONS = dict(env=ENV, creationflags=getattr(subprocess, 'CREATE_NO_WINDOW', 0),
               capture_output=True, encoding='utf-8', errors='replace')


MODEL_SLUG_RE = re.compile(r'^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$')
ALLOWED_EFFORTS = ('low', 'medium', 'high', 'xhigh', 'max')


def execute(session, job):
    if not isinstance(job, dict):
        raise ValueError('job')
    action = job.get('action')
    if action == 'models':
        if set(job.keys()) != {'action'}:
            raise ValueError('fields')
        return session.models()
    if action == 'turn':
        keys = set(job.keys())
        if not keys.issubset({'action', 'system', 'input', 'model', 'effort', 'tools', 'tool_choice', 'timeout'}):
            raise ValueError('fields')
        system = job.get('system')
        input_items = job.get('input')
        model = job.get('model')
        if not isinstance(system, str) or not isinstance(input_items, list) or not input_items:
            raise ValueError('turn')
        if not isinstance(model, str) or not MODEL_SLUG_RE.fullmatch(model):
            return {'error': 'model'}
        effort = job['effort'] if 'effort' in job else None
        if 'effort' in job and (not isinstance(effort, str) or effort not in ALLOWED_EFFORTS):
            return {'error': 'effort'}
        tools = job.get('tools')
        if tools is not None:
            if not isinstance(tools, list) or len(tools) > 12:
                raise ValueError('tools')
            for t in tools:
                if (
                    not isinstance(t, dict)
                    or t.get('type') != 'function'
                    or not isinstance(t.get('name'), str)
                    or not MODEL_SLUG_RE.fullmatch(t['name'])
                    or not isinstance(t.get('parameters'), dict)
                ):
                    raise ValueError('tools')
        tool_choice = job.get('tool_choice', 'auto')
        if tool_choice not in ('auto', 'none', 'required'):
            raise ValueError('tool_choice')
        timeout = job.get('timeout', 60)
        if type(timeout) not in (int, float) or timeout <= 0 or timeout > 75:
            timeout = 60
        return session.turn(
            system,
            input_items,
            model=model,
            effort=effort,
            tools=tools,
            tool_choice=tool_choice,
            timeout=timeout,
        )
    if action == 'infer':
        keys = set(job.keys())
        if not keys.issubset({'action', 'system', 'user', 'model', 'effort'}):
            raise ValueError('fields')
        system = job.get('system')
        user = job.get('user')
        if not isinstance(system, str) or not isinstance(user, str):
            raise ValueError('prompt')
        model = job['model'] if 'model' in job else None
        if 'model' in job and (not isinstance(model, str) or not MODEL_SLUG_RE.fullmatch(model)):
            return {'error': 'model'}
        effort = job['effort'] if 'effort' in job else None
        if 'effort' in job and (not isinstance(effort, str) or effort not in ALLOWED_EFFORTS):
            return {'error': 'effort'}
        return session.infer(system, user, model=model, effort=effort)
    if action == 'login':
        if set(job.keys()) != {'action'}:
            raise ValueError('fields')
        session.start()
    elif action == 'logout':
        if set(job.keys()) != {'action'}:
            raise ValueError('fields')
        session.disconnect()
    else:
        raise ValueError('action')
    return session.status()


def serve():
    QUEUE.mkdir(parents=True, exist_ok=True)
    session = Session()
    heartbeat = QUEUE / 'oauth-status'
    last = None
    while True:
        session.poll()
        status = session.status()
        if last != status or not heartbeat.exists():
            tmp = heartbeat.with_suffix('.tmp')
            tmp.write_text(json.dumps(status), encoding='utf-8')
            tmp.replace(heartbeat)
            last = status
        else:
            heartbeat.touch()
        # Prioritize explicit sign-out ahead of queued inference.
        for path in [*QUEUE.glob('*.logout'), *QUEUE.glob('*.oauth')]:
            if not re.fullmatch('[a-f0-9]{32}', path.stem) or path.is_symlink():
                continue
            logout = path.suffix == '.logout'
            claimed = path.with_suffix('.running')
            reply = path.with_suffix('.reply')
            try:
                path.rename(claimed)
            except OSError:
                continue
            try:
                if claimed.stat().st_size > 131072 or time.time() - claimed.stat().st_mtime > (300 if logout else 10):
                    result = {'error': 'timeout'}
                else:
                    prompt = claimed.read_text(encoding='utf-8')
                    claimed.unlink()
                    job = json.loads(prompt)
                    if logout != (job['action'] == 'logout'):
                        raise ValueError('invalid action')
                    result = execute(session, job)
            except TimeoutError:
                result = {'error': 'timeout'}
            except Exception:
                result = {'error': 'provider'}
            finally:
                claimed.unlink(missing_ok=True)
            tmp = reply.with_suffix('.pending')
            tmp.write_text(json.dumps(result), encoding='utf-8')
            tmp.replace(reply)
        for path in QUEUE.glob('*.reply'):
            try:
                if time.time() - path.stat().st_mtime > 120:
                    path.unlink()
            except OSError:
                pass
        time.sleep(0.4)


def main():
    QUEUE.mkdir(parents=True, exist_ok=True)
    with (QUEUE / 'connector.lock').open('a+b') as lock:
        if os.name == 'nt':
            import msvcrt
            lock.seek(0)
            try:
                msvcrt.locking(lock.fileno(), msvcrt.LK_NBLCK, 1)
            except OSError:
                return
        else:
            import fcntl
            try:
                fcntl.flock(lock.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
            except OSError:
                return
        if '--login' in sys.argv:
            docker = shutil.which('docker.exe')
            if not docker:
                docker = Path(os.environ['LOCALAPPDATA']) / 'Programs/DockerDesktop/resources/bin/docker.exe'
            if Path(docker).is_file():
                # Docker Desktop also starts at logon. Wait until the daemon can answer.
                for attempt in range(36):
                    try:
                        cmd = [str(docker)]
                        if attempt == 2:
                            subprocess.run(cmd + ['desktop', 'start', '--detach'], timeout=15, **OPTIONS)
                        if subprocess.run(cmd + ['info', '--format', '{{.ServerVersion}}'],
                                          timeout=6, **OPTIONS).returncode == 0:
                            result = subprocess.run(cmd + ['compose', 'start'],
                                                    cwd=QUEUE.parents[1], timeout=60, **OPTIONS)
                            if not result.returncode:
                                break
                    except (OSError, subprocess.TimeoutExpired):
                        pass
                    time.sleep(5)
        while True:
            try:
                serve()
            except OSError:
                time.sleep(3)


if __name__ == '__main__':
    main()
