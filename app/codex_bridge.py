"""Local interactive connector. OAuth credentials remain on the desktop."""
import json
from pathlib import Path
import re
import time
from uuid import uuid4

from fastapi import HTTPException
from .workspace_migration import OWNER

ENDPOINT = 'codex://desktop'
MODEL = 'Codex (ChatGPT)'
QUEUE = Path('/run/graphstead-codex')
ALLOWED_EFFORTS = ('low', 'medium', 'high', 'xhigh', 'max')
MODEL_SLUG_RE = re.compile(r'^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$')
SAFE_ERRORS = frozenset({
    'bridge', 'login', 'quota', 'auth', 'unavailable', 'timeout',
    'provider', 'model', 'effort', 'incomplete', 'ineligible',
})
MAX_JOB_BYTES = 131_072
MAX_REPLY_BYTES = 1_048_576
MAX_MODELS_REPLY_BYTES = 131_072


def require_owner(scope):
    if str(scope.principal.user_id) != OWNER:
        raise HTTPException(403, 'Desktop Codex is reserved for the instance owner')


def running():
    try:
        return time.time() - (QUEUE / 'oauth-status').stat().st_mtime < 100
    except OSError:
        return False


def sanitize_items(raw_items):
    if not isinstance(raw_items, list):
        return None
    items = []
    seen = set()
    for entry in raw_items:
        if not isinstance(entry, dict):
            continue
        mid = entry.get('id')
        if not isinstance(mid, str) or not MODEL_SLUG_RE.fullmatch(mid) or mid in seen:
            continue
        seen.add(mid)
        label_raw = entry.get('label')
        label = (
            label_raw.strip()
            if isinstance(label_raw, str) and 0 < len(label_raw.strip()) <= 128 and label_raw.strip().isprintable()
            else mid
        )
        raw_efforts = entry.get('efforts')
        found = set()
        if isinstance(raw_efforts, list):
            for eff in raw_efforts:
                if isinstance(eff, str) and eff in ALLOWED_EFFORTS:
                    found.add(eff)
        efforts = [e for e in ALLOWED_EFFORTS if e in found]
        def_raw = entry.get('default_effort')
        default_effort = def_raw if isinstance(def_raw, str) and def_raw in efforts else None
        items.append({
            'id': mid,
            'label': label,
            'default_effort': default_effort,
            'efforts': efforts,
        })
        if len(items) >= 60:
            break
    return items


def models():
    reply = send({'action': 'models'}, timeout=25, max_reply_bytes=MAX_MODELS_REPLY_BYTES)
    if 'error' in reply:
        err = reply.get('error')
        return {'error': err if isinstance(err, str) and err in SAFE_ERRORS else 'provider'}
    items = sanitize_items(reply.get('items'))
    if items is None:
        return {'error': 'provider'}
    return {'items': items}


def turn(system, input_items, model, effort=None, tools=None, tool_choice='auto', timeout=60):
    if not isinstance(model, str) or not MODEL_SLUG_RE.fullmatch(model):
        return {'error': 'model'}
    if effort is not None and (not isinstance(effort, str) or effort not in ALLOWED_EFFORTS):
        return {'error': 'effort'}
    clamped = max(1, min(75, int(timeout)))
    payload = {
        'action': 'turn',
        'system': system,
        'input': input_items,
        'model': model,
        'tool_choice': tool_choice,
        'timeout': clamped,
    }
    if effort is not None:
        payload['effort'] = effort
    if tools:
        payload['tools'] = tools
    reply = send(payload, timeout=clamped + 5, max_reply_bytes=MAX_REPLY_BYTES)
    if 'error' in reply:
        err = reply.get('error')
        return {'error': err if isinstance(err, str) and err in SAFE_ERRORS else 'provider'}
    if 'tool_calls' in reply:
        calls = reply.get('tool_calls')
        output = reply.get('output')
        if not isinstance(calls, list) or not isinstance(output, list):
            return {'error': 'provider'}
        return {'tool_calls': calls, 'output': output}
    text = reply.get('text')
    if not isinstance(text, str) or not text.strip():
        return {'error': 'provider'}
    return {'text': text}


def request(system, user, model=None, effort=None):
    payload = {'action': 'infer', 'system': system, 'user': user}
    if model is not None:
        if not isinstance(model, str) or not MODEL_SLUG_RE.fullmatch(model):
            return {'error': 'model'}
        payload['model'] = model
    if effort is not None:
        if not isinstance(effort, str) or effort not in ALLOWED_EFFORTS:
            return {'error': 'effort'}
        payload['effort'] = effort
    reply = send(payload)
    if 'error' in reply:
        err = reply.get('error')
        return {'error': err if isinstance(err, str) and err in SAFE_ERRORS else 'provider'}
    text = reply.get('text')
    if not isinstance(text, str) or not text.strip():
        return {'error': 'provider'}
    return {'text': text}


def status():
    try:
        if running():
            info = json.loads((QUEUE / 'oauth-status').read_text(encoding='utf-8'))
            err = info.get('error', '')
            safe_err = err if isinstance(err, str) and (err == '' or err in SAFE_ERRORS or err in {'denied', 'failed', 'corrupt', 'expired', 'revoke'}) else ''
            return dict(running=True, connected=bool(info['connected']), pending=bool(info['pending']),
                        error=safe_err, model='')
    except (OSError, ValueError, KeyError, TypeError):
        pass
    return {'running': False, 'connected': False, 'pending': False}


def send(payload, timeout=None, max_reply_bytes=MAX_REPLY_BYTES):
    path = QUEUE / uuid4().hex
    tmp = path.with_suffix('.tmp')
    logout = payload.get('action') == 'logout'
    job = path.with_suffix('.logout' if logout else '.oauth')
    result = path.with_suffix('.reply')
    try:
        if not running():
            return {'error': 'bridge'}
        encoded = json.dumps(payload, ensure_ascii=False).encode('utf-8')
        if len(encoded) > MAX_JOB_BYTES:
            return {'error': 'provider'}
        tmp.write_bytes(encoded)
        tmp.replace(job)
        wait_limit = timeout if timeout is not None else (150 if logout else 100)
        deadline = time.monotonic() + wait_limit
        while time.monotonic() < deadline:
            if result.exists():
                if result.stat().st_size > max_reply_bytes:
                    return {'error': 'provider'}
                raw = result.read_bytes()
                if len(raw) > max_reply_bytes:
                    return {'error': 'provider'}
                parsed = json.loads(raw.decode('utf-8'))
                if not isinstance(parsed, dict):
                    return {'error': 'provider'}
                return parsed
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
