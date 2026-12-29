#!/usr/bin/env python3
"""Deterministic local pre-capture guard for Graphstead work capture.

Pure Python standard library only. The script performs no network or socket
operations and never prints raw payload content or matched secret values.
"""
import argparse
import hashlib
import json
import re
import sys
from pathlib import Path

MAX_CONTENT_BYTES = 2_000_000
COMMIT_RE = re.compile(r'^[0-9a-f]{7,64}$')
PLACEHOLDER_RE = re.compile(
    r'^(?:\$\{[A-Za-z_][A-Za-z0-9_]*\}|\$[A-Za-z_][A-Za-z0-9_]*|'
    r'<[^>]+>|\{\{[^}]+\}\}|\*{3,}|\[?REDACTED\]?)$',
    re.IGNORECASE,
)

# Each item is (finding kind, compiled pattern, placeholder-check group or None).
SECRET_PATTERNS = (
    (
        'openai_api_key',
        re.compile(r'(?<![A-Za-z0-9_-])sk-(?:proj-)?[A-Za-z0-9_-]{20,}(?![A-Za-z0-9_-])'),
        None,
    ),
    (
        'anthropic_api_key',
        re.compile(r'(?<![A-Za-z0-9_-])sk-ant-(?:api\d+-)?[A-Za-z0-9_-]{20,}(?![A-Za-z0-9_-])'),
        None,
    ),
    (
        'github_token',
        re.compile(r'(?<![A-Za-z0-9_])(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})(?![A-Za-z0-9_])'),
        None,
    ),
    (
        'slack_token',
        re.compile(r'(?<![A-Za-z0-9-])(?:xox[baprs]-[A-Za-z0-9-]{10,}|xapp-\d-[A-Za-z0-9-]{10,})(?![A-Za-z0-9-])'),
        None,
    ),
    (
        'aws_access_key',
        re.compile(r'(?<![A-Z0-9])(?:AKIA|ASIA)[0-9A-Z]{16}(?![A-Z0-9])'),
        None,
    ),
    (
        'bearer_token',
        re.compile(r'(?i)(?<![A-Za-z0-9_])Bearer[ \t]+[A-Za-z0-9._~+/=-]{12,}'),
        None,
    ),
    (
        'pem_private_key',
        re.compile(r'-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY-----'),
        None,
    ),
    (
        'url_userinfo',
        re.compile(r'(?i)(?<![A-Za-z0-9])[a-z][a-z0-9+.-]*://[^\s/@]+@[^\s/]+'),
        None,
    ),
    (
        'cookie_header',
        re.compile(r'(?im)^[ \t]*(?:set-)?cookie[ \t]*:[ \t]*\S+'),
        None,
    ),
    (
        'authorization_header',
        re.compile(r'(?im)^[ \t]*authorization[ \t]*:[ \t]*(?:basic|bearer|token)[ \t]+\S+'),
        None,
    ),
    (
        'password_assignment',
        re.compile(
            r'(?i)\b(?:password|passwd|pwd|client_secret|secret(?:_key)?|api[_-]?key|'
            r'access[_-]?token|refresh[_-]?token)[ \t]*[:=][ \t]*["\']?([^\s"\']{4,})'
        ),
        1,
    ),
    (
        'env_credential_assignment',
        re.compile(
            r'(?m)^[ \t]*(?:export[ \t]+)?[A-Z][A-Z0-9_]*'
            r'(?:PASSWORD|PASSWD|SECRET|TOKEN|API_KEY|APIKEY|ACCESS_KEY|PRIVATE_KEY|SESSION|COOKIE|CREDENTIAL)'
            r'[A-Z0-9_]*[ \t]*=[ \t]*["\']?([^\s"\']{4,})'
        ),
        1,
    ),
)


def normalize_source_ref(value):
    if not isinstance(value, str):
        raise ValueError('source_ref must be a string')
    text = re.sub(r'\s+', ' ', value.strip()).lower()
    if not text:
        raise ValueError('source_ref is required')
    if len(text) > 512:
        raise ValueError('source_ref is too long')
    for prefix in ('refs/heads/', 'refs/tags/', 'refs/remotes/'):
        if text.startswith(prefix):
            text = text[len(prefix):]
            break
    text = text.rstrip('/')
    if text.endswith('.git'):
        text = text[:-4]
    if not text:
        raise ValueError('source_ref is required')
    return text


def normalize_task_ref(value):
    if not isinstance(value, str):
        raise ValueError('task_ref must be a string')
    text = re.sub(r'\s+', ' ', value.strip()).lower()
    text = re.sub(r'\s*#\s*', '#', text)
    if not text:
        raise ValueError('task_ref is required')
    if len(text) > 256:
        raise ValueError('task_ref is too long')
    return text


def normalize_commit(value):
    if not isinstance(value, str):
        raise ValueError('commit must be a string')
    text = value.strip().lower()
    if not COMMIT_RE.fullmatch(text):
        raise ValueError('commit must be 7-64 hexadecimal characters')
    return text


def canonical_content(value):
    if not isinstance(value, str):
        raise ValueError('content must be a string')
    if len(value.encode('utf-8')) > MAX_CONTENT_BYTES:
        raise ValueError('content exceeds the local capture size limit')
    text = value.replace('\r\n', '\n').replace('\r', '\n').strip()
    if not text:
        raise ValueError('content is required')
    return text


def validate_workspace(value):
    if not isinstance(value, str):
        raise ValueError('target.workspace must be a string')
    workspace = value.strip()
    if not workspace:
        raise ValueError('target.workspace is required')
    if len(workspace) > 100:
        raise ValueError('target.workspace is too long')
    if any(ord(ch) < 32 or ord(ch) == 127 for ch in workspace):
        raise ValueError('target.workspace contains control characters')
    if workspace in ('.', '..', '*', '**', '/', '\\'):
        raise ValueError('target.workspace must be a concrete workspace')
    if '/' in workspace or '\\' in workspace or '*' in workspace or '?' in workspace:
        raise ValueError('target.workspace cannot contain path separators or wildcards')
    if '..' in workspace or workspace.startswith(('/', '~')) or re.match(r'^[A-Za-z]:', workspace):
        raise ValueError('target.workspace cannot use traversal or absolute paths')
    return workspace


def validate_folder(value):
    if not isinstance(value, str):
        raise ValueError('target.folder must be a string')
    folder = value.strip()
    if not folder:
        raise ValueError('target.folder is required (unscoped root writes are forbidden)')
    if folder in ('.', '..', '*', '**', '/'):
        raise ValueError('target.folder must be a concrete folder, not root or a wildcard')
    if len(folder) > 512:
        raise ValueError('target.folder is too long')
    if any(ord(ch) < 32 or ord(ch) == 127 for ch in folder):
        raise ValueError('target.folder contains control characters')
    if '\\' in folder:
        raise ValueError('target.folder must use forward slash separators')
    if folder.startswith(('/', '~')) or re.match(r'^[A-Za-z]:', folder):
        raise ValueError('target.folder must be relative, not absolute')
    if '*' in folder or '?' in folder:
        raise ValueError('target.folder cannot contain wildcards')
    segments = folder.split('/')
    for segment in segments:
        if not segment or segment in ('.', '..') or segment.strip() != segment:
            raise ValueError('target.folder cannot contain empty segments or path traversal')
    return '/'.join(segments)


def _is_placeholder(value):
    candidate = value.strip().strip('"\'')
    return bool(PLACEHOLDER_RE.fullmatch(candidate))


def scan_secrets(text):
    if not isinstance(text, str):
        return []
    findings = []
    seen = set()
    for kind, pattern, placeholder_group in SECRET_PATTERNS:
        for match in pattern.finditer(text):
            if placeholder_group is not None and _is_placeholder(match.group(placeholder_group)):
                continue
            line = text.count('\n', 0, match.start()) + 1
            marker = (kind, line)
            if marker in seen:
                continue
            seen.add(marker)
            findings.append({'kind': kind, 'line': line})
    return sorted(findings, key=lambda item: (item['line'], item['kind']))


def load_existing_keys(path):
    text = Path(path).read_text(encoding='utf-8')
    stripped = text.strip()
    if not stripped:
        return set()
    if stripped.startswith(('[', '{')):
        try:
            data = json.loads(stripped)
        except json.JSONDecodeError:
            data = None
        if isinstance(data, list):
            return {item.strip().lower() for item in data if isinstance(item, str) and item.strip()}
        if isinstance(data, dict):
            values = data.get('keys') if isinstance(data.get('keys'), list) else list(data)
            return {item.strip().lower() for item in values if isinstance(item, str) and item.strip()}
    return {
        line.strip().lower()
        for line in text.splitlines()
        if line.strip() and not line.lstrip().startswith('#')
    }


def evaluate_capture(payload, existing_keys=None, fail_closed=True):
    result = {
        'status': 'invalid',
        'allowed': False,
        'idempotency_key': None,
        'content_sha256': None,
        'source_ref': None,
        'task_ref': None,
        'commit': None,
        'target': {'workspace': None, 'folder': None},
        'findings': [],
        'duplicate': False,
        'existing_keys_checked': 0,
        'jev': {
            'optional': True,
            'enabled': False,
            'executed': False,
            'network_used': False,
        },
    }
    if existing_keys is None:
        existing_keys = set()
    keys = {str(key).strip().lower() for key in existing_keys if isinstance(key, str) and key.strip()}
    result['existing_keys_checked'] = len(keys)

    if not isinstance(payload, dict):
        result['errors'] = ['payload must be a JSON object']
        return result

    errors = []
    source_ref = task_ref = commit = canonical = None
    content_sha = None
    findings = []
    workspace = folder = None

    try:
        source_ref = normalize_source_ref(payload.get('source_ref'))
        result['source_ref'] = source_ref
    except (ValueError, TypeError) as error:
        errors.append(str(error))
    try:
        task_ref = normalize_task_ref(payload.get('task_ref'))
        result['task_ref'] = task_ref
    except (ValueError, TypeError) as error:
        errors.append(str(error))
    try:
        commit = normalize_commit(payload.get('commit'))
        result['commit'] = commit
    except (ValueError, TypeError) as error:
        errors.append(str(error))
    try:
        canonical = canonical_content(payload.get('content'))
        content_sha = hashlib.sha256(canonical.encode('utf-8')).hexdigest()
        result['content_sha256'] = content_sha
        findings = scan_secrets(canonical)
        result['findings'] = findings
    except (ValueError, TypeError) as error:
        errors.append(str(error))

    target = payload.get('target')
    if not isinstance(target, dict):
        errors.append('target must be an object with workspace and folder')
    else:
        try:
            workspace = validate_workspace(target.get('workspace'))
            result['target']['workspace'] = workspace
        except (ValueError, TypeError) as error:
            errors.append(str(error))
        try:
            folder = validate_folder(target.get('folder'))
            result['target']['folder'] = folder
        except (ValueError, TypeError) as error:
            errors.append(str(error))

    idempotency_key = None
    if source_ref and task_ref and commit and content_sha:
        key_material = json.dumps(
            {
                'commit': commit,
                'content_sha256': content_sha,
                'source_ref': source_ref,
                'task_ref': task_ref,
            },
            ensure_ascii=False,
            sort_keys=True,
            separators=(',', ':'),
        )
        idempotency_key = hashlib.sha256(key_material.encode('utf-8')).hexdigest()
        result['idempotency_key'] = idempotency_key

    if errors:
        result['errors'] = errors
        return result

    if findings and fail_closed:
        result['status'] = 'secret_rejected'
        return result

    if idempotency_key in keys:
        result['status'] = 'duplicate'
        result['duplicate'] = True
        return result

    if findings:
        result['status'] = 'secret_flagged'
        result['allowed'] = True
        return result

    result['status'] = 'ok'
    result['allowed'] = True
    return result


def main(argv=None):
    parser = argparse.ArgumentParser(description='Deterministic local Graphstead capture guard (stdlib only, no network).')
    parser.add_argument('--payload', default='-', help='JSON payload path, or - to read stdin')
    parser.add_argument('--existing-keys', help='local index file of existing idempotency keys')
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument('--fail-closed', dest='fail_closed', action='store_true', help='refuse any secret finding (default)')
    mode.add_argument('--flag-only', dest='fail_closed', action='store_false', help='report secret findings without refusing')
    parser.set_defaults(fail_closed=True)
    args = parser.parse_args(argv)

    try:
        if args.payload == '-':
            raw = sys.stdin.read()
        else:
            raw = Path(args.payload).read_text(encoding='utf-8')
        payload = json.loads(raw)
    except (OSError, UnicodeError, json.JSONDecodeError) as error:
        result = {
            'status': 'input_error',
            'allowed': False,
            'errors': [error.__class__.__name__],
            'jev': {'optional': True, 'enabled': False, 'executed': False, 'network_used': False},
        }
        print(json.dumps(result, ensure_ascii=False, sort_keys=True))
        return 5

    try:
        existing_keys = load_existing_keys(args.existing_keys) if args.existing_keys else set()
    except (OSError, UnicodeError) as error:
        result = {
            'status': 'input_error',
            'allowed': False,
            'errors': ['existing_keys:' + error.__class__.__name__],
            'jev': {'optional': True, 'enabled': False, 'executed': False, 'network_used': False},
        }
        print(json.dumps(result, ensure_ascii=False, sort_keys=True))
        return 5

    result = evaluate_capture(payload, existing_keys=existing_keys, fail_closed=args.fail_closed)
    print(json.dumps(result, ensure_ascii=False, sort_keys=True))
    return {
        'ok': 0,
        'secret_flagged': 0,
        'secret_rejected': 2,
        'duplicate': 4,
        'invalid': 3,
        'input_error': 5,
    }.get(result['status'], 5)


if __name__ == '__main__':
    raise SystemExit(main())
