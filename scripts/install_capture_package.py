#!/usr/bin/env python3
"""Offline Graphstead capture package installer and validator.

Pure Python standard library only. This script performs no network or socket
operations, prints no secret values, and never writes outside --target-home.
Dry-run preview is the default; every write requires an explicit --apply.
"""
import argparse
import copy
import hashlib
import ipaddress
import json
import math
import os
import re
import signal
import stat
import sys
import tempfile
import threading
import tomllib
from pathlib import Path

CAPTURE_ALLOWLIST = ['list_notes', 'search', 'read', 'backlinks', 'links']
OWNED_PERMISSIONS = ['mcp__graphstead__' + tool for tool in CAPTURE_ALLOWLIST]
DEFAULT_TOKEN_ENV = 'GRAPHSTEAD_MCP_TOKEN'
ENV_NAME_RE = re.compile(r'^[A-Z_][A-Z0-9_]{0,127}$')
HEX_RE = re.compile(r'^[0-9a-f]{64}$')
HOST_RE = re.compile(r'^[A-Za-z0-9](?:[A-Za-z0-9.-]*[A-Za-z0-9])?$')
CODEX_BLOCK_START = '# >>> graphstead-managed start >>>'
CODEX_BLOCK_END = '# <<< graphstead-managed end <<<'
MANIFEST_REL = '.graphstead/manifest.json'
INDEX_REL = '.graphstead/capture-keys.txt'
CLIENT_ROOTS = {'claude': '.claude', 'codex': '.codex', 'gemini': '.gemini'}
DARWIN_ROOT_ALIASES = {
    '/etc': '/private/etc',
    '/tmp': '/private/tmp',
    '/var': '/private/var',
}
SKILL_SOURCE = Path(__file__).resolve().parent.parent / 'docs' / 'capture-skill' / 'SKILL.md'
GUARD_SOURCE = Path(__file__).resolve().parent / 'capture_guard.py'


class InstallerError(Exception):
    def __init__(self, message, code=2, rollback_complete=None, rollback_errors=None):
        super().__init__(message)
        self.code = code
        self.rollback_complete = rollback_complete
        self.rollback_errors = list(rollback_errors) if rollback_errors is not None else None


class IndexConflictError(InstallerError):
    pass


class SigintGuard:
    __slots__ = ('installed', 'previous', 'pending')

    def __init__(self):
        self.installed = False
        self.previous = None
        self.pending = False

    def __enter__(self):
        if threading.current_thread() is not threading.main_thread():
            return self
        try:
            self.previous = signal.getsignal(signal.SIGINT)

            def handler(signum, frame):
                self.pending = True

            signal.signal(signal.SIGINT, handler)
            self.installed = True
        except (ValueError, OSError):
            self.installed = False
        return self

    def check(self):
        if self.installed and self.pending:
            self.pending = False
            raise KeyboardInterrupt

    def __exit__(self, exc_type, exc, traceback):
        if self.installed:
            try:
                signal.signal(signal.SIGINT, self.previous)
            except (ValueError, OSError):
                pass
        return False


class SafeArgumentParser(argparse.ArgumentParser):
    def error(self, message):
        if 'unrecognized arguments' in message:
            message = 'unrecognized or unsupported command-line arguments'
        super().error(message)


class FileSnapshot:
    __slots__ = ('path', 'relative', 'exists', 'raw', 'text', 'mode', 'nlink')

    def __init__(self, path, relative, exists, raw, text, mode, nlink):
        self.path = path
        self.relative = relative
        self.exists = exists
        self.raw = raw
        self.text = text
        self.mode = mode
        self.nlink = nlink


def _sha256(data):
    return hashlib.sha256(data).hexdigest()


def _validate_authority(authority, path):
    if not authority or any(ch in authority for ch in ('@', '%', '\\')):
        raise InstallerError('base URL must not contain credentials, escapes, or invalid authority bytes')
    if '\\' in path or '?' in path or '#' in path:
        raise InstallerError('base URL must not contain backslashes, query strings, or fragments')
    if path and not path.startswith('/'):
        raise InstallerError('base URL path must be absolute')
    port = None
    if authority.startswith('['):
        end = authority.find(']')
        if end < 0:
            raise InstallerError('base URL has an invalid IPv6 authority')
        host = authority[1:end]
        try:
            address = ipaddress.IPv6Address(host)
        except ValueError as error:
            raise InstallerError('base URL bracketed host must be a valid IPv6 literal') from error
        remainder = authority[end + 1:]
        if remainder:
            if not remainder.startswith(':'):
                raise InstallerError('base URL has an invalid authority suffix')
            port = remainder[1:]
        loopback = address.is_loopback
    else:
        host = authority
        if ':' in authority:
            if authority.count(':') != 1:
                raise InstallerError('base URL has an invalid host or port')
            host, port = authority.split(':', 1)
        if not host or not HOST_RE.fullmatch(host):
            raise InstallerError('base URL has an invalid hostname')
        loopback = host.lower() in {'localhost', '127.0.0.1'}
    if port is not None:
        if not port.isdigit() or not 1 <= int(port) <= 65535:
            raise InstallerError('base URL has an invalid port')
    return loopback


def validate_base_url(value, allow_loopback_http=False):
    if not isinstance(value, str) or not value:
        raise InstallerError('--base-url is required for installation')
    if len(value) > 2048 or any(ord(ch) < 33 or ord(ch) > 126 for ch in value):
        raise InstallerError('base URL contains whitespace, control, or non-ASCII characters')
    scheme, separator, rest = value.partition('://')
    scheme = scheme.lower()
    if not separator or scheme not in ('https', 'http'):
        raise InstallerError('base URL must use https')
    if scheme == 'http' and not allow_loopback_http:
        raise InstallerError('non-HTTPS base URL is rejected; pass --allow-loopback-http only for loopback testing')
    authority, slash, path = rest.partition('/')
    path = slash + path
    loopback = _validate_authority(authority, path)
    if scheme == 'http' and not loopback:
        raise InstallerError('HTTP is allowed only for loopback hosts with --allow-loopback-http')
    return value


def validate_token_env(value):
    if not isinstance(value, str) or not ENV_NAME_RE.fullmatch(value):
        raise InstallerError('--token-env must be an uppercase environment variable name, never a raw token')
    return value


def _is_allowed_root_alias(path):
    if sys.platform != 'darwin':
        return False
    expected = DARWIN_ROOT_ALIASES.get(str(path))
    if expected is None:
        return False
    try:
        resolved = os.path.realpath(path)
    except OSError:
        return False
    return resolved.rstrip('/') == expected.rstrip('/')


def _resolve_home(raw_home):
    raw_path = Path.home() if raw_home is None else Path(raw_home)
    if any(part == '..' for part in raw_path.parts):
        raise InstallerError('refusing target home containing path traversal', 3)
    if not raw_path.is_absolute():
        raw_path = Path.cwd() / raw_path
    parts = raw_path.parts
    current = Path(parts[0])
    for part in parts[1:]:
        current = current / part
        try:
            info = os.lstat(current)
        except FileNotFoundError:
            continue
        except OSError as error:
            raise InstallerError('cannot inspect target home path', 3) from error
        if not stat.S_ISLNK(info.st_mode):
            continue
        if current == raw_path:
            raise InstallerError('target home must not be a symlink', 3)
        if not _is_allowed_root_alias(current):
            raise InstallerError('refusing target home with symlink ancestor', 3)
    try:
        info = os.lstat(raw_path)
    except OSError as error:
        raise InstallerError('target home does not exist or is unreadable', 3) from error
    if stat.S_ISLNK(info.st_mode):
        raise InstallerError('target home must not be a symlink', 3)
    if not stat.S_ISDIR(info.st_mode):
        raise InstallerError('--target-home must be an existing directory', 3)
    try:
        return raw_path.resolve(strict=True)
    except OSError as error:
        raise InstallerError('target home does not exist or is unreadable', 3) from error


def _safe_target(home, relative):
    relative_path = Path(relative)
    if relative_path.is_absolute() or any(part in ('', '.', '..') for part in relative_path.parts):
        raise InstallerError('refusing unsafe target path: ' + str(relative), 3)
    current = home
    parts = relative_path.parts
    for index, part in enumerate(parts):
        current = current / part
        try:
            info = os.lstat(current)
        except FileNotFoundError:
            continue
        except OSError as error:
            raise InstallerError('cannot inspect target path: ' + relative, 3) from error
        if stat.S_ISLNK(info.st_mode):
            raise InstallerError('refusing symlink target path: ' + relative, 3)
        if index < len(parts) - 1 and not stat.S_ISDIR(info.st_mode):
            raise InstallerError('target parent is not a directory: ' + relative, 3)
        if index == len(parts) - 1 and not stat.S_ISREG(info.st_mode):
            raise InstallerError('target path is not a regular file: ' + relative, 3)
    try:
        current.resolve(strict=False).relative_to(home)
    except ValueError as error:
        raise InstallerError('refusing path traversal outside target home: ' + relative, 3) from error
    return current


def _snapshot(home, relative):
    path = _safe_target(home, relative)
    try:
        info = os.lstat(path)
    except FileNotFoundError:
        return FileSnapshot(path, relative, False, None, None, None, None)
    except OSError as error:
        raise InstallerError('cannot inspect target file: ' + relative, 3) from error
    try:
        raw = path.read_bytes()
    except OSError as error:
        raise InstallerError('cannot read target file: ' + relative, 3) from error
    try:
        text = raw.decode('utf-8')
    except UnicodeDecodeError as error:
        raise InstallerError('target file is not valid UTF-8: ' + relative) from error
    return FileSnapshot(path, relative, True, raw, text, stat.S_IMODE(info.st_mode), info.st_nlink)


def _json_text(data):
    return (json.dumps(data, ensure_ascii=False, allow_nan=False, indent=2) + '\n').encode('utf-8')


def _manifest_text(data):
    return (
        json.dumps(data, ensure_ascii=False, allow_nan=False, indent=2, sort_keys=True) + '\n'
    ).encode('utf-8')


def _reject_json_constant(value):
    raise ValueError('nonstandard JSON constant')


def _parse_json_float(value):
    number = float(value)
    if not math.isfinite(number):
        raise ValueError('non-finite JSON number')
    return number


def _reject_duplicate_keys(pairs):
    result = {}
    for key, value in pairs:
        if key in result:
            raise ValueError('duplicate JSON object key')
        result[key] = value
    return result


def _strict_json_loads(text):
    return json.loads(
        text,
        parse_constant=_reject_json_constant,
        parse_float=_parse_json_float,
        object_pairs_hook=_reject_duplicate_keys,
    )


def _parse_json_snapshot(snapshot, relative, label):
    if not snapshot.exists:
        return None
    try:
        data = _strict_json_loads(snapshot.text)
    except (json.JSONDecodeError, ValueError) as error:
        raise InstallerError('malformed existing ' + label + ' JSON in ' + relative) from error
    if not isinstance(data, dict):
        raise InstallerError('existing ' + label + ' JSON must be an object: ' + relative)
    return data


def _list_of_strings(container, field, relative):
    if field not in container:
        return []
    value = container[field]
    if not isinstance(value, list) or any(not isinstance(item, str) for item in value):
        raise InstallerError('existing ' + field + ' must be a list of strings in ' + relative)
    return value


def _change(action, kind, snapshot, content=None, mode=None):
    return {
        'action': action,
        'kind': kind,
        'path': str(snapshot.path),
        'mode': mode,
        '_content': content,
        '_relative': snapshot.relative,
        '_snapshot': snapshot,
    }


def _plan_from_snapshot(snapshot, kind, content, mode='0600'):
    if not snapshot.exists:
        return _change('create', kind, snapshot, content, mode)
    if snapshot.raw == content:
        return _change('unchanged', kind, snapshot, None, mode)
    return _change('update', kind, snapshot, content, mode)


def _plan_json_uninstall_result(snapshot, kind, data, file_preexisted):
    if not data and not file_preexisted:
        return _change('remove', kind, snapshot)
    return _plan_from_snapshot(snapshot, kind, _json_text(data))


def _require_private_snapshot(snapshot, label):
    if snapshot.nlink != 1:
        raise InstallerError(label + ' must not be multiply linked')
    if snapshot.mode != 0o600:
        raise InstallerError(label + ' must have mode 0600')


def _validate_manifest_claude_entry(entry):
    if not isinstance(entry, dict) or set(entry) != {'type', 'url', 'headers'}:
        raise InstallerError('malformed Graphstead manifest: invalid Claude MCP entry')
    headers = entry.get('headers')
    if entry.get('type') != 'http' or not isinstance(entry.get('url'), str):
        raise InstallerError('malformed Graphstead manifest: invalid Claude MCP entry')
    if not isinstance(headers, dict) or set(headers) != {'Authorization'}:
        raise InstallerError('malformed Graphstead manifest: invalid Claude MCP headers')
    if not isinstance(headers.get('Authorization'), str):
        raise InstallerError('malformed Graphstead manifest: invalid Claude MCP headers')


def _validate_manifest_gemini_entry(entry):
    expected = {'httpUrl', 'headers', 'includeTools', 'trust', 'timeout'}
    if not isinstance(entry, dict) or set(entry) != expected:
        raise InstallerError('malformed Graphstead manifest: invalid Gemini MCP entry')
    headers = entry.get('headers')
    if not isinstance(entry.get('httpUrl'), str) or not isinstance(headers, dict):
        raise InstallerError('malformed Graphstead manifest: invalid Gemini MCP entry')
    if set(headers) != {'Authorization'} or not isinstance(headers.get('Authorization'), str):
        raise InstallerError('malformed Graphstead manifest: invalid Gemini MCP headers')
    if entry.get('includeTools') != CAPTURE_ALLOWLIST or not isinstance(entry.get('trust'), bool):
        raise InstallerError('malformed Graphstead manifest: invalid Gemini MCP allowlist')
    if not isinstance(entry.get('timeout'), int):
        raise InstallerError('malformed Graphstead manifest: invalid Gemini MCP timeout')


def _validate_manifest_hashes(record):
    for key in ('skill_sha256', 'guard_sha256'):
        value = record.get(key)
        if not isinstance(value, str) or not HEX_RE.fullmatch(value):
            raise InstallerError('malformed Graphstead manifest: invalid file ownership hash')


def _validate_manifest_preexisting(record, expected_keys):
    preexisting = record.get('preexisting')
    if not isinstance(preexisting, dict) or set(preexisting) != expected_keys:
        raise InstallerError('malformed Graphstead manifest: invalid pre-existing state record')
    for key in expected_keys:
        if type(preexisting[key]) is not bool:
            raise InstallerError('malformed Graphstead manifest: invalid pre-existing state record')


def _parse_codex_block(block, label):
    if not isinstance(block, str) or block.count(CODEX_BLOCK_START) != 1 or block.count(CODEX_BLOCK_END) != 1:
        raise InstallerError(label)
    if not block.startswith(CODEX_BLOCK_START) or not block.endswith(CODEX_BLOCK_END):
        raise InstallerError(label)
    try:
        data = tomllib.loads(block)
    except (tomllib.TOMLDecodeError, ValueError) as error:
        raise InstallerError(label) from error
    servers = data.get('mcp_servers')
    if not isinstance(servers, dict) or not isinstance(servers.get('graphstead'), dict):
        raise InstallerError(label)
    entry = servers['graphstead']
    expected = {'url', 'bearer_token_env_var', 'enabled_tools', 'startup_timeout_sec', 'tool_timeout_sec'}
    if set(entry) != expected or entry.get('enabled_tools') != CAPTURE_ALLOWLIST:
        raise InstallerError(label)
    if not isinstance(entry.get('url'), str) or not isinstance(entry.get('bearer_token_env_var'), str):
        raise InstallerError(label)
    if not ENV_NAME_RE.fullmatch(entry['bearer_token_env_var']):
        raise InstallerError(label)
    if not isinstance(entry.get('startup_timeout_sec'), int) or not isinstance(entry.get('tool_timeout_sec'), int):
        raise InstallerError(label)
    return entry


def _validate_manifest(data):
    if not isinstance(data, dict) or set(data) != {'version', 'clients'}:
        raise InstallerError('malformed Graphstead manifest: unsupported root schema')
    if type(data.get('version')) is not int or data.get('version') != 1:
        raise InstallerError('malformed Graphstead manifest: unsupported root schema')
    clients = data.get('clients')
    if not isinstance(clients, dict):
        raise InstallerError('malformed Graphstead manifest: clients must be an object')
    for client, record in clients.items():
        if client not in CLIENT_ROOTS or not isinstance(record, dict):
            raise InstallerError('malformed Graphstead manifest: invalid client record')
        if client == 'claude':
            expected = {
                'mcp_entry',
                'owned_enabled_mcpjson_servers',
                'owned_permissions_allow',
                'preexisting',
                'skill_sha256',
                'guard_sha256',
            }
            if set(record) != expected:
                raise InstallerError('malformed Graphstead manifest: invalid Claude record')
            _validate_manifest_claude_entry(record['mcp_entry'])
            if record['owned_enabled_mcpjson_servers'] != ['graphstead']:
                raise InstallerError('malformed Graphstead manifest: invalid Claude enablement ownership')
            if record['owned_permissions_allow'] != OWNED_PERMISSIONS:
                raise InstallerError('malformed Graphstead manifest: invalid Claude permission ownership')
            _validate_manifest_preexisting(record, {
                'mcp_config_file',
                'mcp_servers',
                'settings_file',
                'enabled_mcpjson_servers',
                'permissions',
                'permissions_allow',
            })
            _validate_manifest_hashes(record)
        elif client == 'gemini':
            if set(record) != {'mcp_entry', 'preexisting', 'skill_sha256', 'guard_sha256'}:
                raise InstallerError('malformed Graphstead manifest: invalid Gemini record')
            _validate_manifest_gemini_entry(record['mcp_entry'])
            _validate_manifest_preexisting(record, {'settings_file', 'mcp_servers'})
            _validate_manifest_hashes(record)
        else:
            expected = {
                'managed_block',
                'config_preexisted',
                'added_leading_newline',
                'skill_sha256',
                'guard_sha256',
            }
            if set(record) != expected:
                raise InstallerError('malformed Graphstead manifest: invalid Codex record')
            _parse_codex_block(
                record['managed_block'],
                'malformed Graphstead manifest: invalid Codex managed block',
            )
            if type(record['config_preexisted']) is not bool or type(record['added_leading_newline']) is not bool:
                raise InstallerError('malformed Graphstead manifest: invalid Codex metadata')
            _validate_manifest_hashes(record)


def _load_manifest(home):
    snapshot = _snapshot(home, MANIFEST_REL)
    if not snapshot.exists:
        return snapshot, {'version': 1, 'clients': {}}
    _require_private_snapshot(snapshot, 'existing Graphstead manifest')
    try:
        data = _strict_json_loads(snapshot.text)
    except (json.JSONDecodeError, ValueError) as error:
        raise InstallerError('malformed Graphstead manifest JSON') from error
    _validate_manifest(data)
    return snapshot, data


def _plan_manifest_uninstall(snapshot, manifest_data):
    if not manifest_data['clients']:
        if snapshot.exists:
            return _change('remove', 'manifest', snapshot)
        return _change('unchanged', 'manifest', snapshot)
    return _plan_from_snapshot(snapshot, 'manifest', _manifest_text(manifest_data))


def _plan_index(home, creating):
    snapshot = _snapshot(home, INDEX_REL)
    if snapshot.exists:
        _require_private_snapshot(snapshot, 'existing duplicate-key index')
        return _change('preserve', 'index', snapshot, None, '0600')
    if creating:
        return _change('create', 'index', snapshot, b'', '0600')
    return _change('unchanged', 'index', snapshot, None, '0600')


def _claude_entry(base_url, token_env):
    return {
        'type': 'http',
        'url': base_url,
        'headers': {'Authorization': 'Bearer ${' + token_env + '}'},
    }


def _gemini_entry(base_url, token_env):
    return {
        'httpUrl': base_url,
        'headers': {'Authorization': 'Bearer ${' + token_env + '}'},
        'includeTools': list(CAPTURE_ALLOWLIST),
        'trust': False,
        'timeout': 30000,
    }


def _toml_quote(value):
    return '"' + value.replace('\\', '\\\\').replace('"', '\\"') + '"'


def _codex_block(base_url, token_env):
    tools = ', '.join(_toml_quote(tool) for tool in CAPTURE_ALLOWLIST)
    return '\n'.join([
        CODEX_BLOCK_START,
        '[mcp_servers.graphstead]',
        'url = ' + _toml_quote(base_url),
        'bearer_token_env_var = ' + _toml_quote(token_env),
        'enabled_tools = [' + tools + ']',
        'startup_timeout_sec = 10',
        'tool_timeout_sec = 30',
        CODEX_BLOCK_END,
    ])


def _parse_toml_existing(text, relative):
    if not text.strip():
        return {}
    try:
        return tomllib.loads(text)
    except (tomllib.TOMLDecodeError, ValueError) as error:
        raise InstallerError('malformed existing Codex TOML in ' + relative) from error


def _parse_toml_updated(text, relative):
    if not text.strip():
        return {}
    try:
        return tomllib.loads(text)
    except (tomllib.TOMLDecodeError, ValueError) as error:
        raise InstallerError('unsupported existing Codex config layout in ' + relative) from error


def _codex_servers(data, relative):
    servers = data.get('mcp_servers')
    if servers is None:
        return {}
    if not isinstance(servers, dict):
        raise InstallerError('existing mcp_servers must be a table in ' + relative)
    return servers


def _codex_block_span(text, relative):
    starts = text.count(CODEX_BLOCK_START)
    ends = text.count(CODEX_BLOCK_END)
    if starts == 0 and ends == 0:
        return None
    if starts != 1 or ends != 1:
        raise InstallerError('conflicting managed markers in ' + relative)
    start = text.index(CODEX_BLOCK_START)
    end = text.index(CODEX_BLOCK_END)
    if end < start:
        raise InstallerError('conflicting managed markers in ' + relative)
    return start, end + len(CODEX_BLOCK_END)


def _non_graphstead_settings(data):
    result = copy.deepcopy(data)
    servers = result.get('mcp_servers')
    if isinstance(servers, dict):
        servers.pop('graphstead', None)
        if not servers:
            result.pop('mcp_servers', None)
    return result


def _plan_claude_install(home, record, base_url, token_env):
    changes = []
    mcp_rel = '.claude.json'
    mcp_snapshot = _snapshot(home, mcp_rel)
    if record is not None and not mcp_snapshot.exists:
        raise InstallerError('managed Claude MCP config is missing: ' + mcp_rel)
    data = _parse_json_snapshot(mcp_snapshot, mcp_rel, 'Claude MCP')
    data = {} if data is None else data
    mcp_servers_preexisted = 'mcpServers' in data
    servers = data.get('mcpServers')
    if not mcp_servers_preexisted:
        servers = {}
        data['mcpServers'] = servers
    if not isinstance(servers, dict):
        raise InstallerError('existing mcpServers must be an object in ' + mcp_rel)
    if 'graphstead' in servers:
        if record is None:
            raise InstallerError('refusing to replace unowned graphstead entry in ' + mcp_rel)
        if servers['graphstead'] != record['mcp_entry']:
            raise InstallerError('locally modified graphstead entry in ' + mcp_rel)
    elif record is not None:
        raise InstallerError('managed graphstead entry is missing in ' + mcp_rel)
    desired = _claude_entry(base_url, token_env)
    servers['graphstead'] = desired
    changes.append(_plan_from_snapshot(mcp_snapshot, 'mcp_config', _json_text(data)))

    settings_rel = '.claude/settings.json'
    settings_snapshot = _snapshot(home, settings_rel)
    if record is not None and not settings_snapshot.exists:
        raise InstallerError('managed Claude settings are missing: ' + settings_rel)
    settings = _parse_json_snapshot(settings_snapshot, settings_rel, 'Claude settings')
    settings = {} if settings is None else settings
    enabled_preexisted = 'enabledMcpjsonServers' in settings
    permissions_preexisted = 'permissions' in settings
    enabled = _list_of_strings(settings, 'enabledMcpjsonServers', settings_rel)
    permissions = settings.get('permissions')
    if 'permissions' in settings and not isinstance(permissions, dict):
        raise InstallerError('existing permissions must be an object in ' + settings_rel)
    allow_preexisted = isinstance(permissions, dict) and 'allow' in permissions
    allow = _list_of_strings(permissions, 'allow', settings_rel) if isinstance(permissions, dict) else []
    if record is None:
        if 'graphstead' in enabled:
            raise InstallerError('conflicting pre-existing Graphstead enablement in ' + settings_rel)
        for item in allow:
            if item.startswith('mcp__graphstead__'):
                raise InstallerError('conflicting pre-existing Graphstead permission grant in ' + settings_rel)
        enabled.append('graphstead')
        settings['enabledMcpjsonServers'] = enabled
        for entry in OWNED_PERMISSIONS:
            allow.append(entry)
    else:
        if enabled.count('graphstead') != 1:
            raise InstallerError('locally modified or duplicated Graphstead enablement in ' + settings_rel)
        owned_allow = record['owned_permissions_allow']
        for entry in owned_allow:
            count = allow.count(entry)
            if count == 0:
                raise InstallerError('locally revoked Graphstead permission grant in ' + settings_rel)
            if count != 1:
                raise InstallerError('duplicated Graphstead permission grant in ' + settings_rel)
        owned_set = set(owned_allow)
        for item in allow:
            if item.startswith('mcp__graphstead__') and item not in owned_set:
                raise InstallerError('conflicting pre-existing Graphstead permission grant in ' + settings_rel)
    if permissions is None:
        permissions = {}
        settings['permissions'] = permissions
    permissions['allow'] = allow
    changes.append(_plan_from_snapshot(settings_snapshot, 'client_settings', _json_text(settings)))
    if record is not None:
        preexisting = record['preexisting']
    else:
        preexisting = {
            'mcp_config_file': mcp_snapshot.exists,
            'mcp_servers': mcp_servers_preexisted,
            'settings_file': settings_snapshot.exists,
            'enabled_mcpjson_servers': enabled_preexisted,
            'permissions': permissions_preexisted,
            'permissions_allow': allow_preexisted,
        }
    fields = {
        'mcp_entry': desired,
        'owned_enabled_mcpjson_servers': ['graphstead'],
        'owned_permissions_allow': list(OWNED_PERMISSIONS),
        'preexisting': preexisting,
    }
    return changes, fields


def _plan_gemini_install(home, record, base_url, token_env):
    settings_rel = '.gemini/settings.json'
    snapshot = _snapshot(home, settings_rel)
    if record is not None and not snapshot.exists:
        raise InstallerError('managed Gemini CLI settings are missing: ' + settings_rel)
    data = _parse_json_snapshot(snapshot, settings_rel, 'Gemini CLI settings')
    data = {} if data is None else data
    mcp_servers_preexisted = 'mcpServers' in data
    servers = data.get('mcpServers')
    if not mcp_servers_preexisted:
        servers = {}
        data['mcpServers'] = servers
    if not isinstance(servers, dict):
        raise InstallerError('existing mcpServers must be an object in ' + settings_rel)
    if 'graphstead' in servers:
        if record is None:
            raise InstallerError('refusing to replace unowned graphstead entry in ' + settings_rel)
        if servers['graphstead'] != record['mcp_entry']:
            raise InstallerError('locally modified graphstead entry in ' + settings_rel)
    elif record is not None:
        raise InstallerError('managed graphstead entry is missing in ' + settings_rel)
    desired = _gemini_entry(base_url, token_env)
    servers['graphstead'] = desired
    change = _plan_from_snapshot(snapshot, 'mcp_config', _json_text(data))
    if record is not None:
        preexisting = record['preexisting']
    else:
        preexisting = {
            'settings_file': snapshot.exists,
            'mcp_servers': mcp_servers_preexisted,
        }
    return [change], {'mcp_entry': desired, 'preexisting': preexisting}


def _plan_codex_install(home, record, base_url, token_env):
    config_rel = '.codex/config.toml'
    snapshot = _snapshot(home, config_rel)
    text = snapshot.text or ''
    parsed = _parse_toml_existing(text, config_rel)
    servers = _codex_servers(parsed, config_rel)
    span = _codex_block_span(text, config_rel)
    desired_block = _codex_block(base_url, token_env)
    desired_entry = _parse_codex_block(desired_block, 'invalid generated Codex block')
    before_non = _non_graphstead_settings(parsed)
    if span is not None:
        if record is None:
            raise InstallerError('refusing to replace unowned graphstead Codex block in ' + config_rel)
        start, end = span
        if text[start:end] != record['managed_block']:
            raise InstallerError('locally modified managed graphstead Codex block in ' + config_rel)
        stored_entry = _parse_codex_block(record['managed_block'], 'invalid managed Codex block')
        current_entry = servers.get('graphstead')
        if not isinstance(current_entry, dict) or current_entry != stored_entry:
            raise InstallerError('locally modified graphstead Codex entry in ' + config_rel)
        updated = text[:start] + desired_block + text[end:]
        after = _parse_toml_updated(updated, config_rel)
        after_servers = _codex_servers(after, config_rel)
        if _non_graphstead_settings(after) != before_non:
            raise InstallerError('refusing Codex TOML change that would alter unrelated settings in ' + config_rel)
        if after_servers.get('graphstead') != desired_entry:
            raise InstallerError('refusing Codex TOML change with conflicting Graphstead entry in ' + config_rel)
        metadata = {
            'managed_block': desired_block,
            'config_preexisted': record['config_preexisted'],
            'added_leading_newline': record['added_leading_newline'],
        }
    else:
        if record is not None:
            raise InstallerError('managed graphstead Codex block is missing in ' + config_rel)
        if 'graphstead' in servers:
            raise InstallerError('refusing to replace unowned graphstead Codex entry in ' + config_rel)
        added_leading_newline = bool(text) and not text.endswith('\n')
        prefix = text + '\n' if added_leading_newline else text
        updated = prefix + desired_block + '\n'
        after = _parse_toml_updated(updated, config_rel)
        after_servers = _codex_servers(after, config_rel)
        if _non_graphstead_settings(after) != before_non:
            raise InstallerError('refusing Codex TOML change that would alter unrelated settings in ' + config_rel)
        if after_servers.get('graphstead') != desired_entry:
            raise InstallerError('refusing Codex TOML change with conflicting Graphstead entry in ' + config_rel)
        metadata = {
            'managed_block': desired_block,
            'config_preexisted': snapshot.exists,
            'added_leading_newline': added_leading_newline,
        }
    return [_plan_from_snapshot(snapshot, 'mcp_config', updated.encode('utf-8'))], metadata


def _verify_owned_file(snapshot, record, hash_key):
    if snapshot.exists:
        if record is None:
            raise InstallerError('refusing to replace or remove unowned file: ' + snapshot.relative)
        if _sha256(snapshot.raw) != record[hash_key]:
            raise InstallerError('locally modified Graphstead file: ' + snapshot.relative)
    elif record is not None:
        raise InstallerError('managed Graphstead file is missing: ' + snapshot.relative)


def _skill_paths(client):
    root = CLIENT_ROOTS[client] + '/skills/graphstead-work-capture'
    return root + '/SKILL.md', root + '/scripts/capture_guard.py'


def _load_sources():
    try:
        skill = SKILL_SOURCE.read_text(encoding='utf-8')
        guard = GUARD_SOURCE.read_text(encoding='utf-8')
    except OSError as error:
        raise InstallerError('package source files are missing or unreadable', 3) from error
    return skill.encode('utf-8'), guard.encode('utf-8')


def _plan_skill_install(home, client, record, skill_bytes, guard_bytes):
    skill_rel, guard_rel = _skill_paths(client)
    changes = []
    for relative, kind, content, hash_key in (
        (skill_rel, 'skill', skill_bytes, 'skill_sha256'),
        (guard_rel, 'guard', guard_bytes, 'guard_sha256'),
    ):
        snapshot = _snapshot(home, relative)
        _verify_owned_file(snapshot, record, hash_key)
        changes.append(_plan_from_snapshot(snapshot, kind, content))
    return changes


def _plan_skill_uninstall(home, client, record):
    skill_rel, guard_rel = _skill_paths(client)
    changes = []
    for relative, kind, hash_key in (
        (skill_rel, 'skill', 'skill_sha256'),
        (guard_rel, 'guard', 'guard_sha256'),
    ):
        snapshot = _snapshot(home, relative)
        _verify_owned_file(snapshot, record, hash_key)
        if snapshot.exists:
            changes.append(_change('remove', kind, snapshot))
        else:
            changes.append(_change('unchanged', kind, snapshot))
    return changes


def _plan_claude_uninstall(home, record):
    changes = []
    mcp_rel = '.claude.json'
    mcp_snapshot = _snapshot(home, mcp_rel)
    if not mcp_snapshot.exists:
        if record is not None:
            raise InstallerError('managed Claude MCP config is missing: ' + mcp_rel)
        changes.append(_change('unchanged', 'mcp_config', mcp_snapshot))
    else:
        data = _parse_json_snapshot(mcp_snapshot, mcp_rel, 'Claude MCP')
        data = {} if data is None else data
        servers = data.get('mcpServers')
        if servers is not None and not isinstance(servers, dict):
            raise InstallerError('existing mcpServers must be an object in ' + mcp_rel)
        has_graphstead = isinstance(servers, dict) and 'graphstead' in servers
        if not has_graphstead:
            if record is not None:
                raise InstallerError('managed graphstead entry is missing in ' + mcp_rel)
            changes.append(_change('unchanged', 'mcp_config', mcp_snapshot))
        else:
            if record is None:
                raise InstallerError('refusing to remove unowned graphstead entry in ' + mcp_rel)
            if servers['graphstead'] != record['mcp_entry']:
                raise InstallerError('locally modified graphstead entry in ' + mcp_rel)
            del servers['graphstead']
            if not servers and not record['preexisting']['mcp_servers']:
                data.pop('mcpServers', None)
            changes.append(_plan_json_uninstall_result(
                mcp_snapshot,
                'mcp_config',
                data,
                record['preexisting']['mcp_config_file'],
            ))

    settings_rel = '.claude/settings.json'
    settings_snapshot = _snapshot(home, settings_rel)
    if not settings_snapshot.exists:
        if record is not None:
            raise InstallerError('managed Claude settings are missing: ' + settings_rel)
        changes.append(_change('unchanged', 'client_settings', settings_snapshot))
        return changes
    settings = _parse_json_snapshot(settings_snapshot, settings_rel, 'Claude settings')
    settings = {} if settings is None else settings
    enabled = _list_of_strings(settings, 'enabledMcpjsonServers', settings_rel)
    permissions = settings.get('permissions')
    if 'permissions' in settings and not isinstance(permissions, dict):
        raise InstallerError('existing permissions must be an object in ' + settings_rel)
    allow = _list_of_strings(permissions, 'allow', settings_rel) if isinstance(permissions, dict) else []
    if record is None:
        has_graphstead = 'graphstead' in enabled or any(item.startswith('mcp__graphstead__') for item in allow)
        if has_graphstead:
            raise InstallerError('refusing to remove unowned Graphstead settings in ' + settings_rel)
        changes.append(_change('unchanged', 'client_settings', settings_snapshot))
        return changes
    if enabled.count('graphstead') != 1:
        raise InstallerError('locally modified or duplicated Graphstead enablement in ' + settings_rel)
    owned_allow = record['owned_permissions_allow']
    for entry in owned_allow:
        count = allow.count(entry)
        if count == 0:
            raise InstallerError('locally revoked Graphstead permission grant in ' + settings_rel)
        if count != 1:
            raise InstallerError('duplicated Graphstead permission grant in ' + settings_rel)
    preexisting = record['preexisting']
    remaining_enabled = [item for item in enabled if item != 'graphstead']
    if remaining_enabled:
        settings['enabledMcpjsonServers'] = remaining_enabled
    elif preexisting['enabled_mcpjson_servers']:
        settings['enabledMcpjsonServers'] = []
    else:
        settings.pop('enabledMcpjsonServers', None)
    owned = set(owned_allow)
    remaining_allow = [item for item in allow if item not in owned]
    if remaining_allow:
        permissions['allow'] = remaining_allow
    elif preexisting['permissions_allow']:
        permissions['allow'] = []
    else:
        permissions.pop('allow', None)
    if not permissions and not preexisting['permissions']:
        settings.pop('permissions', None)
    changes.append(_plan_json_uninstall_result(
        settings_snapshot,
        'client_settings',
        settings,
        preexisting['settings_file'],
    ))
    return changes


def _plan_gemini_uninstall(home, record):
    settings_rel = '.gemini/settings.json'
    snapshot = _snapshot(home, settings_rel)
    if not snapshot.exists:
        if record is not None:
            raise InstallerError('managed Gemini CLI settings are missing: ' + settings_rel)
        return [_change('unchanged', 'mcp_config', snapshot)]
    data = _parse_json_snapshot(snapshot, settings_rel, 'Gemini CLI settings')
    data = {} if data is None else data
    servers = data.get('mcpServers')
    if servers is not None and not isinstance(servers, dict):
        raise InstallerError('existing mcpServers must be an object in ' + settings_rel)
    has_graphstead = isinstance(servers, dict) and 'graphstead' in servers
    if not has_graphstead:
        if record is not None:
            raise InstallerError('managed graphstead entry is missing in ' + settings_rel)
        return [_change('unchanged', 'mcp_config', snapshot)]
    if record is None:
        raise InstallerError('refusing to remove unowned graphstead entry in ' + settings_rel)
    if servers['graphstead'] != record['mcp_entry']:
        raise InstallerError('locally modified graphstead entry in ' + settings_rel)
    del servers['graphstead']
    if not servers and not record['preexisting']['mcp_servers']:
        data.pop('mcpServers', None)
    return [_plan_json_uninstall_result(
        snapshot,
        'mcp_config',
        data,
        record['preexisting']['settings_file'],
    )]


def _plan_codex_uninstall(home, record):
    config_rel = '.codex/config.toml'
    snapshot = _snapshot(home, config_rel)
    if not snapshot.exists:
        if record is not None:
            raise InstallerError('managed graphstead Codex config is missing in ' + config_rel)
        return [_change('unchanged', 'mcp_config', snapshot)]
    text = snapshot.text
    parsed = _parse_toml_existing(text, config_rel)
    servers = _codex_servers(parsed, config_rel)
    span = _codex_block_span(text, config_rel)
    if record is None:
        if span is not None or 'graphstead' in servers:
            raise InstallerError('refusing to remove unowned graphstead Codex entry in ' + config_rel)
        return [_change('unchanged', 'mcp_config', snapshot)]
    if span is None:
        raise InstallerError('managed graphstead Codex block is missing in ' + config_rel)
    start, end = span
    if text[start:end] != record['managed_block']:
        raise InstallerError('locally modified managed graphstead Codex block in ' + config_rel)
    stored_entry = _parse_codex_block(record['managed_block'], 'invalid managed Codex block')
    current_entry = servers.get('graphstead')
    if not isinstance(current_entry, dict) or current_entry != stored_entry:
        raise InstallerError('locally modified graphstead Codex entry in ' + config_rel)
    before_non = _non_graphstead_settings(parsed)
    following = text[end:]
    has_following_content = bool(following[1:].strip()) if following.startswith('\n') else bool(following.strip())
    remove_start = start
    if record['added_leading_newline'] and start > 0 and text[start - 1] == '\n' and not has_following_content:
        remove_start = start - 1
    remove_end = end + 1 if following.startswith('\n') else end
    updated = text[:remove_start] + text[remove_end:]
    after = _parse_toml_updated(updated, config_rel)
    after_servers = _codex_servers(after, config_rel)
    if _non_graphstead_settings(after) != before_non:
        raise InstallerError('refusing Codex TOML change that would alter unrelated settings in ' + config_rel)
    if 'graphstead' in after_servers:
        raise InstallerError('refusing Codex TOML change with conflicting Graphstead entry in ' + config_rel)
    if not record['config_preexisted'] and updated == '':
        return [_change('remove', 'mcp_config', snapshot)]
    return [_plan_from_snapshot(snapshot, 'mcp_config', updated.encode('utf-8'))]


def plan_install(home, client, base_url, token_env):
    skill_bytes, guard_bytes = _load_sources()
    manifest_snapshot, manifest_data = _load_manifest(home)
    record = manifest_data['clients'].get(client)
    changes = []
    if client == 'claude':
        config_changes, fields = _plan_claude_install(home, record, base_url, token_env)
    elif client == 'gemini':
        config_changes, fields = _plan_gemini_install(home, record, base_url, token_env)
    else:
        config_changes, fields = _plan_codex_install(home, record, base_url, token_env)
    changes.extend(config_changes)
    changes.extend(_plan_skill_install(home, client, record, skill_bytes, guard_bytes))
    new_record = dict(fields)
    new_record['skill_sha256'] = _sha256(skill_bytes)
    new_record['guard_sha256'] = _sha256(guard_bytes)
    updated_manifest = copy.deepcopy(manifest_data)
    updated_manifest['clients'][client] = new_record
    changes.append(_plan_from_snapshot(manifest_snapshot, 'manifest', _manifest_text(updated_manifest)))
    changes.append(_plan_index(home, creating=True))
    return changes


def plan_uninstall(home, client):
    manifest_snapshot, manifest_data = _load_manifest(home)
    record = manifest_data['clients'].get(client)
    changes = []
    if client == 'claude':
        changes.extend(_plan_claude_uninstall(home, record))
    elif client == 'gemini':
        changes.extend(_plan_gemini_uninstall(home, record))
    else:
        changes.extend(_plan_codex_uninstall(home, record))
    changes.extend(_plan_skill_uninstall(home, client, record))
    updated_manifest = copy.deepcopy(manifest_data)
    updated_manifest['clients'].pop(client, None)
    changes.append(_plan_manifest_uninstall(manifest_snapshot, updated_manifest))
    changes.append(_plan_index(home, creating=False))
    return changes


def _record_cleanup_error(errors, path, error):
    name = error if isinstance(error, str) else error.__class__.__name__
    errors.append(str(path) + ' (' + name + ')')


def _clear_cleanup_errors(errors, path):
    prefix = str(path) + ' ('
    errors[:] = [item for item in errors if not item.startswith(prefix)]


def _ensure_private_dirs(home, directory, created_dirs=None):
    relative = directory.relative_to(home)
    current = home
    for part in relative.parts:
        current = current / part
        try:
            info = os.lstat(current)
        except FileNotFoundError:
            if created_dirs is not None:
                created_dirs.append(current)
            try:
                os.mkdir(current, 0o700)
            except FileExistsError:
                if created_dirs is not None and current in created_dirs:
                    created_dirs.remove(current)
                info = os.lstat(current)
                if stat.S_ISLNK(info.st_mode) or not stat.S_ISDIR(info.st_mode):
                    raise InstallerError('unsafe directory during write: ' + str(relative), 3)
                continue
            except BaseException:
                if created_dirs is not None and current in created_dirs and not os.path.lexists(current):
                    created_dirs.remove(current)
                raise
            os.chmod(current, 0o700)
            continue
        if stat.S_ISLNK(info.st_mode) or not stat.S_ISDIR(info.st_mode):
            raise InstallerError('unsafe directory during write: ' + str(relative), 3)


def _stage_temp_file(home, path, content, created_dirs, cleanup_errors):
    _ensure_private_dirs(home, path.parent, created_dirs)
    descriptor, temporary = tempfile.mkstemp(prefix='.graphstead-tmp-', dir=str(path.parent))
    descriptor_open = True
    try:
        os.fchmod(descriptor, 0o600)
        handle = os.fdopen(descriptor, 'wb')
        descriptor_open = False
        with handle:
            handle.write(content)
            handle.flush()
            os.fsync(handle.fileno())
    except BaseException:
        if descriptor_open:
            try:
                os.close(descriptor)
            except BaseException:
                pass
        try:
            os.unlink(temporary)
        except FileNotFoundError:
            pass
        except BaseException as cleanup_error:
            _record_cleanup_error(cleanup_errors, temporary, cleanup_error)
        raise
    return temporary


def _restore_file(home, path, raw, mode, cleanup_errors):
    _ensure_private_dirs(home, path.parent)
    descriptor, temporary = tempfile.mkstemp(prefix='.graphstead-restore-', dir=str(path.parent))
    descriptor_open = True
    try:
        os.fchmod(descriptor, 0o600)
        handle = os.fdopen(descriptor, 'wb')
        descriptor_open = False
        with handle:
            handle.write(raw)
            handle.flush()
            os.fsync(handle.fileno())
            os.fchmod(handle.fileno(), mode)
        os.replace(temporary, path)
    except BaseException:
        if descriptor_open:
            try:
                os.close(descriptor)
            except BaseException:
                pass
        try:
            os.unlink(temporary)
        except FileNotFoundError:
            pass
        except BaseException as cleanup_error:
            _record_cleanup_error(cleanup_errors, temporary, cleanup_error)
        raise


def _remove_owned_index(path, intent, rollback_errors):
    if not isinstance(intent, dict) or not intent.get('created'):
        return False
    expected_inode = intent.get('inode')
    expected_device = intent.get('dev')
    for attempt in range(3):
        try:
            info = os.lstat(path)
        except FileNotFoundError:
            if rollback_errors is not None:
                _clear_cleanup_errors(rollback_errors, path)
            return True
        except KeyboardInterrupt:
            continue
        except BaseException as error:
            if rollback_errors is not None:
                _record_cleanup_error(rollback_errors, path, error)
            return False
        if (
            expected_inode is None
            or expected_inode != info.st_ino
            or (expected_device is not None and expected_device != info.st_dev)
            or stat.S_ISLNK(info.st_mode)
            or not stat.S_ISREG(info.st_mode)
        ):
            if rollback_errors is not None:
                reason = 'unverified index identity' if expected_inode is None else 'unexpected residual file'
                _record_cleanup_error(rollback_errors, path, reason)
            return False
        try:
            os.unlink(path)
        except FileNotFoundError:
            if rollback_errors is not None:
                _clear_cleanup_errors(rollback_errors, path)
            return True
        except KeyboardInterrupt:
            continue
        except BaseException as error:
            if rollback_errors is not None:
                _record_cleanup_error(rollback_errors, path, error)
            return False
        if rollback_errors is not None:
            _clear_cleanup_errors(rollback_errors, path)
        return True
    if rollback_errors is not None:
        _record_cleanup_error(rollback_errors, path, KeyboardInterrupt)
    return False


def _create_empty_index_exclusive(home, path, created_dirs=None, cleanup_errors=None, intent=None):
    _ensure_private_dirs(home, path.parent, created_dirs)
    flags = os.O_WRONLY | os.O_CREAT | os.O_EXCL
    try:
        descriptor = os.open(path, flags, 0o600)
    except FileExistsError as error:
        raise IndexConflictError('duplicate-key index appeared during apply; refusing to overwrite', 3) from error
    tracked = intent if intent is not None else {
        'action': 'create_index',
        'path': path,
        'created': False,
        'inode': None,
        'dev': None,
    }
    failure = None
    try:
        tracked['created'] = True
        try:
            info = os.fstat(descriptor)
        except BaseException:
            tracked['inode'] = None
            tracked['dev'] = None
            raise
        tracked['inode'] = info.st_ino
        tracked['dev'] = info.st_dev
        os.fchmod(descriptor, 0o600)
    except BaseException as error:
        failure = error
    finally:
        try:
            os.close(descriptor)
        except BaseException as close_error:
            if failure is None:
                failure = close_error
            elif cleanup_errors is not None:
                _record_cleanup_error(cleanup_errors, path, close_error)
    if failure is not None:
        _remove_owned_index(path, tracked, cleanup_errors)
        raise failure


def _parent_writable(path):
    flags = os.W_OK | os.X_OK
    try:
        return os.access(str(path.parent), flags, effective_ids=True)
    except (TypeError, NotImplementedError):
        return os.access(str(path.parent), flags)


def _rmdir_if_empty(path):
    try:
        os.rmdir(path)
    except OSError:
        pass


def _current_file_state(path):
    try:
        info = os.lstat(path)
    except FileNotFoundError:
        return False, None, None
    if stat.S_ISLNK(info.st_mode) or not stat.S_ISREG(info.st_mode):
        return True, None, None
    return True, Path(path).read_bytes(), stat.S_IMODE(info.st_mode)


def _undo_journal_entry(home, entry, rollback_errors):
    action = entry['action']
    path = entry['path']
    if action == 'create_index':
        _remove_owned_index(path, entry, rollback_errors)
        return
    for attempt in range(3):
        try:
            if action == 'create_file':
                try:
                    info = os.lstat(path)
                except FileNotFoundError:
                    _clear_cleanup_errors(rollback_errors, path)
                    return
                if stat.S_ISREG(info.st_mode) and Path(path).read_bytes() == entry['expected']:
                    os.unlink(path)
                    _clear_cleanup_errors(rollback_errors, path)
                    return
                _record_cleanup_error(rollback_errors, path, 'unexpected residual file')
                return
            snapshot = entry['snapshot']
            exists, raw, mode = _current_file_state(path)
            if exists and raw == snapshot.raw and mode == snapshot.mode:
                _clear_cleanup_errors(rollback_errors, path)
                return
            _restore_file(home, path, snapshot.raw, snapshot.mode, rollback_errors)
            _clear_cleanup_errors(rollback_errors, path)
            return
        except KeyboardInterrupt:
            continue
        except BaseException as error:
            _record_cleanup_error(rollback_errors, path, error)
            return
    _record_cleanup_error(rollback_errors, path, KeyboardInterrupt)


def _cleanup_unlink(path, rollback_errors):
    for attempt in range(3):
        try:
            os.unlink(path)
            _clear_cleanup_errors(rollback_errors, path)
            return
        except FileNotFoundError:
            _clear_cleanup_errors(rollback_errors, path)
            return
        except KeyboardInterrupt:
            continue
        except BaseException as error:
            _record_cleanup_error(rollback_errors, path, error)
            return
    _record_cleanup_error(rollback_errors, path, KeyboardInterrupt)


def _cleanup_rmdir(path, rollback_errors):
    for attempt in range(3):
        try:
            os.rmdir(path)
            _clear_cleanup_errors(rollback_errors, path)
            return
        except FileNotFoundError:
            _clear_cleanup_errors(rollback_errors, path)
            return
        except KeyboardInterrupt:
            continue
        except BaseException as error:
            _record_cleanup_error(rollback_errors, path, error)
            return
    _record_cleanup_error(rollback_errors, path, KeyboardInterrupt)


def _rollback_transaction(home, journal, staged, created_dirs, rollback_errors):
    for entry in reversed(journal):
        _undo_journal_entry(home, entry, rollback_errors)
    for temporary in list(staged.values()):
        _cleanup_unlink(temporary, rollback_errors)
    for directory in reversed(created_dirs):
        _cleanup_rmdir(directory, rollback_errors)


def apply_changes(home, client, changes):
    ordered = [change for change in changes if change['action'] in ('create', 'update', 'remove')]
    staged = {}
    created_dirs = []
    journal = []
    rollback_errors = []
    guard = SigintGuard()
    with guard:
        try:
            for index, change in enumerate(ordered):
                guard.check()
                action = change['action']
                relative = change['_relative']
                expected = change['_snapshot']
                path = _safe_target(home, relative)
                current = _snapshot(home, relative)
                if action == 'create':
                    if current.exists:
                        raise InstallerError('target appeared during apply; refusing to overwrite: ' + relative, 3)
                    if change['kind'] == 'index':
                        if not _parent_writable(path):
                            raise InstallerError('target parent directory is not writable: ' + relative, 3)
                    else:
                        staged[index] = _stage_temp_file(
                            home, path, change['_content'], created_dirs, rollback_errors,
                        )
                elif action == 'update':
                    if not current.exists or current.raw != expected.raw:
                        raise InstallerError('target changed during apply; refusing to overwrite: ' + relative, 3)
                    staged[index] = _stage_temp_file(
                        home, path, change['_content'], created_dirs, rollback_errors,
                    )
                elif action == 'remove':
                    if not current.exists or current.raw != expected.raw:
                        raise InstallerError('target changed during apply; refusing to remove: ' + relative, 3)
                    if not _parent_writable(path):
                        raise InstallerError('target parent directory is not writable: ' + relative, 3)
                guard.check()
            for index, change in enumerate(ordered):
                guard.check()
                action = change['action']
                path = _safe_target(home, change['_relative'])
                if action == 'create':
                    if change['kind'] == 'index':
                        intent = {
                            'action': 'create_index',
                            'path': path,
                            'created': False,
                            'inode': None,
                            'dev': None,
                        }
                        journal.append(intent)
                        _create_empty_index_exclusive(home, path, created_dirs, rollback_errors, intent)
                    else:
                        temporary = staged[index]
                        journal.append({'action': 'create_file', 'path': path, 'expected': change['_content']})
                        os.replace(temporary, path)
                        staged.pop(index)
                elif action == 'update':
                    temporary = staged[index]
                    journal.append({'action': 'update_file', 'path': path, 'snapshot': change['_snapshot']})
                    os.replace(temporary, path)
                    staged.pop(index)
                elif action == 'remove':
                    journal.append({'action': 'remove_file', 'path': path, 'snapshot': change['_snapshot']})
                    os.unlink(path)
                guard.check()
            guard.check()
        except BaseException as error:
            _rollback_transaction(home, journal, staged, created_dirs, rollback_errors)
            rollback_errors = list(dict.fromkeys(rollback_errors))
            rollback_complete = not rollback_errors
            if isinstance(error, KeyboardInterrupt):
                reason = 'interrupted'
                code = 130
            elif isinstance(error, InstallerError):
                reason = str(error)
                code = error.code
            else:
                reason = 'apply failed (' + error.__class__.__name__ + ')'
                code = 3
            if rollback_complete:
                message = reason + '; rollback complete'
            else:
                message = reason + '; rollback incomplete: ' + ', '.join(rollback_errors)
            raise InstallerError(message, code, rollback_complete, rollback_errors) from error
        if any(change['action'] == 'remove' for change in changes):
            skill_rel, guard_rel = _skill_paths(client)
            _rmdir_if_empty(home / Path(guard_rel).parent)
            _rmdir_if_empty(home / Path(skill_rel).parent)


def public_actions(changes):
    return [
        {key: value for key, value in change.items() if not key.startswith('_')}
        for change in changes
    ]


def build_parser():
    parser = SafeArgumentParser(
        allow_abbrev=False,
        description='Offline Graphstead capture package installer and validator (stdlib only, no network).',
    )
    parser.add_argument('--client', choices=sorted(CLIENT_ROOTS), required=True, help='target client package')
    parser.add_argument('--target-home', help='target home directory (defaults to the current user home)')
    parser.add_argument('--base-url', help='approved Graphstead MCP endpoint URL; HTTPS is required')
    parser.add_argument(
        '--allow-loopback-http',
        action='store_true',
        help='explicitly allow HTTP only for loopback endpoints during local testing',
    )
    parser.add_argument(
        '--token-env',
        default=DEFAULT_TOKEN_ENV,
        help='environment variable name holding the MCP token reference (never a raw token)',
    )
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument('--dry-run', dest='apply', action='store_false', help='preview actions without writes (default)')
    mode.add_argument('--apply', dest='apply', action='store_true', help='apply planned file actions')
    parser.set_defaults(apply=False)
    parser.add_argument('--uninstall', action='store_true', help='remove only Graphstead-owned entries and skill files')
    parser.add_argument('--json', action='store_true', help='print a machine-readable summary')
    return parser


def main(argv=None):
    args = build_parser().parse_args(argv)
    try:
        home = _resolve_home(args.target_home)
        if args.uninstall:
            changes = plan_uninstall(home, args.client)
        else:
            base_url = validate_base_url(args.base_url, args.allow_loopback_http)
            token_env = validate_token_env(args.token_env)
            changes = plan_install(home, args.client, base_url, token_env)
        if args.apply:
            apply_changes(home, args.client, changes)
        summary = {
            'ok': True,
            'operation': 'uninstall' if args.uninstall else 'install',
            'mode': 'apply' if args.apply else 'dry_run',
            'client': args.client,
            'target_home': str(home),
            'changed': sum(
                1 for change in changes if change['action'] in ('create', 'update', 'remove')
            ),
            'actions': public_actions(changes),
        }
    except InstallerError as error:
        message = str(error)
        if args.json:
            payload = {'ok': False, 'error': message, 'client': args.client}
            if error.rollback_complete is not None:
                payload['rollback_complete'] = error.rollback_complete
                payload['rollback_errors'] = list(error.rollback_errors or [])
            print(json.dumps(payload, sort_keys=True))
        else:
            print('error: ' + message, file=sys.stderr)
        return error.code
    except KeyboardInterrupt:
        message = 'interrupted'
        if args.json:
            print(json.dumps({'ok': False, 'error': message, 'client': args.client}, sort_keys=True))
        else:
            print('error: ' + message, file=sys.stderr)
        return 130
    except OSError as error:
        message = 'filesystem error: ' + error.__class__.__name__
        if args.json:
            print(json.dumps({'ok': False, 'error': message, 'client': args.client}, sort_keys=True))
        else:
            print('error: ' + message, file=sys.stderr)
        return 3
    if args.json:
        print(json.dumps(summary, ensure_ascii=False, sort_keys=True))
    else:
        print(summary['operation'] + ' ' + summary['client'] + ' (' + summary['mode'] + ')')
        for action in summary['actions']:
            print(action['action'] + ' ' + action['kind'] + ' ' + action['path'])
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
