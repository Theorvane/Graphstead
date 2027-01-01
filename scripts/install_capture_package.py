#!/usr/bin/env python3
"""Offline Graphstead capture package installer and validator.

Pure Python standard library only. This script performs no network or socket
operations, prints no secret values, and never writes outside --target-home.
Dry-run preview is the default; every write requires an explicit --apply.
"""
import argparse
import json
import os
import re
import stat
import sys
import tempfile
import tomllib
from pathlib import Path

CAPTURE_ALLOWLIST = ['list_notes', 'search', 'read', 'backlinks', 'links']
DEFAULT_TOKEN_ENV = 'GRAPHSTEAD_MCP_TOKEN'
ENV_NAME_RE = re.compile(r'^[A-Z_][A-Z0-9_]{0,127}$')
HOST_RE = re.compile(r'^[A-Za-z0-9](?:[A-Za-z0-9.-]*[A-Za-z0-9])?$')
CODEX_BLOCK_START = '# >>> graphstead-managed start >>>'
CODEX_BLOCK_END = '# <<< graphstead-managed end <<<'
SKILL_MARKER = 'name: graphstead-work-capture'
GUARD_MARKER = 'Deterministic local pre-capture guard for Graphstead work capture.'
CLIENT_ROOTS = {'claude': '.claude', 'codex': '.codex', 'gemini': '.gemini'}
SKILL_SOURCE = Path(__file__).resolve().parent.parent / 'docs' / 'capture-skill' / 'SKILL.md'
GUARD_SOURCE = Path(__file__).resolve().parent / 'capture_guard.py'


class InstallerError(Exception):
    def __init__(self, message, code=2):
        super().__init__(message)
        self.code = code


class SafeArgumentParser(argparse.ArgumentParser):
    def error(self, message):
        if 'unrecognized arguments' in message:
            message = 'unrecognized or unsupported command-line arguments'
        super().error(message)


def _validate_url(authority, path):
    if not authority or any(ch in authority for ch in ('@', '%', '\\')):
        raise InstallerError('base URL must not contain credentials, escapes, or invalid authority bytes')
    if '\\' in path or '?' in path or '#' in path:
        raise InstallerError('base URL must not contain backslashes, query strings, or fragments')
    if path and not path.startswith('/'):
        raise InstallerError('base URL path must be absolute')
    host = authority
    port = None
    if authority.startswith('['):
        end = authority.find(']')
        if end < 0:
            raise InstallerError('base URL has an invalid IPv6 authority')
        host = authority[1:end]
        remainder = authority[end + 1:]
        if remainder:
            if not remainder.startswith(':'):
                raise InstallerError('base URL has an invalid authority suffix')
            port = remainder[1:]
    elif ':' in authority:
        if authority.count(':') != 1:
            raise InstallerError('base URL has an invalid host or port')
        host, port = authority.split(':', 1)
    if not host or (':' not in host and not HOST_RE.fullmatch(host)):
        raise InstallerError('base URL has an invalid hostname')
    if ':' in host and host != '::1':
        raise InstallerError('base URL IPv6 host is not supported')
    if port is not None:
        if not port.isdigit() or not 1 <= int(port) <= 65535:
            raise InstallerError('base URL has an invalid port')
    return host.lower()


def validate_base_url(value, allow_loopback_http=False):
    if not isinstance(value, str) or not value:
        raise InstallerError('--base-url is required for installation')
    if len(value) > 2048 or any(ord(ch) <= 32 or ord(ch) == 127 for ch in value):
        raise InstallerError('base URL contains whitespace or control characters')
    scheme, separator, rest = value.partition('://')
    scheme = scheme.lower()
    if not separator or scheme not in ('https', 'http'):
        raise InstallerError('base URL must use https')
    if scheme == 'http' and not allow_loopback_http:
        raise InstallerError('non-HTTPS base URL is rejected; pass --allow-loopback-http only for loopback testing')
    authority, slash, path = rest.partition('/')
    path = slash + path
    host = _validate_url(authority, path)
    if scheme == 'http' and host not in {'localhost', '127.0.0.1', '::1'}:
        raise InstallerError('HTTP is allowed only for loopback hosts with --allow-loopback-http')
    return value


def validate_token_env(value):
    if not isinstance(value, str) or not ENV_NAME_RE.fullmatch(value):
        raise InstallerError('--token-env must be an uppercase environment variable name, never a raw token')
    return value


def _resolve_home(raw_home):
    if raw_home is None:
        raw_home = Path.home()
    try:
        home = Path(raw_home).resolve(strict=True)
    except OSError as error:
        raise InstallerError('target home does not exist or is unreadable: ' + error.__class__.__name__, 3) from error
    if not home.is_dir():
        raise InstallerError('--target-home must be an existing directory', 3)
    return home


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


def _read_existing(home, relative):
    path = _safe_target(home, relative)
    try:
        raw = path.read_bytes()
    except FileNotFoundError:
        return None, None
    except OSError as error:
        raise InstallerError('cannot read target file: ' + relative, 3) from error
    try:
        return raw, raw.decode('utf-8')
    except UnicodeDecodeError as error:
        raise InstallerError('target file is not valid UTF-8: ' + relative) from error


def _json_text(data):
    return (json.dumps(data, ensure_ascii=False, indent=2) + '\n').encode('utf-8')


def _change(action, kind, path, content=None, mode=None):
    return {
        'action': action,
        'kind': kind,
        'path': str(path),
        'mode': mode,
        '_content': content,
    }


def _plan_bytes_change(home, relative, kind, content, mode='0600'):
    path = _safe_target(home, relative)
    existing, _ = _read_existing(home, relative)
    if existing is None:
        return _change('create', kind, path, content, mode)
    if existing == content:
        return _change('unchanged', kind, path, None, mode)
    return _change('update', kind, path, content, mode)


def _plan_remove(home, relative, kind, marker=None):
    path = _safe_target(home, relative)
    existing, text = _read_existing(home, relative)
    if existing is None:
        return _change('unchanged', kind, path)
    if marker is not None and marker not in (text or ''):
        raise InstallerError('refusing to remove non-Graphstead file at ' + relative)
    return _change('remove', kind, path)


def _load_json_object(home, relative, label):
    existing, text = _read_existing(home, relative)
    if existing is None:
        return None, None
    try:
        data = json.loads(text)
    except json.JSONDecodeError as error:
        raise InstallerError('malformed existing ' + label + ' JSON in ' + relative) from error
    if not isinstance(data, dict):
        raise InstallerError('existing ' + label + ' JSON must be an object: ' + relative)
    return existing, data


def _list_of_strings(container, field, relative):
    if field not in container:
        return []
    value = container[field]
    if not isinstance(value, list) or any(not isinstance(item, str) for item in value):
        raise InstallerError('existing ' + field + ' must be a list of strings in ' + relative)
    return value


def _validate_claude_entry(existing, relative):
    expected = {'type', 'url', 'headers'}
    if not isinstance(existing, dict) or set(existing) != expected:
        raise InstallerError('conflicting non-managed graphstead MCP entry in ' + relative)
    headers = existing.get('headers')
    if not isinstance(headers, dict) or set(headers) != {'Authorization'}:
        raise InstallerError('conflicting non-managed graphstead MCP headers in ' + relative)
    if existing.get('type') != 'http' or not isinstance(existing.get('url'), str):
        raise InstallerError('conflicting non-managed graphstead MCP entry in ' + relative)
    if not isinstance(headers.get('Authorization'), str):
        raise InstallerError('conflicting non-managed graphstead MCP headers in ' + relative)


def _validate_gemini_entry(existing, relative):
    expected = {'httpUrl', 'headers', 'includeTools', 'trust', 'timeout'}
    if not isinstance(existing, dict) or set(existing) != expected:
        raise InstallerError('conflicting non-managed graphstead MCP entry in ' + relative)
    headers = existing.get('headers')
    if not isinstance(headers, dict) or set(headers) != {'Authorization'}:
        raise InstallerError('conflicting non-managed graphstead MCP headers in ' + relative)
    if not isinstance(existing.get('httpUrl'), str) or not isinstance(headers.get('Authorization'), str):
        raise InstallerError('conflicting non-managed graphstead MCP entry in ' + relative)
    if not isinstance(existing.get('includeTools'), list) or not isinstance(existing.get('trust'), bool):
        raise InstallerError('conflicting non-managed graphstead MCP entry in ' + relative)
    if not isinstance(existing.get('timeout'), int):
        raise InstallerError('conflicting non-managed graphstead MCP entry in ' + relative)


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


def _plan_claude_install(home, base_url, token_env):
    changes = []
    mcp_rel = '.claude.json'
    _, data = _load_json_object(home, mcp_rel, 'Claude MCP')
    data = {} if data is None else data
    servers = data.get('mcpServers')
    if servers is None:
        servers = {}
        data['mcpServers'] = servers
    if not isinstance(servers, dict):
        raise InstallerError('existing mcpServers must be an object in ' + mcp_rel)
    if 'graphstead' in servers:
        _validate_claude_entry(servers['graphstead'], mcp_rel)
    servers['graphstead'] = _claude_entry(base_url, token_env)
    changes.append(_plan_bytes_change(home, mcp_rel, 'mcp_config', _json_text(data)))

    settings_rel = '.claude/settings.json'
    _, settings = _load_json_object(home, settings_rel, 'Claude settings')
    settings = {} if settings is None else settings
    enabled = _list_of_strings(settings, 'enabledMcpjsonServers', settings_rel)
    if 'graphstead' not in enabled:
        enabled.append('graphstead')
    settings['enabledMcpjsonServers'] = enabled
    permissions = settings.get('permissions')
    if permissions is None:
        permissions = {}
        settings['permissions'] = permissions
    if not isinstance(permissions, dict):
        raise InstallerError('existing permissions must be an object in ' + settings_rel)
    allow = _list_of_strings(permissions, 'allow', settings_rel)
    for tool in CAPTURE_ALLOWLIST:
        entry = 'mcp__graphstead__' + tool
        if entry not in allow:
            allow.append(entry)
    permissions['allow'] = allow
    changes.append(_plan_bytes_change(home, settings_rel, 'client_settings', _json_text(settings)))
    return changes


def _plan_gemini_install(home, base_url, token_env):
    settings_rel = '.gemini/settings.json'
    _, data = _load_json_object(home, settings_rel, 'Gemini CLI settings')
    data = {} if data is None else data
    servers = data.get('mcpServers')
    if servers is None:
        servers = {}
        data['mcpServers'] = servers
    if not isinstance(servers, dict):
        raise InstallerError('existing mcpServers must be an object in ' + settings_rel)
    if 'graphstead' in servers:
        _validate_gemini_entry(servers['graphstead'], settings_rel)
    servers['graphstead'] = _gemini_entry(base_url, token_env)
    return [_plan_bytes_change(home, settings_rel, 'mcp_config', _json_text(data))]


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


def _parse_toml(text, relative):
    if not text.strip():
        return {}
    try:
        return tomllib.loads(text)
    except (tomllib.TOMLDecodeError, ValueError) as error:
        raise InstallerError('malformed existing Codex TOML in ' + relative) from error


def _codex_graphstead_present(data):
    servers = data.get('mcp_servers')
    if servers is None:
        return False
    if not isinstance(servers, dict):
        raise InstallerError('existing mcp_servers must be a table in Codex config')
    return 'graphstead' in servers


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


def _plan_codex_install(home, base_url, token_env):
    config_rel = '.codex/config.toml'
    existing, text = _read_existing(home, config_rel)
    text = '' if text is None else text
    parsed = _parse_toml(text, config_rel)
    span = _codex_block_span(text, config_rel)
    block = _codex_block(base_url, token_env)
    if span is None:
        if _codex_graphstead_present(parsed):
            raise InstallerError('conflicting unmanaged mcp_servers.graphstead entry in ' + config_rel)
        prefix = text if not text or text.endswith('\n') else text + '\n'
        updated = prefix + block + '\n'
    else:
        start, end = span
        outside = text[:start] + text[end:]
        if _codex_graphstead_present(_parse_toml(outside, config_rel)):
            raise InstallerError('conflicting unmanaged mcp_servers.graphstead entry in ' + config_rel)
        updated = text[:start] + block + text[end:]
    verified = _parse_toml(updated, config_rel)
    entry = verified.get('mcp_servers', {}).get('graphstead', {})
    if entry.get('url') != base_url or entry.get('enabled_tools') != CAPTURE_ALLOWLIST:
        raise InstallerError('generated Codex TOML did not validate')
    return [_plan_bytes_change(home, config_rel, 'mcp_config', updated.encode('utf-8'))]


def _plan_claude_uninstall(home):
    changes = []
    mcp_rel = '.claude.json'
    existing, data = _load_json_object(home, mcp_rel, 'Claude MCP')
    if existing is not None:
        servers = data.get('mcpServers')
        if servers is not None and not isinstance(servers, dict):
            raise InstallerError('existing mcpServers must be an object in ' + mcp_rel)
        if isinstance(servers, dict) and 'graphstead' in servers:
            _validate_claude_entry(servers['graphstead'], mcp_rel)
            del servers['graphstead']
            if not servers:
                data.pop('mcpServers', None)
            changes.append(_plan_json_result(home, mcp_rel, 'mcp_config', existing, data))
        else:
            changes.append(_change('unchanged', 'mcp_config', _safe_target(home, mcp_rel)))

    settings_rel = '.claude/settings.json'
    existing, settings = _load_json_object(home, settings_rel, 'Claude settings')
    if existing is not None:
        changed = False
        enabled = _list_of_strings(settings, 'enabledMcpjsonServers', settings_rel)
        if 'graphstead' in enabled:
            settings['enabledMcpjsonServers'] = [item for item in enabled if item != 'graphstead']
            if not settings['enabledMcpjsonServers']:
                settings.pop('enabledMcpjsonServers', None)
            changed = True
        permissions = settings.get('permissions')
        if permissions is not None and not isinstance(permissions, dict):
            raise InstallerError('existing permissions must be an object in ' + settings_rel)
        if isinstance(permissions, dict):
            allow = _list_of_strings(permissions, 'allow', settings_rel)
            kept = [item for item in allow if not item.startswith('mcp__graphstead__')]
            if kept != allow:
                permissions['allow'] = kept
                if not kept:
                    permissions.pop('allow', None)
                changed = True
            if not permissions:
                settings.pop('permissions', None)
        if changed:
            changes.append(_plan_json_result(home, settings_rel, 'client_settings', existing, settings))
        else:
            changes.append(_change('unchanged', 'client_settings', _safe_target(home, settings_rel)))
    else:
        changes.append(_change('unchanged', 'client_settings', _safe_target(home, settings_rel)))
    return changes


def _plan_json_result(home, relative, kind, existing, data):
    path = _safe_target(home, relative)
    if not data:
        return _change('remove', kind, path)
    content = _json_text(data)
    if existing == content:
        return _change('unchanged', kind, path, None, '0600')
    return _change('update', kind, path, content, '0600')


def _plan_gemini_uninstall(home):
    settings_rel = '.gemini/settings.json'
    existing, data = _load_json_object(home, settings_rel, 'Gemini CLI settings')
    if existing is None:
        return [_change('unchanged', 'mcp_config', _safe_target(home, settings_rel))]
    servers = data.get('mcpServers')
    if servers is not None and not isinstance(servers, dict):
        raise InstallerError('existing mcpServers must be an object in ' + settings_rel)
    if not isinstance(servers, dict) or 'graphstead' not in servers:
        return [_change('unchanged', 'mcp_config', _safe_target(home, settings_rel))]
    _validate_gemini_entry(servers['graphstead'], settings_rel)
    del servers['graphstead']
    if not servers:
        data.pop('mcpServers', None)
    return [_plan_json_result(home, settings_rel, 'mcp_config', existing, data)]


def _plan_codex_uninstall(home):
    config_rel = '.codex/config.toml'
    existing, text = _read_existing(home, config_rel)
    if existing is None:
        return [_change('unchanged', 'mcp_config', _safe_target(home, config_rel))]
    text = text or ''
    parsed = _parse_toml(text, config_rel)
    span = _codex_block_span(text, config_rel)
    if span is None:
        if _codex_graphstead_present(parsed):
            raise InstallerError('conflicting unmanaged mcp_servers.graphstead entry in ' + config_rel)
        return [_change('unchanged', 'mcp_config', _safe_target(home, config_rel))]
    start, end = span
    outside = text[:start] + text[end:]
    if _codex_graphstead_present(_parse_toml(outside, config_rel)):
        raise InstallerError('conflicting unmanaged mcp_servers.graphstead entry in ' + config_rel)
    updated = text[:start] + text[end + 1:] if text[end:].startswith('\n') else text[:start] + text[end:]
    if not updated.strip():
        return [_change('remove', 'mcp_config', _safe_target(home, config_rel))]
    _parse_toml(updated, config_rel)
    return [_plan_bytes_change(home, config_rel, 'mcp_config', updated.encode('utf-8'))]


def _skill_paths(client):
    root = CLIENT_ROOTS[client] + '/skills/graphstead-work-capture'
    return root + '/SKILL.md', root + '/scripts/capture_guard.py'


def _load_sources():
    try:
        skill = SKILL_SOURCE.read_text(encoding='utf-8')
        guard = GUARD_SOURCE.read_text(encoding='utf-8')
    except OSError as error:
        raise InstallerError('package source files are missing or unreadable', 3) from error
    if SKILL_MARKER not in skill or GUARD_MARKER not in guard:
        raise InstallerError('package source files failed ownership marker validation', 3)
    return skill.encode('utf-8'), guard.encode('utf-8')


def _plan_skill_install(home, client, skill_bytes, guard_bytes):
    skill_rel, guard_rel = _skill_paths(client)
    changes = []
    for relative, kind, content, marker in (
        (skill_rel, 'skill', skill_bytes, SKILL_MARKER),
        (guard_rel, 'guard', guard_bytes, GUARD_MARKER),
    ):
        _, text = _read_existing(home, relative)
        if text is not None and marker not in text:
            raise InstallerError('conflicting non-Graphstead file at ' + relative)
        changes.append(_plan_bytes_change(home, relative, kind, content))
    return changes


def _plan_skill_uninstall(home, client):
    skill_rel, guard_rel = _skill_paths(client)
    return [
        _plan_remove(home, skill_rel, 'skill', SKILL_MARKER),
        _plan_remove(home, guard_rel, 'guard', GUARD_MARKER),
    ]


def _plan_index(home):
    index_rel = '.graphstead/capture-keys.txt'
    path = _safe_target(home, index_rel)
    existing, _ = _read_existing(home, index_rel)
    if existing is not None:
        return [_change('preserve', 'index', path, None, '0600')]
    return [_change('create', 'index', path, b'', '0600')]


def plan_install(home, client, base_url, token_env):
    skill_bytes, guard_bytes = _load_sources()
    changes = []
    if client == 'claude':
        changes.extend(_plan_claude_install(home, base_url, token_env))
    elif client == 'gemini':
        changes.extend(_plan_gemini_install(home, base_url, token_env))
    else:
        changes.extend(_plan_codex_install(home, base_url, token_env))
    changes.extend(_plan_skill_install(home, client, skill_bytes, guard_bytes))
    changes.extend(_plan_index(home))
    return changes


def plan_uninstall(home, client):
    changes = []
    if client == 'claude':
        changes.extend(_plan_claude_uninstall(home))
    elif client == 'gemini':
        changes.extend(_plan_gemini_uninstall(home))
    else:
        changes.extend(_plan_codex_uninstall(home))
    changes.extend(_plan_skill_uninstall(home, client))
    index_rel = '.graphstead/capture-keys.txt'
    changes.append(_change('preserve', 'index', _safe_target(home, index_rel), None, '0600'))
    return changes


def _ensure_private_dirs(home, directory):
    relative = directory.relative_to(home)
    current = home
    for part in relative.parts:
        current = current / part
        try:
            info = os.lstat(current)
        except FileNotFoundError:
            os.mkdir(current, 0o700)
            os.chmod(current, 0o700)
            continue
        if stat.S_ISLNK(info.st_mode) or not stat.S_ISDIR(info.st_mode):
            raise InstallerError('unsafe directory during write: ' + str(relative), 3)


def _atomic_write(home, path, content):
    _ensure_private_dirs(home, path.parent)
    descriptor, temporary = tempfile.mkstemp(prefix='.graphstead-tmp-', dir=str(path.parent))
    try:
        os.fchmod(descriptor, 0o600)
        with os.fdopen(descriptor, 'wb') as handle:
            handle.write(content)
            handle.flush()
            os.fsync(handle.fileno())
        os.replace(temporary, path)
        os.chmod(path, 0o600)
    except BaseException:
        try:
            os.unlink(temporary)
        except OSError:
            pass
        raise


def _rmdir_if_empty(path):
    try:
        os.rmdir(path)
    except OSError:
        pass


def apply_changes(home, client, changes):
    for change in changes:
        action = change['action']
        path = Path(change['path'])
        if action in ('create', 'update'):
            _atomic_write(home, path, change['_content'])
        elif action == 'remove':
            try:
                os.unlink(path)
            except FileNotFoundError:
                pass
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
            print(json.dumps({'ok': False, 'error': message, 'client': args.client}, sort_keys=True))
        else:
            print('error: ' + message, file=sys.stderr)
        return error.code
    if args.json:
        print(json.dumps(summary, ensure_ascii=False, sort_keys=True))
    else:
        print(summary['operation'] + ' ' + summary['client'] + ' (' + summary['mode'] + ')')
        for action in summary['actions']:
            print(action['action'] + ' ' + action['kind'] + ' ' + action['path'])
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
