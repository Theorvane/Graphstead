"""Untrusted native CRDT work lives in a disposable, resource-limited process.

No database/environment credentials or storage clients enter this process. Linux
is required for enabling transport: RLIMIT_AS is not reliable on macOS. Local
macOS unit/interop tests still exercise CPU and parent wall-clock termination.
"""
import json
import os
import pathlib
import subprocess
import sys

if __name__ == '__main__':
    sys.path.insert(0, str(pathlib.Path(__file__).resolve().parents[2]))

from app.domain.collaboration import MAX_LOG, MAX_STATE, SyncError

INPUT_LIMIT = 2 * (MAX_STATE + MAX_LOG)
OUTPUT_LIMIT = 2 * MAX_STATE


def run_codec(payload):
    request = json.dumps(payload, ensure_ascii=True).encode()
    if len(request) > INPUT_LIMIT:
        raise SyncError('capacity')
    try:
        result = subprocess.run(
            [sys.executable, '-I', str(pathlib.Path(__file__).resolve())],
            input=request, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
            timeout=4, env={'PATH': os.defpath, 'LANG': 'C.UTF-8'}, check=False,
        )
    except subprocess.TimeoutExpired:
        raise SyncError('decoder_limit') from None
    if result.returncode or len(result.stdout) > OUTPUT_LIMIT:
        raise SyncError('decoder_limit')
    try:
        value = json.loads(result.stdout)
    except (ValueError, UnicodeDecodeError):
        raise SyncError('invalid_update') from None
    if 'error' in value:
        raise SyncError(value['error'])
    return value


def execute(payload):
    from pycrdt import Doc, Text
    from app.domain.collaboration import decode, encode, frontier, scan
    from app.domain.titles import title_ok

    doc = Doc({'body': Text(), 'title': Text()}, skip_gc=True)
    if 'seed' in payload:
        body, title = payload['seed']['body'], payload['seed']['title']
        doc['body'].insert(0, body)
        doc['title'].insert(0, title)
    else:
        for update in payload['history']:
            raw = decode(update, MAX_STATE)
            expected = scan(raw, frontier(doc.get_state()))
            doc.apply_update(raw)
            if frontier(doc.get_state()) != expected:
                raise SyncError('resync_required')
        before = doc.get_update()
        if payload.get('update') is not None:
            raw = decode(payload['update'])
            expected = scan(raw, frontier(doc.get_state()))
            doc.apply_update(raw)
            if frontier(doc.get_state()) != expected:
                raise SyncError('resync_required')
    if set(doc) != {'body', 'title'}:
        raise SyncError('unsupported_schema')
    for root in ('body', 'title'):
        if any(not isinstance(text, str) or attrs for text, attrs in doc[root].diff()):
            raise SyncError('unsupported_schema')
    body, title = str(doc['body']), str(doc['title'])
    if len(body.encode('utf-8')) > 262144 or title_ok(title) != title:
        raise SyncError('invalid_source')
    state = doc.get_update()
    if len(state) > MAX_STATE:
        raise SyncError('capacity')
    # Round-trip canonical full-state serialization, including delete sets.
    scan(state, {})
    return {'state': encode(state), 'vector': encode(doc.get_state()),
            'body': body, 'title': title,
            'changed': 'seed' in payload or before != state}


def child():
    import resource
    resource.setrlimit(resource.RLIMIT_CPU, (2, 2))
    resource.setrlimit(resource.RLIMIT_CORE, (0, 0))
    if sys.platform == 'linux':
        resource.setrlimit(resource.RLIMIT_AS, (384 * 1024 * 1024,) * 2)
    request = sys.stdin.buffer.read(INPUT_LIMIT + 1)
    try:
        if len(request) > INPUT_LIMIT:
            raise SyncError('capacity')
        response = execute(json.loads(request))
    except SyncError as error:
        response = {'error': error.code}
    except BaseException:
        # Native panics may derive directly from BaseException. Never echo input.
        response = {'error': 'invalid_update'}
    result = json.dumps(response, ensure_ascii=True).encode()
    if len(result) > OUTPUT_LIMIT:
        result = b'{"error":"capacity"}'
    sys.stdout.buffer.write(result)


if __name__ == '__main__':
    child()
