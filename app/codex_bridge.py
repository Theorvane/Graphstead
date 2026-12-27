"""Local interactive connector. The CLI and its ChatGPT session stay on the desktop."""
import json
from pathlib import Path
import time
from uuid import uuid4

from fastapi import HTTPException
from .workspace_migration import OWNER

ENDPOINT = 'codex://desktop'
MODEL = 'Codex (ChatGPT)'
QUEUE = Path('/run/graphstead-codex')


def require_owner(scope):
    if str(scope.principal.user_id) != OWNER:
        raise HTTPException(403, 'Desktop Codex is reserved for the instance owner')


def running():
    try:
        return time.time() - (QUEUE / 'ready').stat().st_mtime < 100
    except OSError:
        return False


def request(system, user):
    path = QUEUE / uuid4().hex
    tmp = path.with_suffix('.tmp')
    job = path.with_suffix('.request')
    result = path.with_suffix('.reply')
    try:
        if not running():
            return {'error': 'bridge'}
        tmp.write_text('Text response only. Do not use tools or inspect files. ' + system +
                       '\n\n' + user, encoding='utf-8')
        tmp.replace(job)
        deadline = time.monotonic() + 100
        while time.monotonic() < deadline:
            if result.exists():
                return json.loads(result.read_text(encoding='utf-8'))
            time.sleep(0.25)
        return {'error': 'timeout'}
    except (ValueError, OSError):
        return {'error': 'bridge'}
    finally:
        for item in (tmp, job, result):
            try:
                item.unlink(missing_ok=True)
            except OSError:
                pass
