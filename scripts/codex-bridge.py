"""User-session connector for Graphstead. No network listener or exported login files."""
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import tempfile
import sys
import time

QUEUE = Path(__file__).resolve().parents[1] / 'data' / 'codex-bridge'
CLI = shutil.which('codex.exe' if os.name == 'nt' else 'codex')
if os.name == 'nt' and not CLI:
    binary = Path(os.environ['LOCALAPPDATA']) / 'Programs/OpenAI/Codex/bin/codex.exe'
    CLI = str(binary) if binary.is_file() else None
ENV = {k: v for k, v in os.environ.items() if k.upper() in {
    'USERPROFILE', 'HOME', 'SYSTEMROOT', 'WINDIR', 'PATH', 'TEMP', 'TMP',
    'LOCALAPPDATA', 'APPDATA', 'PROGRAMDATA', 'COMSPEC', 'PATHEXT', 'USERNAME',
}}
OPTIONS = dict(env=ENV, creationflags=getattr(subprocess, 'CREATE_NO_WINDOW', 0),
               capture_output=True, encoding='utf-8', errors='replace')


def execute(prompt):
    if not CLI:
        return {'error': 'bridge'}
    with tempfile.TemporaryDirectory(prefix='graphstead-') as cwd:
        status = subprocess.run([CLI, 'login', 'status'], cwd=cwd, timeout=10, **OPTIONS)
        if status.returncode or 'Logged in using ChatGPT' not in status.stdout + status.stderr:
            return {'error': 'login'}
        args = [CLI, 'exec', '--ephemeral', '--ignore-user-config', '--skip-git-repo-check',
                '--no-read-memories', '--no-subagents', '--sandbox', 'read-only',
                '--web-search', 'disabled', '--effort', 'low', '--color', 'never']
        for feature in ('shell_tool', 'apps', 'plugins', 'hooks', 'image_generation', 'view_image'):
            args.extend(['--disable', feature])
        result = subprocess.run(args + ['-'], input=prompt, cwd=cwd, timeout=85, **OPTIONS)
        if result.returncode or not result.stdout.strip():
            return {'error': 'provider'}
        return {'text': result.stdout.strip()}


def serve():
    QUEUE.mkdir(parents=True, exist_ok=True)
    heartbeat = QUEUE / 'ready'
    while True:
        heartbeat.touch()
        for path in QUEUE.glob('*.request'):
            if not re.fullmatch('[a-f0-9]{32}', path.stem) or path.is_symlink():
                continue
            claimed = path.with_suffix('.running')
            reply = path.with_suffix('.reply')
            try:
                path.rename(claimed)
            except OSError:
                continue
            try:
                if claimed.stat().st_size > 131072 or time.time() - claimed.stat().st_mtime > 10:
                    result = {'error': 'timeout'}
                else:
                    prompt = claimed.read_text(encoding='utf-8')
                    claimed.unlink()
                    result = execute(prompt)
            except subprocess.TimeoutExpired:
                result = {'error': 'timeout'}
            except (OSError, ValueError):
                result = {'error': 'bridge'}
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
