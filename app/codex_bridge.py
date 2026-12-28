"""Local interactive connector. OAuth credentials remain on the desktop."""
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
        return time.time() - (QUEUE / 'oauth-status').stat().st_mtime < 100
    except OSError:
        return False


def request(system, user):
    return send(dict(action='infer', system=system, user=user))


def status():
    try:
        if running():
            info = json.loads((QUEUE / 'oauth-status').read_text(encoding='utf-8'))
            return dict(running=True, connected=bool(info['connected']), pending=bool(info['pending']),
                        error=info['error'], model=info['model'])
    except (OSError, ValueError, KeyError, TypeError):
        pass
    return {'running': False, 'connected': False, 'pending': False}


def send(payload):
    path = QUEUE / uuid4().hex
    tmp = path.with_suffix('.tmp')
    logout = payload.get('action') == 'logout'
    job = path.with_suffix('.logout' if logout else '.oauth')
    result = path.with_suffix('.reply')
    try:
        if not running():
            return {'error': 'bridge'}
        tmp.write_text(json.dumps(payload, ensure_ascii=False), encoding='utf-8')
        tmp.replace(job)
        deadline = time.monotonic() + (150 if logout else 100)
        while time.monotonic() < deadline:
            if result.exists():
                return json.loads(result.read_text(encoding='utf-8'))
            time.sleep(0.25)
        return {'error': 'timeout'}
    except (ValueError, OSError):
        return {'error': 'bridge'}
    finally:
        for item in ((tmp, result) if logout else (tmp, job, result)):
            try:
                item.unlink(missing_ok=True)
            except OSError:
                pass
