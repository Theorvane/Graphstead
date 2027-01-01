import ast
import contextlib
import importlib.util
import io
import json
import os
import re
import socket
import stat
import sys
import tempfile
import tomllib
import unittest
from pathlib import Path
from unittest.mock import patch

ROOT = Path(__file__).resolve().parent.parent
TEMPLATES = ROOT / 'docs' / 'capture-skill' / 'templates'
SKILL = ROOT / 'docs' / 'capture-skill' / 'SKILL.md'
README = ROOT / 'docs' / 'capture-skill' / 'README.md'
SURFACE = ROOT / 'app' / 'mcp_surface.py'
GUARD = ROOT / 'scripts' / 'capture_guard.py'
INSTALLER = ROOT / 'scripts' / 'install_capture_package.py'

REAL_TOOLS = {'list_notes', 'search', 'read', 'backlinks', 'links', 'list_collections'}
CAPTURE_ALLOWLIST = ['list_notes', 'search', 'read', 'backlinks', 'links']


def load_guard():
    spec = importlib.util.spec_from_file_location('capture_guard', GUARD)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def load_installer():
    spec = importlib.util.spec_from_file_location('install_capture_package', INSTALLER)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def clean_payload(**overrides):
    payload = {
        'source_ref': 'Theorvane/Graphstead@dev',
        'task_ref': 'task_2ecc35c31382',
        'commit': '47756438c9b4577f6f7b9ba91a7e1bdce3ce057b',
        'content': '# Work capture\n\nCompleted the scoped capture package and local guard tests.',
        'target': {'workspace': 'engineering', 'folder': 'work-capture/2026-12'},
    }
    payload.update(overrides)
    return payload


def declared_mcp_tools():
    tree = ast.parse(SURFACE.read_text(encoding='utf-8'))
    names = set()
    for node in tree.body:
        if not isinstance(node, ast.FunctionDef):
            continue
        for decorator in node.decorator_list:
            if (
                isinstance(decorator, ast.Call)
                and isinstance(decorator.func, ast.Attribute)
                and decorator.func.attr == 'tool'
            ):
                names.add(node.name)
    return names


class CapturePackagesContractTests(unittest.TestCase):
    def test_real_mcp_tools_are_read_only_discovery_names(self):
        tools = declared_mcp_tools()
        self.assertEqual(tools, REAL_TOOLS)
        source = SURFACE.read_text(encoding='utf-8')
        self.assertIn('No write tools are available.', source)
        self.assertNotIn('def write', source)
        self.assertNotIn('def create', source)
        self.assertNotIn('def update', source)

    def test_config_templates_parse_without_secrets_or_invented_tools(self):
        guard = load_guard()
        parsed = {}
        for path in sorted(TEMPLATES.iterdir()):
            if path.name.startswith('._') or path.suffix not in {'.json', '.toml'}:
                continue
            text = path.read_text(encoding='utf-8')
            self.assertEqual(guard.scan_secrets(text), [], path.name)
            self.assertNotRegex(text, r'(?i)\bhttps?://', path.name)
            self.assertNotIn('rag.sanhouse.kr', text, path.name)
            if path.suffix == '.json':
                parsed[path.name] = json.loads(text)
            else:
                parsed[path.name] = tomllib.loads(text)

        self.assertEqual(
            set(parsed),
            {
                'claude-code.mcp.json',
                'claude-code.settings.json',
                'codex.config.toml',
                'gemini-cli.settings.json',
            },
        )

        real_tools = declared_mcp_tools()
        for name in ('claude-code.mcp.json', 'codex.config.toml', 'gemini-cli.settings.json'):
            text = (TEMPLATES / name).read_text(encoding='utf-8')
            self.assertIn('${GRAPHSTEAD_MCP_URL}', text, name)
            self.assertIn('${GRAPHSTEAD_MCP_TOKEN}', text, name)
            self.assertIn('GRAPHSTEAD_MCP_TOKEN', text, name)

        claude_allow = [
            item.removeprefix('mcp__graphstead__')
            for item in parsed['claude-code.settings.json']['permissions']['allow']
        ]
        self.assertTrue(all(
            item.startswith('mcp__graphstead__')
            for item in parsed['claude-code.settings.json']['permissions']['allow']
        ))
        self.assertEqual(parsed['claude-code.settings.json']['enabledMcpjsonServers'], ['graphstead'])
        self.assertEqual(sorted(claude_allow), sorted(CAPTURE_ALLOWLIST))

        codex = parsed['codex.config.toml']['mcp_servers']['graphstead']
        self.assertEqual(codex['url'], '${GRAPHSTEAD_MCP_URL}')
        self.assertEqual(codex['bearer_token_env_var'], 'GRAPHSTEAD_MCP_TOKEN')
        self.assertEqual(codex['enabled_tools'], CAPTURE_ALLOWLIST)

        gemini = parsed['gemini-cli.settings.json']['mcpServers']['graphstead']
        self.assertEqual(gemini['httpUrl'], '${GRAPHSTEAD_MCP_URL}')
        self.assertEqual(gemini['headers']['Authorization'], 'Bearer ${GRAPHSTEAD_MCP_TOKEN}')
        self.assertEqual(gemini['includeTools'], CAPTURE_ALLOWLIST)
        self.assertIs(gemini['trust'], False)

        collected = set(claude_allow) | set(codex['enabled_tools']) | set(gemini['includeTools'])
        self.assertTrue(collected)
        self.assertTrue(collected <= real_tools)
        for tool in collected:
            self.assertIn(tool, real_tools)
        self.assertNotIn('list_collections', collected)
        self.assertEqual(collected, set(CAPTURE_ALLOWLIST))
        for path in sorted(TEMPLATES.iterdir()):
            if path.name.startswith('._'):
                continue
            if path.suffix in {'.json', '.toml'}:
                for tool in re.findall(r'mcp__graphstead__([A-Za-z0-9_]+)', path.read_text(encoding='utf-8')):
                    self.assertIn(tool, real_tools, path.name)

    def test_skill_and_readme_keep_jev_optional_off_by_default_and_reference_mcp_docs(self):
        for path in (SKILL, README):
            text = path.read_text(encoding='utf-8').lower()
            self.assertIn('jev', text)
            self.assertIn('optional', text)
            self.assertIn('disabled by default', text)
            self.assertNotIn('rag.sanhouse.kr', text)
            self.assertNotRegex(path.read_text(encoding='utf-8'), r'(?i)\bhttps?://')
        self.assertIn('docs/mcp.md', README.read_text(encoding='utf-8'))
        skill = SKILL.read_text(encoding='utf-8')
        for tool in CAPTURE_ALLOWLIST:
            self.assertIn(tool, skill)
        self.assertIn('--fail-closed', skill)
        self.assertIn('idempotency', skill.lower())

    def test_docs_define_unambiguous_duplicate_index_and_verification_contract(self):
        skill = SKILL.read_text(encoding='utf-8')
        readme = README.read_text(encoding='utf-8')
        for text in (skill, readme):
            lowered = ' '.join(text.lower().split())
            self.assertIn('0600', text)
            self.assertIn('exit `5`', lowered)
            self.assertIn('input_error', lowered)
            self.assertIn('no-op', lowered)
            self.assertIn('verified update', lowered)
            self.assertIn('fresh expected revision', lowered)
            self.assertIn('never create a replacement note', lowered)
        self.assertIn('exit `4`', skill.lower())
        self.assertIn('exit `0`', skill.lower())
        self.assertIn('"allowed": true', skill)
        readme_checks = readme.lower()
        self.assertIn('`404`', readme)
        self.assertIn('`401`', readme)
        self.assertIn('six read-only tools', readme_checks)
        self.assertIn('`list_collections`', readme)
        self.assertIn('five capture-relevant read-only tools', readme_checks)
        self.assertNotIn('out-of-scope or revoked tokens fail with `401`', readme)


class CaptureGuardTests(unittest.TestCase):
    def setUp(self):
        self.guard = load_guard()

    def test_idempotency_key_is_deterministic_and_normalized(self):
        first = self.guard.evaluate_capture(clean_payload())
        second = self.guard.evaluate_capture(clean_payload())
        self.assertEqual(first['status'], 'ok')
        self.assertTrue(first['allowed'])
        self.assertEqual(first['findings'], [])
        self.assertFalse(first['duplicate'])
        self.assertRegex(first['idempotency_key'], r'^[0-9a-f]{64}$')
        self.assertEqual(first['idempotency_key'], second['idempotency_key'])

        lf = clean_payload(content='line one\nline two')
        crlf = clean_payload(content='line one\r\nline two\r\n')
        self.assertEqual(
            self.guard.evaluate_capture(lf)['idempotency_key'],
            self.guard.evaluate_capture(crlf)['idempotency_key'],
        )

        normalized_ref = clean_payload(
            source_ref='  refs/heads/Feature/X.git  ',
            task_ref='PR # 123',
            commit='A' * 40,
        )
        plain_ref = clean_payload(source_ref='feature/x', task_ref='pr#123', commit='a' * 40)
        normalized_result = self.guard.evaluate_capture(normalized_ref)
        self.assertEqual(normalized_result['status'], 'ok')
        self.assertEqual(normalized_result['source_ref'], 'feature/x')
        self.assertEqual(normalized_result['task_ref'], 'pr#123')
        self.assertEqual(normalized_result['idempotency_key'], self.guard.evaluate_capture(plain_ref)['idempotency_key'])

        for field, value in (
            ('source_ref', 'Theorvane/Other@dev'),
            ('task_ref', 'pr#124'),
            ('commit', 'b' * 40),
            ('content', 'different content'),
        ):
            changed = self.guard.evaluate_capture(clean_payload(**{field: value}))
            self.assertNotEqual(changed['idempotency_key'], first['idempotency_key'], field)

    def test_duplicate_detection_against_supplied_index(self):
        payload = clean_payload()
        key = self.guard.evaluate_capture(payload)['idempotency_key']
        duplicate = self.guard.evaluate_capture(payload, existing_keys={key})
        self.assertEqual(duplicate['status'], 'duplicate')
        self.assertFalse(duplicate['allowed'])
        self.assertTrue(duplicate['duplicate'])
        self.assertEqual(duplicate['existing_keys_checked'], 1)

        unique = self.guard.evaluate_capture(payload, existing_keys={'0' * 64})
        self.assertEqual(unique['status'], 'ok')
        self.assertTrue(unique['allowed'])
        self.assertFalse(unique['duplicate'])

        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            payload_path = root / 'payload.json'
            payload_path.write_text(json.dumps(payload), encoding='utf-8')
            for index_name, index_text in (
                ('lines.txt', key + '\n'),
                ('list.json', json.dumps([key])),
                ('object.json', json.dumps({'keys': [key]})),
            ):
                index_path = root / index_name
                index_path.write_text(index_text, encoding='utf-8')
                output = io.StringIO()
                with contextlib.redirect_stdout(output):
                    code = self.guard.main([
                        '--payload', str(payload_path),
                        '--existing-keys', str(index_path),
                        '--fail-closed',
                    ])
                result = json.loads(output.getvalue())
                self.assertEqual(code, 4, index_name)
                self.assertEqual(result['status'], 'duplicate', index_name)
                self.assertNotIn('line one', output.getvalue())

    def test_scope_enforcement_rejects_traversal_absolute_and_root_wildcards(self):
        invalid_workspaces = [
            '', ' ', '.', '..', '*', '**', 'a/b', 'a\\b', '/abs', 'C:\\windows',
            '../escape', 'a..b', '~home',
        ]
        invalid_folders = [
            '', ' ', '.', '..', '*', '**', '/', '/absolute', 'C:\\abs',
            '../escape', 'a/../b', 'a//b', 'a/', './a', 'a/./b', 'a/*/b',
        ]
        for workspace in invalid_workspaces:
            result = self.guard.evaluate_capture(clean_payload(target={'workspace': workspace, 'folder': 'work-capture'}))
            self.assertEqual(result['status'], 'invalid', workspace)
            self.assertFalse(result['allowed'], workspace)
            self.assertTrue(result['errors'], workspace)
        for folder in invalid_folders:
            result = self.guard.evaluate_capture(clean_payload(target={'workspace': 'engineering', 'folder': folder}))
            self.assertEqual(result['status'], 'invalid', folder)
            self.assertFalse(result['allowed'], folder)
            self.assertTrue(result['errors'], folder)
        missing_target = self.guard.evaluate_capture(clean_payload(target=None))
        self.assertEqual(missing_target['status'], 'invalid')
        valid = self.guard.evaluate_capture(clean_payload(target={'workspace': 'engineering', 'folder': 'work-capture/2026-12'}))
        self.assertEqual(valid['status'], 'ok')
        self.assertEqual(valid['target'], {'workspace': 'engineering', 'folder': 'work-capture/2026-12'})

    def test_synthetic_secret_patterns_are_rejected_fail_closed(self):
        samples = [
            ('openai_api_key', 'sk-' + 'proj-' + 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4'),
            ('anthropic_api_key', 'sk-ant-' + 'api03-' + 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4'),
            ('github_token', 'ghp_' + 'aB3dE5fG7hI9jK1lM3nO5pQ7rS9tU1vW3xY5'),
            ('slack_token', 'xoxb-' + '1234567890-' + 'abcdefghij1234567890'),
            ('aws_access_key', 'AKIA' + 'ZQ4MN2PR8ST1VW9X'),
            ('bearer_token', 'Bearer ' + 'abcDEF1234567890._-+/='),
            ('pem_private_key', '-----BEGIN ' + 'RSA PRIVATE KEY-----\n' + 'MIIBszSynthetic'),
            ('password_assignment', 'password=' + 'SyntheticPass123!'),
            ('env_credential_assignment', 'DATABASE_PASSWORD=' + 'SyntheticEnvValue123'),
            ('env_credential_assignment', 'OPENAI_API_KEY=' + 'SyntheticEnvValue123'),
            ('url_userinfo', 'postgres://' + 'user:SyntheticPass@db.invalid:5432/app'),
            ('cookie_header', 'Cookie: ' + 'session=abc123def456'),
            ('authorization_header', 'Authorization: ' + 'Basic dXNlcjpwYXNz'),
            ('password_assignment', 'client_secret=' + 'verysecretvalue123'),
        ]
        for expected_kind, secret_line in samples:
            payload = clean_payload(content='# Summary\n\n' + secret_line)
            result = self.guard.evaluate_capture(payload, fail_closed=True)
            self.assertEqual(result['status'], 'secret_rejected', expected_kind)
            self.assertFalse(result['allowed'], expected_kind)
            self.assertTrue(result['findings'], expected_kind)
            kinds = {finding['kind'] for finding in result['findings']}
            self.assertIn(expected_kind, kinds, (expected_kind, kinds))
            serialized = json.dumps(result)
            self.assertNotIn(secret_line, serialized)
            secret_value = secret_line.split('=', 1)[-1]
            if len(secret_value) >= 8:
                self.assertNotIn(secret_value, serialized)
            flagged = self.guard.evaluate_capture(payload, fail_closed=False)
            self.assertEqual(flagged['status'], 'secret_flagged', expected_kind)
            self.assertTrue(flagged['allowed'], expected_kind)
            self.assertTrue(flagged['findings'], expected_kind)
        clean = self.guard.evaluate_capture(clean_payload(content=(
            'Set GRAPHSTEAD_MCP_URL=${GRAPHSTEAD_MCP_URL} and '
            'GRAPHSTEAD_MCP_TOKEN=${GRAPHSTEAD_MCP_TOKEN}.\n'
            'password=<redacted>'
        )))
        self.assertEqual(clean['status'], 'ok')
        self.assertEqual(clean['findings'], [])

    def test_cli_payload_failure_modes_and_no_secret_echo(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            secret_payload = root / 'secret.json'
            secret_line = 'password=' + 'SyntheticPass123!'
            secret_payload.write_text(json.dumps(clean_payload(content=secret_line)), encoding='utf-8')
            output = io.StringIO()
            with contextlib.redirect_stdout(output):
                code = self.guard.main(['--payload', str(secret_payload), '--fail-closed'])
            self.assertEqual(code, 2)
            self.assertIn('secret_rejected', output.getvalue())
            self.assertNotIn('SyntheticPass123!', output.getvalue())

            output = io.StringIO()
            with contextlib.redirect_stdout(output):
                code = self.guard.main(['--payload', str(secret_payload), '--flag-only'])
            self.assertEqual(code, 0)
            self.assertIn('secret_flagged', output.getvalue())

            bad_scope = root / 'bad-scope.json'
            bad_scope.write_text(json.dumps(clean_payload(target={'workspace': 'engineering', 'folder': '../root'})), encoding='utf-8')
            output = io.StringIO()
            with contextlib.redirect_stdout(output):
                code = self.guard.main(['--payload', str(bad_scope), '--fail-closed'])
            self.assertEqual(code, 3)
            self.assertIn('invalid', output.getvalue())

            clean_path = root / 'clean.json'
            clean_path.write_text(json.dumps(clean_payload()), encoding='utf-8')
            output = io.StringIO()
            with contextlib.redirect_stdout(output):
                code = self.guard.main(['--payload', str(clean_path), '--fail-closed'])
            result = json.loads(output.getvalue())
            self.assertEqual(code, 0)
            self.assertEqual(result['status'], 'ok')
            self.assertTrue(result['allowed'])
            self.assertEqual(result['jev'], {
                'optional': True,
                'enabled': False,
                'executed': False,
                'network_used': False,
            })
            self.assertNotIn('Completed the scoped capture package', output.getvalue())

    def test_guard_is_stdlib_only_and_makes_no_network_or_socket_calls(self):
        tree = ast.parse(GUARD.read_text(encoding='utf-8'))
        forbidden = {'socket', 'ssl', 'urllib', 'http', 'requests', 'httpx', 'aiohttp', 'ftplib', 'smtplib'}
        imports = set()
        for node in ast.walk(tree):
            if isinstance(node, ast.Import):
                imports.update(alias.name.split('.')[0] for alias in node.names)
            elif isinstance(node, ast.ImportFrom) and node.module:
                imports.add(node.module.split('.')[0])
        self.assertFalse(imports & forbidden, imports & forbidden)
        self.assertNotIn('socket', imports)

        def deny(*args, **kwargs):
            raise AssertionError('network/socket access attempted')

        with patch.object(socket, 'socket', side_effect=deny), \
                patch.object(socket, 'create_connection', side_effect=deny), \
                patch.object(socket, 'socketpair', side_effect=deny):
            self.assertEqual(self.guard.evaluate_capture(clean_payload())['status'], 'ok')
            self.assertEqual(
                self.guard.evaluate_capture(clean_payload(content='password=SyntheticPass123!'))['status'],
                'secret_rejected',
            )
            with tempfile.TemporaryDirectory() as directory:
                payload_path = Path(directory) / 'payload.json'
                payload_path.write_text(json.dumps(clean_payload()), encoding='utf-8')
                output = io.StringIO()
                with contextlib.redirect_stdout(output):
                    code = self.guard.main(['--payload', str(payload_path), '--fail-closed'])
                self.assertEqual(code, 0)
                self.assertEqual(json.loads(output.getvalue())['status'], 'ok')


class CapturePackageInstallerTests(unittest.TestCase):
    BASE_URL = 'https://graphstead.invalid/mcp'
    TOKEN_ENV = 'GRAPHSTEAD_TEST_TOKEN'
    CLIENTS = ('claude', 'codex', 'gemini')
    ROOTS = {'claude': '.claude', 'codex': '.codex', 'gemini': '.gemini'}

    def setUp(self):
        self.installer = load_installer()

    def run_installer(self, args):
        output = io.StringIO()
        errors = io.StringIO()
        with contextlib.redirect_stdout(output), contextlib.redirect_stderr(errors):
            code = self.installer.main(args)
        return code, output.getvalue(), errors.getvalue()

    def snapshot_tree(self, root):
        result = {}
        for path in sorted(root.rglob('*')):
            key = str(path.relative_to(root))
            if path.is_symlink():
                result[key] = ('symlink', os.readlink(path))
            elif path.is_dir():
                result[key] = ('dir', stat.S_IMODE(path.stat().st_mode))
            else:
                result[key] = ('file', path.read_bytes(), stat.S_IMODE(path.stat().st_mode))
        return result

    def client_paths(self, home, client):
        root = home / self.ROOTS[client]
        skill_root = root / 'skills' / 'graphstead-work-capture'
        return {
            'skill': skill_root / 'SKILL.md',
            'guard': skill_root / 'scripts' / 'capture_guard.py',
            'index': home / '.graphstead' / 'capture-keys.txt',
        }

    def seed_unrelated(self, home, client):
        if client == 'claude':
            (home / '.claude.json').write_text(json.dumps({
                'mcpServers': {'other': {'type': 'http', 'url': 'https://other.invalid'}},
                'theme': 'dark',
            }), encoding='utf-8')
            (home / '.claude').mkdir(parents=True, exist_ok=True)
            (home / '.claude' / 'settings.json').write_text(json.dumps({
                'enabledMcpjsonServers': ['other'],
                'permissions': {'allow': ['Bash(ls)']},
                'env': {'KEEP': '1'},
            }), encoding='utf-8')
        elif client == 'codex':
            (home / '.codex').mkdir(parents=True, exist_ok=True)
            (home / '.codex' / 'config.toml').write_text(
                'model = "keep-model"\n[mcp_servers.other]\nurl = "https://other.invalid"\n',
                encoding='utf-8',
            )
        else:
            (home / '.gemini').mkdir(parents=True, exist_ok=True)
            (home / '.gemini' / 'settings.json').write_text(json.dumps({
                'mcpServers': {'other': {'httpUrl': 'https://other.invalid'}},
                'theme': 'light',
            }), encoding='utf-8')

    def seed_index(self, home):
        index = home / '.graphstead' / 'capture-keys.txt'
        index.parent.mkdir(parents=True, exist_ok=True)
        index.write_text('a' * 64 + '\n', encoding='utf-8')
        os.chmod(index, 0o600)
        return index

    def assert_mode_600(self, path):
        self.assertEqual(stat.S_IMODE(path.stat().st_mode), 0o600, path)

    def open_fd_count(self):
        for candidate in ('/dev/fd', '/proc/self/fd'):
            if os.path.isdir(candidate):
                return len(os.listdir(candidate))
        return None

    def test_dry_run_is_default_and_makes_zero_filesystem_writes(self):
        for client in self.CLIENTS:
            with self.subTest(client=client), tempfile.TemporaryDirectory() as directory:
                home = Path(directory)
                args = ['--client', client, '--target-home', str(home), '--base-url', self.BASE_URL, '--json']
                code, output, errors = self.run_installer(args)
                self.assertEqual(code, 0, errors)
                summary = json.loads(output)
                self.assertTrue(summary['ok'])
                self.assertEqual(summary['mode'], 'dry_run')
                self.assertGreater(summary['changed'], 0)
                self.assertTrue(all(action['action'] == 'create' for action in summary['actions']))
                self.assertEqual(list(home.iterdir()), [])

                explicit = self.run_installer(args + ['--dry-run'])
                self.assertEqual(explicit[0], 0)
                self.assertEqual(json.loads(explicit[1])['mode'], 'dry_run')
                self.assertEqual(list(home.iterdir()), [])

    def test_fresh_install_for_all_three_clients_with_private_permissions(self):
        for client in self.CLIENTS:
            with self.subTest(client=client), tempfile.TemporaryDirectory() as directory:
                home = Path(directory)
                token_env = 'GRAPHSTEAD_TEST_TOKEN' if client != 'claude' else 'GRAPHSTEAD_MCP_TOKEN'
                args = [
                    '--client', client, '--target-home', str(home), '--base-url', self.BASE_URL,
                    '--apply', '--json',
                ]
                if client != 'claude':
                    args.extend(['--token-env', token_env])
                code, output, errors = self.run_installer(args)
                self.assertEqual(code, 0, errors)
                summary = json.loads(output)
                self.assertEqual(summary['mode'], 'apply')
                self.assertGreater(summary['changed'], 0)

                paths = self.client_paths(home, client)
                manifest_path = home / '.graphstead' / 'manifest.json'
                self.assertTrue(paths['index'].exists())
                self.assertEqual(paths['index'].read_bytes(), b'')
                self.assertEqual(paths['skill'].read_bytes(), SKILL.read_bytes())
                self.assertEqual(paths['guard'].read_bytes(), GUARD.read_bytes())
                for key in ('index', 'skill', 'guard'):
                    self.assert_mode_600(paths[key])
                self.assert_mode_600(manifest_path)
                manifest = json.loads(manifest_path.read_text(encoding='utf-8'))
                self.assertEqual(manifest['version'], 1)
                self.assertIn(client, manifest['clients'])
                self.assertEqual(stat.S_IMODE((home / '.graphstead').stat().st_mode), 0o700)

                if client == 'claude':
                    mcp_path = home / '.claude.json'
                    settings_path = home / '.claude' / 'settings.json'
                    self.assert_mode_600(mcp_path)
                    self.assert_mode_600(settings_path)
                    mcp = json.loads(mcp_path.read_text(encoding='utf-8'))
                    entry = mcp['mcpServers']['graphstead']
                    self.assertEqual(entry, {
                        'type': 'http',
                        'url': self.BASE_URL,
                        'headers': {'Authorization': 'Bearer ${' + token_env + '}'},
                    })
                    settings = json.loads(settings_path.read_text(encoding='utf-8'))
                    self.assertEqual(settings['enabledMcpjsonServers'], ['graphstead'])
                    self.assertEqual(
                        settings['permissions']['allow'],
                        ['mcp__graphstead__' + tool for tool in CAPTURE_ALLOWLIST],
                    )
                elif client == 'codex':
                    config_path = home / '.codex' / 'config.toml'
                    self.assert_mode_600(config_path)
                    parsed = tomllib.loads(config_path.read_text(encoding='utf-8'))
                    entry = parsed['mcp_servers']['graphstead']
                    self.assertEqual(entry['url'], self.BASE_URL)
                    self.assertEqual(entry['bearer_token_env_var'], token_env)
                    self.assertEqual(entry['enabled_tools'], CAPTURE_ALLOWLIST)
                else:
                    settings_path = home / '.gemini' / 'settings.json'
                    self.assert_mode_600(settings_path)
                    settings = json.loads(settings_path.read_text(encoding='utf-8'))
                    entry = settings['mcpServers']['graphstead']
                    self.assertEqual(entry['httpUrl'], self.BASE_URL)
                    self.assertEqual(entry['headers']['Authorization'], 'Bearer ${' + token_env + '}')
                    self.assertEqual(entry['includeTools'], CAPTURE_ALLOWLIST)
                    self.assertIs(entry['trust'], False)

    def test_repeat_install_is_idempotent_and_preserves_unrelated_config_and_index(self):
        for client in self.CLIENTS:
            with self.subTest(client=client), tempfile.TemporaryDirectory() as directory:
                home = Path(directory)
                self.seed_unrelated(home, client)
                self.seed_index(home)
                args = [
                    '--client', client, '--target-home', str(home), '--base-url', self.BASE_URL,
                    '--apply', '--json',
                ]
                code, output, errors = self.run_installer(args)
                self.assertEqual(code, 0, errors)
                first = self.snapshot_tree(home)

                code, output, errors = self.run_installer(args)
                self.assertEqual(code, 0, errors)
                summary = json.loads(output)
                self.assertEqual(summary['changed'], 0)
                self.assertTrue(all(action['action'] in ('unchanged', 'preserve') for action in summary['actions']))
                self.assertEqual(self.snapshot_tree(home), first)

                paths = self.client_paths(home, client)
                self.assertEqual(paths['index'].read_text(encoding='utf-8'), 'a' * 64 + '\n')
                if client == 'claude':
                    mcp = json.loads((home / '.claude.json').read_text(encoding='utf-8'))
                    self.assertIn('other', mcp['mcpServers'])
                    self.assertIn('graphstead', mcp['mcpServers'])
                    self.assertEqual(mcp['theme'], 'dark')
                    settings = json.loads((home / '.claude' / 'settings.json').read_text(encoding='utf-8'))
                    self.assertEqual(settings['enabledMcpjsonServers'], ['other', 'graphstead'])
                    self.assertIn('Bash(ls)', settings['permissions']['allow'])
                    self.assertEqual(settings['env'], {'KEEP': '1'})
                elif client == 'codex':
                    parsed = tomllib.loads((home / '.codex' / 'config.toml').read_text(encoding='utf-8'))
                    self.assertEqual(parsed['model'], 'keep-model')
                    self.assertIn('other', parsed['mcp_servers'])
                    self.assertIn('graphstead', parsed['mcp_servers'])
                else:
                    settings = json.loads((home / '.gemini' / 'settings.json').read_text(encoding='utf-8'))
                    self.assertIn('other', settings['mcpServers'])
                    self.assertIn('graphstead', settings['mcpServers'])
                    self.assertEqual(settings['theme'], 'light')

    def test_malformed_existing_json_and_toml_fail_closed_with_zero_writes(self):
        cases = [
            ('claude', '.claude.json', '{"mcpServers":'),
            ('claude', '.claude/settings.json', '{"permissions":'),
            ('codex', '.codex/config.toml', '[mcp_servers.graphstead\nurl = "x"\n'),
            ('gemini', '.gemini/settings.json', '{"mcpServers":'),
        ]
        for client, relative, malformed in cases:
            with self.subTest(client=client, relative=relative), tempfile.TemporaryDirectory() as directory:
                home = Path(directory)
                path = home / relative
                path.parent.mkdir(parents=True, exist_ok=True)
                path.write_text(malformed, encoding='utf-8')
                before = self.snapshot_tree(home)
                code, output, errors = self.run_installer([
                    '--client', client, '--target-home', str(home), '--base-url', self.BASE_URL,
                    '--apply', '--json',
                ])
                self.assertNotEqual(code, 0)
                self.assertFalse(json.loads(output)['ok'])
                self.assertEqual(self.snapshot_tree(home), before)
                self.assertFalse((home / '.graphstead').exists())

    def test_conflicting_unmanaged_graphstead_entries_fail_closed(self):
        cases = [
            ('claude', '.claude.json', json.dumps({
                'mcpServers': {'graphstead': {'command': 'npx'}},
            })),
            ('claude', '.claude/settings.json', json.dumps({
                'permissions': {'allow': 'not-a-list'},
            })),
            ('codex', '.codex/config.toml', '[mcp_servers.graphstead]\nurl = "https://other.invalid"\n'),
            ('gemini', '.gemini/settings.json', json.dumps({
                'mcpServers': {'graphstead': {'httpUrl': 'https://other.invalid', 'command': 'x'}},
            })),
        ]
        for client, relative, content in cases:
            with self.subTest(client=client, relative=relative), tempfile.TemporaryDirectory() as directory:
                home = Path(directory)
                path = home / relative
                path.parent.mkdir(parents=True, exist_ok=True)
                path.write_text(content, encoding='utf-8')
                before = self.snapshot_tree(home)
                code, output, errors = self.run_installer([
                    '--client', client, '--target-home', str(home), '--base-url', self.BASE_URL,
                    '--apply', '--json',
                ])
                self.assertNotEqual(code, 0)
                self.assertFalse(json.loads(output)['ok'])
                self.assertEqual(self.snapshot_tree(home), before)

    def test_symlink_and_path_traversal_targets_are_rejected(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            home = root / 'home'
            outside = root / 'outside'
            home.mkdir()
            outside.mkdir()
            (home / '.claude').symlink_to(outside, target_is_directory=True)
            before = self.snapshot_tree(outside)
            code, output, errors = self.run_installer([
                '--client', 'claude', '--target-home', str(home), '--base-url', self.BASE_URL,
                '--apply', '--json',
            ])
            self.assertEqual(code, 3)
            self.assertFalse(json.loads(output)['ok'])
            self.assertEqual(self.snapshot_tree(outside), before)
            self.assertFalse((outside / 'skills').exists())

            home2 = root / 'home2'
            home2.mkdir()
            target = outside / 'target.json'
            target.write_text('{"keep": true}\n', encoding='utf-8')
            (home2 / '.gemini').mkdir()
            (home2 / '.gemini' / 'settings.json').symlink_to(target)
            before_target = target.read_bytes()
            code, output, errors = self.run_installer([
                '--client', 'gemini', '--target-home', str(home2), '--base-url', self.BASE_URL,
                '--apply', '--json',
            ])
            self.assertEqual(code, 3)
            self.assertEqual(target.read_bytes(), before_target)
            self.assertFalse((home2 / '.graphstead').exists())

            home3 = root / 'home3'
            home3.mkdir()
            outside3 = root / 'outside3'
            outside3.mkdir()
            (home3 / '.graphstead').symlink_to(outside3, target_is_directory=True)
            code, output, errors = self.run_installer([
                '--client', 'codex', '--target-home', str(home3), '--base-url', self.BASE_URL,
                '--apply', '--json',
            ])
            self.assertEqual(code, 3)
            self.assertFalse((home3 / '.codex').exists())
            self.assertEqual(list(outside3.iterdir()), [])

            with self.assertRaises(self.installer.InstallerError) as caught:
                self.installer._safe_target(home, '../escape')
            self.assertEqual(caught.exception.code, 3)

            missing = root / 'missing'
            code, output, errors = self.run_installer([
                '--client', 'gemini', '--target-home', str(missing), '--base-url', self.BASE_URL,
                '--apply', '--json',
            ])
            self.assertEqual(code, 3)
            self.assertFalse(missing.exists())

    def test_base_url_and_token_env_validation_rejects_unsafe_values(self):
        invalid_urls = [
            'http://graphstead.invalid',
            'ftp://graphstead.invalid',
            'https://user:pass@graphstead.invalid',
            'https://user@graphstead.invalid',
            'https://graphstead.invalid/mcp?x=1',
            'https://graphstead.invalid/mcp#fragment',
            'https://graphstead.invalid:99999',
            'https://graphstead.invalid:bad',
            'https:///missing-host',
            ' https://graphstead.invalid',
            'https://graphstead.invalid\\escape',
        ]
        for url in invalid_urls:
            with self.subTest(url=url):
                with self.assertRaises(self.installer.InstallerError):
                    self.installer.validate_base_url(url, False)
        with self.assertRaises(self.installer.InstallerError):
            self.installer.validate_base_url('http://graphstead.invalid', True)
        self.assertEqual(
            self.installer.validate_base_url('http://127.0.0.1:8080', True),
            'http://127.0.0.1:8080',
        )
        self.assertEqual(
            self.installer.validate_base_url('http://[::1]:8080/mcp', True),
            'http://[::1]:8080/mcp',
        )
        with self.assertRaises(self.installer.InstallerError):
            self.installer.validate_base_url('http://127.0.0.1:8080', False)

        for raw in ('sk-ant-api03-A1b2C3d4E5f6G7h8I9j0', 'ghp_aB3dE5fG7hI9jK1lM3nO5pQ7', 'lowercase', ''):
            self.assertIsInstance(
                raw,
                str,
            )
            with self.assertRaises(self.installer.InstallerError):
                self.installer.validate_token_env(raw)

        with tempfile.TemporaryDirectory() as directory:
            home = Path(directory)
            code, output, errors = self.run_installer([
                '--client', 'claude', '--target-home', str(home),
                '--base-url', 'http://graphstead.invalid', '--apply', '--json',
            ])
            self.assertNotEqual(code, 0)
            self.assertFalse(json.loads(output)['ok'])
            self.assertEqual(list(home.iterdir()), [])

            code, output, errors = self.run_installer([
                '--client', 'claude', '--target-home', str(home),
                '--base-url', 'https://user:pass@graphstead.invalid', '--apply', '--json',
            ])
            self.assertNotEqual(code, 0)
            self.assertNotIn('user:pass', output + errors)
            self.assertEqual(list(home.iterdir()), [])

            raw_token = 'sk-ant-' + 'api03-' + 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4'
            code, output, errors = self.run_installer([
                '--client', 'claude', '--target-home', str(home), '--base-url', self.BASE_URL,
                '--token-env', raw_token, '--apply', '--json',
            ])
            self.assertNotEqual(code, 0)
            self.assertNotIn(raw_token, output + errors)
            self.assertEqual(list(home.iterdir()), [])

            code, output, errors = self.run_installer([
                '--client', 'claude', '--target-home', str(home),
                '--base-url', 'http://127.0.0.1:8765', '--allow-loopback-http', '--apply', '--json',
            ])
            self.assertEqual(code, 0, errors)
            mcp = json.loads((home / '.claude.json').read_text(encoding='utf-8'))
            self.assertEqual(mcp['mcpServers']['graphstead']['url'], 'http://127.0.0.1:8765')

    def test_raw_token_cli_flag_does_not_exist_and_unknown_values_are_not_echoed(self):
        options = set()
        for action in self.installer.build_parser()._actions:
            options.update(action.option_strings)
        self.assertIn('--token-env', options)
        for forbidden in ('--token', '--api-token', '--secret', '--bearer-token'):
            self.assertNotIn(forbidden, options)

        secret = 'sk-ant-' + 'api03-' + 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4'
        with tempfile.TemporaryDirectory() as directory:
            home = Path(directory)
            errors = io.StringIO()
            with self.assertRaises(SystemExit) as caught:
                with contextlib.redirect_stderr(errors):
                    self.installer.main([
                        '--client', 'claude', '--target-home', str(home),
                        '--base-url', self.BASE_URL, '--token', secret,
                    ])
            self.assertEqual(caught.exception.code, 2)
            self.assertNotIn(secret, errors.getvalue())
            self.assertEqual(list(home.iterdir()), [])

    def test_installed_allowlists_are_exact_five_read_only_tools(self):
        installer_text = INSTALLER.read_text(encoding='utf-8')
        self.assertNotIn('list_collections', installer_text)
        self.assertNotIn('list_databases', installer_text)
        self.assertEqual(len(CAPTURE_ALLOWLIST), 5)
        for client in self.CLIENTS:
            with self.subTest(client=client), tempfile.TemporaryDirectory() as directory:
                home = Path(directory)
                self.seed_unrelated(home, client)
                token_env = self.TOKEN_ENV
                code, output, errors = self.run_installer([
                    '--client', client, '--target-home', str(home), '--base-url', self.BASE_URL,
                    '--token-env', token_env, '--apply', '--json',
                ])
                self.assertEqual(code, 0, errors)
                if client == 'claude':
                    settings = json.loads((home / '.claude' / 'settings.json').read_text(encoding='utf-8'))
                    graphstead_allow = [
                        item.removeprefix('mcp__graphstead__')
                        for item in settings['permissions']['allow']
                        if item.startswith('mcp__graphstead__')
                    ]
                    self.assertEqual(graphstead_allow, CAPTURE_ALLOWLIST)
                    self.assertIn('Bash(ls)', settings['permissions']['allow'])
                elif client == 'codex':
                    parsed = tomllib.loads((home / '.codex' / 'config.toml').read_text(encoding='utf-8'))
                    self.assertEqual(parsed['mcp_servers']['graphstead']['enabled_tools'], CAPTURE_ALLOWLIST)
                    self.assertEqual(parsed['mcp_servers']['graphstead']['bearer_token_env_var'], token_env)
                else:
                    settings = json.loads((home / '.gemini' / 'settings.json').read_text(encoding='utf-8'))
                    self.assertEqual(settings['mcpServers']['graphstead']['includeTools'], CAPTURE_ALLOWLIST)

    def test_uninstall_dry_run_and_apply_preserve_unrelated_config_and_index(self):
        for client in self.CLIENTS:
            with self.subTest(client=client), tempfile.TemporaryDirectory() as directory:
                home = Path(directory)
                self.seed_unrelated(home, client)
                index = self.seed_index(home)
                install_args = [
                    '--client', client, '--target-home', str(home), '--base-url', self.BASE_URL,
                    '--apply', '--json',
                ]
                self.assertEqual(self.run_installer(install_args)[0], 0)
                paths = self.client_paths(home, client)
                self.assertTrue(paths['skill'].exists())
                self.assertTrue(paths['guard'].exists())
                index_content = index.read_bytes()

                uninstall_args = ['--client', client, '--target-home', str(home), '--uninstall', '--json']
                code, output, errors = self.run_installer(uninstall_args)
                self.assertEqual(code, 0, errors)
                summary = json.loads(output)
                self.assertEqual(summary['mode'], 'dry_run')
                self.assertGreater(summary['changed'], 0)
                self.assertTrue(paths['skill'].exists())
                self.assertTrue(paths['guard'].exists())
                self.assertEqual(index.read_bytes(), index_content)

                code, output, errors = self.run_installer(uninstall_args + ['--apply'])
                self.assertEqual(code, 0, errors)
                summary = json.loads(output)
                self.assertEqual(summary['mode'], 'apply')
                self.assertGreater(summary['changed'], 0)
                self.assertFalse(paths['skill'].exists())
                self.assertFalse(paths['guard'].exists())
                self.assertFalse(paths['skill'].parent.exists())
                self.assertFalse((home / '.graphstead' / 'manifest.json').exists())
                self.assertEqual(index.read_bytes(), index_content)
                self.assert_mode_600(index)

                if client == 'claude':
                    mcp = json.loads((home / '.claude.json').read_text(encoding='utf-8'))
                    self.assertNotIn('graphstead', mcp['mcpServers'])
                    self.assertIn('other', mcp['mcpServers'])
                    self.assertEqual(mcp['theme'], 'dark')
                    settings = json.loads((home / '.claude' / 'settings.json').read_text(encoding='utf-8'))
                    self.assertEqual(settings['enabledMcpjsonServers'], ['other'])
                    self.assertEqual(settings['permissions']['allow'], ['Bash(ls)'])
                    self.assertEqual(settings['env'], {'KEEP': '1'})
                elif client == 'codex':
                    text = (home / '.codex' / 'config.toml').read_text(encoding='utf-8')
                    self.assertNotIn('graphstead', text)
                    parsed = tomllib.loads(text)
                    self.assertEqual(parsed['model'], 'keep-model')
                    self.assertIn('other', parsed['mcp_servers'])
                    self.assertNotIn('graphstead', parsed['mcp_servers'])
                else:
                    settings = json.loads((home / '.gemini' / 'settings.json').read_text(encoding='utf-8'))
                    self.assertEqual(settings['mcpServers'].keys() - {'graphstead'}, {'other'})
                    self.assertNotIn('graphstead', settings['mcpServers'])
                    self.assertEqual(settings['theme'], 'light')

                code, output, errors = self.run_installer(uninstall_args + ['--apply'])
                self.assertEqual(code, 0, errors)
                self.assertEqual(json.loads(output)['changed'], 0)
                self.assertEqual(index.read_bytes(), index_content)

    def test_uninstall_removes_only_graphstead_owned_files_and_preserves_sibling_files(self):
        with tempfile.TemporaryDirectory() as directory:
            home = Path(directory)
            self.assertEqual(self.run_installer([
                '--client', 'gemini', '--target-home', str(home), '--base-url', self.BASE_URL,
                '--apply', '--json',
            ])[0], 0)
            paths = self.client_paths(home, 'gemini')
            sibling = paths['skill'].parent / 'keep.txt'
            sibling.write_text('user file\n', encoding='utf-8')
            self.assertEqual(self.run_installer([
                '--client', 'gemini', '--target-home', str(home), '--uninstall', '--apply', '--json',
            ])[0], 0)
            self.assertFalse((home / '.gemini' / 'settings.json').exists())
            self.assertFalse(paths['skill'].exists())
            self.assertFalse(paths['guard'].exists())
            self.assertEqual(sibling.read_text(encoding='utf-8'), 'user file\n')
            self.assertTrue(paths['index'].exists())

        with tempfile.TemporaryDirectory() as directory:
            home = Path(directory)
            self.assertEqual(self.run_installer([
                '--client', 'claude', '--target-home', str(home), '--base-url', self.BASE_URL,
                '--apply', '--json',
            ])[0], 0)
            paths = self.client_paths(home, 'claude')
            paths['skill'].write_text('unrelated user content\n', encoding='utf-8')
            before = self.snapshot_tree(home)
            code, output, errors = self.run_installer([
                '--client', 'claude', '--target-home', str(home), '--uninstall', '--apply', '--json',
            ])
            self.assertNotEqual(code, 0)
            self.assertEqual(self.snapshot_tree(home), before)

    def test_installer_is_stdlib_only_and_makes_no_network_or_socket_calls(self):
        tree = ast.parse(INSTALLER.read_text(encoding='utf-8'))
        forbidden = {'socket', 'ssl', 'urllib', 'http', 'requests', 'httpx', 'aiohttp', 'ftplib', 'smtplib'}
        imports = set()
        for node in ast.walk(tree):
            if isinstance(node, ast.Import):
                imports.update(alias.name.split('.')[0] for alias in node.names)
            elif isinstance(node, ast.ImportFrom) and node.module:
                imports.add(node.module.split('.')[0])
        self.assertFalse(imports & forbidden, imports & forbidden)
        self.assertNotIn('rag.sanhouse.kr', INSTALLER.read_text(encoding='utf-8'))

        def deny(*args, **kwargs):
            raise AssertionError('network/socket access attempted')

        with patch.object(socket, 'socket', side_effect=deny), \
                patch.object(socket, 'create_connection', side_effect=deny), \
                patch.object(socket, 'socketpair', side_effect=deny):
            for client in self.CLIENTS:
                with tempfile.TemporaryDirectory() as directory:
                    home = Path(directory)
                    code, output, errors = self.run_installer([
                        '--client', client, '--target-home', str(home),
                        '--base-url', self.BASE_URL, '--apply', '--json',
                    ])
                    self.assertEqual(code, 0, errors)
                    self.assertTrue(json.loads(output)['ok'])


    def test_manual_claude_and_gemini_entries_fail_closed_on_apply_and_uninstall(self):
        manual_entry = {
            'type': 'http',
            'url': 'https://manual.invalid/mcp',
            'headers': {'Authorization': 'Bearer ${MANUAL_TOKEN}'},
        }
        manual_gemini = {
            'httpUrl': 'https://manual.invalid/mcp',
            'headers': {'Authorization': 'Bearer ${MANUAL_TOKEN}'},
            'includeTools': CAPTURE_ALLOWLIST,
            'trust': False,
            'timeout': 30000,
        }
        cases = [
            ('claude', '.claude.json', json.dumps({
                'mcpServers': {'graphstead': manual_entry},
                'theme': 'dark',
            })),
            ('gemini', '.gemini/settings.json', json.dumps({
                'mcpServers': {'graphstead': manual_gemini},
                'theme': 'light',
            })),
            ('codex', '.codex/config.toml', (
                '[mcp_servers.graphstead]\n'
                'url = "https://manual.invalid/mcp"\n'
                'bearer_token_env_var = "MANUAL_TOKEN"\n'
                'enabled_tools = ["list_notes", "search", "read", "backlinks", "links"]\n'
                'startup_timeout_sec = 10\n'
                'tool_timeout_sec = 30\n'
            )),
        ]
        for client, relative, content in cases:
            with self.subTest(client=client), tempfile.TemporaryDirectory() as directory:
                home = Path(directory)
                path = home / relative
                path.parent.mkdir(parents=True, exist_ok=True)
                path.write_text(content, encoding='utf-8')
                before = self.snapshot_tree(home)
                for extra in (['--apply'], ['--uninstall', '--apply']):
                    code, output, errors = self.run_installer([
                        '--client', client, '--target-home', str(home), '--base-url', self.BASE_URL,
                        '--token-env', 'GRAPHSTEAD_TEST_TOKEN', '--json',
                    ] + extra)
                    self.assertNotEqual(code, 0)
                    self.assertFalse(json.loads(output)['ok'])
                    self.assertEqual(self.snapshot_tree(home), before)

    def test_manual_skill_and_guard_files_fail_closed_without_manifest(self):
        manual_files = [
            ('skill', '---\nname: graphstead-work-capture\n---\nmanual skill\n'),
            ('guard', '# Deterministic local pre-capture guard for Graphstead work capture.\nprint("manual")\n'),
        ]
        for key, content in manual_files:
            with self.subTest(file=key), tempfile.TemporaryDirectory() as directory:
                home = Path(directory)
                path = self.client_paths(home, 'claude')[key]
                path.parent.mkdir(parents=True, exist_ok=True)
                path.write_text(content, encoding='utf-8')
                before = self.snapshot_tree(home)
                for extra in (['--apply'], ['--uninstall', '--apply']):
                    code, output, errors = self.run_installer([
                        '--client', 'claude', '--target-home', str(home), '--base-url', self.BASE_URL,
                        '--json',
                    ] + extra)
                    self.assertNotEqual(code, 0)
                    self.assertFalse(json.loads(output)['ok'])
                    self.assertEqual(self.snapshot_tree(home), before)

    def test_locally_edited_skill_and_guard_fail_closed_on_apply_and_uninstall(self):
        for client in self.CLIENTS:
            for key in ('skill', 'guard'):
                with self.subTest(client=client, file=key), tempfile.TemporaryDirectory() as directory:
                    home = Path(directory)
                    install_args = [
                        '--client', client, '--target-home', str(home), '--base-url', self.BASE_URL,
                        '--apply', '--json',
                    ]
                    code, output, errors = self.run_installer(install_args)
                    self.assertEqual(code, 0, errors)
                    path = self.client_paths(home, client)[key]
                    path.write_text(path.read_text(encoding='utf-8') + '\n# local edit\n', encoding='utf-8')
                    before = self.snapshot_tree(home)
                    for extra in (install_args, [
                        '--client', client, '--target-home', str(home), '--uninstall', '--apply', '--json',
                    ]):
                        code, output, errors = self.run_installer(extra)
                        self.assertNotEqual(code, 0)
                        self.assertFalse(json.loads(output)['ok'])
                        self.assertEqual(self.snapshot_tree(home), before)

    def test_codex_table_boundary_safety_rejects_trailing_keys_and_inner_tables(self):
        for name, mutation in (
            ('trailing key', lambda text: text + 'enabled = false\n'),
            ('inner table', lambda text: text.replace(
                self.installer.CODEX_BLOCK_END,
                '[unrelated]\nkeep = true\n' + self.installer.CODEX_BLOCK_END,
            )),
        ):
            with self.subTest(case=name), tempfile.TemporaryDirectory() as directory:
                home = Path(directory)
                self.seed_unrelated(home, 'codex')
                install_args = [
                    '--client', 'codex', '--target-home', str(home), '--base-url', self.BASE_URL,
                    '--apply', '--json',
                ]
                code, output, errors = self.run_installer(install_args)
                self.assertEqual(code, 0, errors)
                config_path = home / '.codex' / 'config.toml'
                config_path.write_text(mutation(config_path.read_text(encoding='utf-8')), encoding='utf-8')
                before = self.snapshot_tree(home)
                for args in (
                    install_args,
                    ['--client', 'codex', '--target-home', str(home), '--uninstall', '--apply', '--json'],
                ):
                    code, output, errors = self.run_installer(args)
                    self.assertNotEqual(code, 0)
                    self.assertFalse(json.loads(output)['ok'])
                    self.assertEqual(self.snapshot_tree(home), before)

    def test_claude_permissions_reject_conflicts_and_preserve_unowned_entries(self):
        conflicting = [
            {'permissions': {'allow': ['Bash(ls)', 'mcp__graphstead__list_collections']}},
            {'permissions': {'allow': ['mcp__graphstead__list_notes']}},
            {'enabledMcpjsonServers': ['graphstead']},
        ]
        for settings in conflicting:
            with self.subTest(settings=settings), tempfile.TemporaryDirectory() as directory:
                home = Path(directory)
                path = home / '.claude' / 'settings.json'
                path.parent.mkdir(parents=True)
                path.write_text(json.dumps(settings), encoding='utf-8')
                before = self.snapshot_tree(home)
                code, output, errors = self.run_installer([
                    '--client', 'claude', '--target-home', str(home), '--base-url', self.BASE_URL,
                    '--apply', '--json',
                ])
                self.assertNotEqual(code, 0)
                self.assertFalse(json.loads(output)['ok'])
                self.assertEqual(self.snapshot_tree(home), before)

        with tempfile.TemporaryDirectory() as directory:
            home = Path(directory)
            self.seed_unrelated(home, 'claude')
            install_args = [
                '--client', 'claude', '--target-home', str(home), '--base-url', self.BASE_URL,
                '--apply', '--json',
            ]
            self.assertEqual(self.run_installer(install_args)[0], 0)
            settings_path = home / '.claude' / 'settings.json'
            settings = json.loads(settings_path.read_text(encoding='utf-8'))
            settings['permissions']['allow'].append('mcp__graphstead__list_collections')
            settings['permissions']['allow'].append('mcp__other__read')
            settings_path.write_text(json.dumps(settings, indent=2) + '\n', encoding='utf-8')
            code, output, errors = self.run_installer([
                '--client', 'claude', '--target-home', str(home), '--uninstall', '--apply', '--json',
            ])
            self.assertEqual(code, 0, errors)
            settings = json.loads(settings_path.read_text(encoding='utf-8'))
            self.assertEqual(settings['enabledMcpjsonServers'], ['other'])
            self.assertIn('Bash(ls)', settings['permissions']['allow'])
            self.assertIn('mcp__graphstead__list_collections', settings['permissions']['allow'])
            self.assertIn('mcp__other__read', settings['permissions']['allow'])
            for owned in self.installer.OWNED_PERMISSIONS:
                self.assertNotIn(owned, settings['permissions']['allow'])

    def test_target_home_symlink_and_symlink_ancestor_rejected_before_planning(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            real_home = root / 'real-home'
            real_home.mkdir()
            linked_home = root / 'linked-home'
            linked_home.symlink_to(real_home, target_is_directory=True)
            before = self.snapshot_tree(real_home)
            for extra in ([], ['--apply']):
                code, output, errors = self.run_installer([
                    '--client', 'claude', '--target-home', str(linked_home),
                    '--base-url', self.BASE_URL, '--json',
                ] + extra)
                self.assertEqual(code, 3)
                self.assertFalse(json.loads(output)['ok'])
                self.assertEqual(self.snapshot_tree(real_home), before)

            real_parent = root / 'real-parent'
            child = real_parent / 'child'
            child.mkdir(parents=True)
            linked_parent = root / 'linked-parent'
            linked_parent.symlink_to(real_parent, target_is_directory=True)
            ancestor_home = linked_parent / 'child'
            before_child = self.snapshot_tree(child)
            for extra in ([], ['--apply']):
                code, output, errors = self.run_installer([
                    '--client', 'gemini', '--target-home', str(ancestor_home),
                    '--base-url', self.BASE_URL, '--json',
                ] + extra)
                self.assertEqual(code, 3)
                self.assertFalse(json.loads(output)['ok'])
                self.assertEqual(self.snapshot_tree(child), before_child)

    def test_existing_index_hardlink_and_permissive_mode_are_rejected(self):
        with tempfile.TemporaryDirectory() as directory:
            home = Path(directory)
            index = self.seed_index(home)
            linked = home / 'index-hardlink.txt'
            os.link(index, linked)
            before = self.snapshot_tree(home)
            for extra in ([], ['--apply'], ['--uninstall', '--apply']):
                code, output, errors = self.run_installer([
                    '--client', 'claude', '--target-home', str(home), '--base-url', self.BASE_URL,
                    '--json',
                ] + extra)
                self.assertNotEqual(code, 0)
                self.assertFalse(json.loads(output)['ok'])
                self.assertEqual(self.snapshot_tree(home), before)

        with tempfile.TemporaryDirectory() as directory:
            home = Path(directory)
            index = self.seed_index(home)
            os.chmod(index, 0o644)
            before = self.snapshot_tree(home)
            for extra in ([], ['--apply'], ['--uninstall', '--apply']):
                code, output, errors = self.run_installer([
                    '--client', 'claude', '--target-home', str(home), '--base-url', self.BASE_URL,
                    '--json',
                ] + extra)
                self.assertNotEqual(code, 0)
                self.assertFalse(json.loads(output)['ok'])
                self.assertEqual(self.snapshot_tree(home), before)

        with tempfile.TemporaryDirectory() as directory:
            home = Path(directory)
            index = home / '.graphstead' / 'capture-keys.txt'
            index.parent.mkdir(parents=True)
            index.write_bytes(b'keep-existing\n')
            os.chmod(index, 0o600)
            with self.assertRaises(self.installer.InstallerError):
                self.installer._create_empty_index_exclusive(home, index)
            self.assertEqual(index.read_bytes(), b'keep-existing\n')

    def test_strict_json_rejects_nonstandard_constants_and_duplicate_keys(self):
        cases = [
            ('claude', '.claude.json', '{"mcpServers": NaN}'),
            ('claude', '.claude.json', '{"mcpServers": Infinity}'),
            ('claude', '.claude.json', '{"mcpServers": -Infinity}'),
            ('claude', '.claude/settings.json', '{"permissions": {"allow": [], "allow": []}}'),
            ('gemini', '.gemini/settings.json', '{"mcpServers": {}, "theme": "a", "theme": "b"}'),
        ]
        for client, relative, content in cases:
            with self.subTest(client=client, relative=relative, content=content), \
                    tempfile.TemporaryDirectory() as directory:
                home = Path(directory)
                path = home / relative
                path.parent.mkdir(parents=True, exist_ok=True)
                path.write_text(content, encoding='utf-8')
                before = self.snapshot_tree(home)
                code, output, errors = self.run_installer([
                    '--client', client, '--target-home', str(home), '--base-url', self.BASE_URL,
                    '--apply', '--json',
                ])
                self.assertNotEqual(code, 0)
                self.assertFalse(json.loads(output)['ok'])
                self.assertEqual(self.snapshot_tree(home), before)

        with tempfile.TemporaryDirectory() as directory:
            home = Path(directory)
            manifest = home / '.graphstead' / 'manifest.json'
            manifest.parent.mkdir(parents=True)
            manifest.write_text('{"version": 1, "clients": {}, "clients": {}}', encoding='utf-8')
            os.chmod(manifest, 0o600)
            before = self.snapshot_tree(home)
            code, output, errors = self.run_installer([
                '--client', 'claude', '--target-home', str(home), '--base-url', self.BASE_URL,
                '--apply', '--json',
            ])
            self.assertNotEqual(code, 0)
            self.assertEqual(self.snapshot_tree(home), before)

    def test_codex_roundtrip_preserves_comments_whitespace_and_classifies_layout_errors(self):
        roundtrips = [
            ('comment without newline', b'# user comment'),
            ('whitespace only', b'  \n\t'),
            ('empty existing file', b''),
        ]
        for name, original in roundtrips:
            with self.subTest(case=name), tempfile.TemporaryDirectory() as directory:
                home = Path(directory)
                config_path = home / '.codex' / 'config.toml'
                config_path.parent.mkdir(parents=True)
                config_path.write_bytes(original)
                code, output, errors = self.run_installer([
                    '--client', 'codex', '--target-home', str(home), '--base-url', self.BASE_URL,
                    '--apply', '--json',
                ])
                self.assertEqual(code, 0, errors)
                code, output, errors = self.run_installer([
                    '--client', 'codex', '--target-home', str(home), '--uninstall', '--apply', '--json',
                ])
                self.assertEqual(code, 0, errors)
                self.assertTrue(config_path.exists())
                self.assertEqual(config_path.read_bytes(), original)

        with tempfile.TemporaryDirectory() as directory:
            home = Path(directory)
            config_path = home / '.codex' / 'config.toml'
            config_path.parent.mkdir(parents=True)
            config_path.write_text('mcp_servers = { other = { command = "keep" } }\n', encoding='utf-8')
            before = self.snapshot_tree(home)
            code, output, errors = self.run_installer([
                '--client', 'codex', '--target-home', str(home), '--base-url', self.BASE_URL,
                '--apply', '--json',
            ])
            self.assertNotEqual(code, 0)
            error = json.loads(output)['error']
            self.assertIn('unsupported', error)
            self.assertNotIn('malformed', error)
            self.assertEqual(self.snapshot_tree(home), before)

        with tempfile.TemporaryDirectory() as directory:
            home = Path(directory)
            config_path = home / '.codex' / 'config.toml'
            config_path.parent.mkdir(parents=True)
            config_path.write_text('[mcp_servers.graphstead\n', encoding='utf-8')
            before = self.snapshot_tree(home)
            code, output, errors = self.run_installer([
                '--client', 'codex', '--target-home', str(home), '--base-url', self.BASE_URL,
                '--apply', '--json',
            ])
            self.assertNotEqual(code, 0)
            error = json.loads(output)['error']
            self.assertIn('malformed', error)
            self.assertNotIn('unsupported', error)
            self.assertEqual(self.snapshot_tree(home), before)

    def test_url_validation_rejects_bracketed_dns_and_unicode_controls(self):
        invalid = [
            'https://[example.com]',
            'https://[graphstead.invalid]:443',
            'https://[not:ipv6]',
            'https://[::1',
            'https://graphstead.invalid/\u0085',
            'https://graphstead.invalid/\u00a0',
            'https://graphstead.invalid/\u2028',
            'https://graphstead.invalid/\u200b',
        ]
        for url in invalid:
            with self.subTest(url=url):
                with self.assertRaises(self.installer.InstallerError):
                    self.installer.validate_base_url(url, False)
        self.assertEqual(
            self.installer.validate_base_url('https://[2001:db8::1]/mcp', False),
            'https://[2001:db8::1]/mcp',
        )
        with tempfile.TemporaryDirectory() as directory:
            home = Path(directory)
            code, output, errors = self.run_installer([
                '--client', 'claude', '--target-home', str(home),
                '--base-url', 'https://[example.com]/mcp', '--apply', '--json',
            ])
            self.assertNotEqual(code, 0)
            self.assertEqual(list(home.iterdir()), [])

    def test_manifest_preserves_other_clients_and_index_creation_is_exclusive(self):
        with tempfile.TemporaryDirectory() as directory:
            home = Path(directory)
            for client in ('claude', 'gemini'):
                code, output, errors = self.run_installer([
                    '--client', client, '--target-home', str(home), '--base-url', self.BASE_URL,
                    '--apply', '--json',
                ])
                self.assertEqual(code, 0, errors)
            index = self.client_paths(home, 'claude')['index']
            os.chmod(index, 0o600)
            index.write_text('b' * 64 + '\n', encoding='utf-8')
            code, output, errors = self.run_installer([
                '--client', 'claude', '--target-home', str(home), '--uninstall', '--apply', '--json',
            ])
            self.assertEqual(code, 0, errors)
            manifest = json.loads((home / '.graphstead' / 'manifest.json').read_text(encoding='utf-8'))
            self.assertNotIn('claude', manifest['clients'])
            self.assertIn('gemini', manifest['clients'])
            self.assertFalse((home / '.claude.json').exists())
            self.assertFalse(self.client_paths(home, 'claude')['skill'].exists())
            self.assertTrue(self.client_paths(home, 'gemini')['skill'].exists())
            self.assertIn('graphstead', json.loads(
                (home / '.gemini' / 'settings.json').read_text(encoding='utf-8'),
            )['mcpServers'])
            self.assertEqual(index.read_text(encoding='utf-8'), 'b' * 64 + '\n')
            self.assert_mode_600(index)


    def test_partial_failure_rollback_and_recovery_with_readonly_graphstead_dir(self):
        for client in self.CLIENTS:
            with self.subTest(client=client), tempfile.TemporaryDirectory() as directory:
                home = Path(directory)
                graphstead = home / '.graphstead'
                graphstead.mkdir()
                os.chmod(graphstead, 0o500)
                install_args = [
                    '--client', client, '--target-home', str(home), '--base-url', self.BASE_URL,
                    '--apply', '--json',
                ]
                before_install_failure = self.snapshot_tree(home)
                code, output, errors = self.run_installer(install_args)
                self.assertNotEqual(code, 0)
                self.assertFalse(json.loads(output)['ok'])
                self.assertNotIn('Traceback', output + errors)
                self.assertEqual(self.snapshot_tree(home), before_install_failure)

                os.chmod(graphstead, 0o700)
                code, output, errors = self.run_installer(install_args)
                self.assertEqual(code, 0, errors)
                self.assertTrue(json.loads(output)['ok'])
                paths = self.client_paths(home, client)
                self.assertTrue(paths['skill'].exists())
                self.assertTrue(paths['guard'].exists())
                self.assertTrue(paths['index'].exists())
                self.assertTrue((home / '.graphstead' / 'manifest.json').exists())

                os.chmod(graphstead, 0o500)
                uninstall_args = [
                    '--client', client, '--target-home', str(home), '--uninstall', '--apply', '--json',
                ]
                before_uninstall_failure = self.snapshot_tree(home)
                code, output, errors = self.run_installer(uninstall_args)
                self.assertNotEqual(code, 0)
                self.assertFalse(json.loads(output)['ok'])
                self.assertNotIn('Traceback', output + errors)
                self.assertEqual(self.snapshot_tree(home), before_uninstall_failure)

                os.chmod(graphstead, 0o700)
                code, output, errors = self.run_installer(uninstall_args)
                self.assertEqual(code, 0, errors)
                self.assertTrue(json.loads(output)['ok'])
                self.assertFalse(paths['skill'].exists())
                self.assertFalse(paths['guard'].exists())
                self.assertFalse((home / '.graphstead' / 'manifest.json').exists())
                self.assertTrue(paths['index'].exists())
                if client == 'claude':
                    self.assertFalse((home / '.claude.json').exists())
                    self.assertFalse((home / '.claude' / 'settings.json').exists())
                elif client == 'codex':
                    self.assertFalse((home / '.codex' / 'config.toml').exists())
                else:
                    self.assertFalse((home / '.gemini' / 'settings.json').exists())

    def test_claude_owned_grant_and_enablement_must_remain_exactly_once(self):
        mutations = {
            'removed grant': lambda settings: settings['permissions']['allow'].remove('mcp__graphstead__read'),
            'removed enablement': lambda settings: settings['enabledMcpjsonServers'].remove('graphstead'),
            'duplicated grant': lambda settings: settings['permissions']['allow'].append('mcp__graphstead__list_notes'),
            'duplicated enablement': lambda settings: settings['enabledMcpjsonServers'].append('graphstead'),
        }
        for name, mutate in mutations.items():
            with self.subTest(case=name), tempfile.TemporaryDirectory() as directory:
                home = Path(directory)
                install_args = [
                    '--client', 'claude', '--target-home', str(home), '--base-url', self.BASE_URL,
                    '--apply', '--json',
                ]
                code, output, errors = self.run_installer(install_args)
                self.assertEqual(code, 0, errors)
                settings_path = home / '.claude' / 'settings.json'
                settings = json.loads(settings_path.read_text(encoding='utf-8'))
                mutate(settings)
                settings_path.write_text(json.dumps(settings, indent=2) + '\n', encoding='utf-8')
                before = self.snapshot_tree(home)
                for args in (
                    install_args,
                    ['--client', 'claude', '--target-home', str(home), '--uninstall', '--apply', '--json'],
                ):
                    code, output, errors = self.run_installer(args)
                    self.assertNotEqual(code, 0)
                    self.assertFalse(json.loads(output)['ok'])
                    self.assertEqual(self.snapshot_tree(home), before)

    def test_strict_json_rejects_nonfinite_float_overflow_and_boolean_manifest_version(self):
        cases = [
            ('claude', '.claude.json', '{"mcpServers": {}, "theme": 1e400}'),
            ('gemini', '.gemini/settings.json', '{"mcpServers": {}, "theme": 1e400}'),
        ]
        for client, relative, content in cases:
            with self.subTest(client=client), tempfile.TemporaryDirectory() as directory:
                home = Path(directory)
                path = home / relative
                path.parent.mkdir(parents=True, exist_ok=True)
                path.write_text(content, encoding='utf-8')
                before = self.snapshot_tree(home)
                for extra in (['--apply'], ['--uninstall', '--apply']):
                    code, output, errors = self.run_installer([
                        '--client', client, '--target-home', str(home), '--base-url', self.BASE_URL,
                        '--json',
                    ] + extra)
                    self.assertNotEqual(code, 0)
                    self.assertFalse(json.loads(output)['ok'])
                    self.assertEqual(self.snapshot_tree(home), before)
                    self.assertNotIn('Infinity', path.read_text(encoding='utf-8'))

        with tempfile.TemporaryDirectory() as directory:
            home = Path(directory)
            manifest = home / '.graphstead' / 'manifest.json'
            manifest.parent.mkdir(parents=True)
            manifest.write_text('{"version": true, "clients": {}}', encoding='utf-8')
            os.chmod(manifest, 0o600)
            before = self.snapshot_tree(home)
            for extra in (['--apply'], ['--uninstall', '--apply']):
                code, output, errors = self.run_installer([
                    '--client', 'claude', '--target-home', str(home), '--base-url', self.BASE_URL,
                    '--json',
                ] + extra)
                self.assertNotEqual(code, 0)
                self.assertFalse(json.loads(output)['ok'])
                self.assertEqual(self.snapshot_tree(home), before)

    def test_explicit_null_or_nonobject_graphstead_entries_fail_closed(self):
        for client, relative in (
            ('claude', '.claude.json'),
            ('gemini', '.gemini/settings.json'),
        ):
            for value in (None, [], 'manual'):
                with self.subTest(client=client, value=value), tempfile.TemporaryDirectory() as directory:
                    home = Path(directory)
                    path = home / relative
                    path.parent.mkdir(parents=True, exist_ok=True)
                    path.write_text(json.dumps({
                        'mcpServers': {'graphstead': value},
                        'theme': 'keep',
                    }), encoding='utf-8')
                    before = self.snapshot_tree(home)
                    for extra in (['--apply'], ['--uninstall', '--apply']):
                        code, output, errors = self.run_installer([
                            '--client', client, '--target-home', str(home),
                            '--base-url', self.BASE_URL, '--json',
                        ] + extra)
                        self.assertNotEqual(code, 0)
                        self.assertFalse(json.loads(output)['ok'])
                        self.assertEqual(self.snapshot_tree(home), before)

    def test_preexisting_empty_json_files_and_containers_survive_install_and_uninstall(self):
        with tempfile.TemporaryDirectory() as directory:
            home = Path(directory)
            mcp_path = home / '.claude.json'
            settings_path = home / '.claude' / 'settings.json'
            settings_path.parent.mkdir(parents=True)
            mcp_path.write_text(json.dumps({'mcpServers': {}}), encoding='utf-8')
            settings_path.write_text(json.dumps({
                'enabledMcpjsonServers': [],
                'permissions': {'allow': []},
            }), encoding='utf-8')
            for extra in (['--apply'], ['--uninstall', '--apply']):
                code, output, errors = self.run_installer([
                    '--client', 'claude', '--target-home', str(home),
                    '--base-url', self.BASE_URL, '--json',
                ] + extra)
                self.assertEqual(code, 0, errors)
            self.assertEqual(json.loads(mcp_path.read_text(encoding='utf-8')), {'mcpServers': {}})
            self.assertEqual(json.loads(settings_path.read_text(encoding='utf-8')), {
                'enabledMcpjsonServers': [],
                'permissions': {'allow': []},
            })

        for client, relative in (
            ('claude', '.claude.json'),
            ('gemini', '.gemini/settings.json'),
        ):
            with self.subTest(client=client), tempfile.TemporaryDirectory() as directory:
                home = Path(directory)
                path = home / relative
                path.parent.mkdir(parents=True, exist_ok=True)
                path.write_text(json.dumps({}), encoding='utf-8')
                for extra in (['--apply'], ['--uninstall', '--apply']):
                    code, output, errors = self.run_installer([
                        '--client', client, '--target-home', str(home),
                        '--base-url', self.BASE_URL, '--json',
                    ] + extra)
                    self.assertEqual(code, 0, errors)
                self.assertTrue(path.exists())
                self.assertEqual(json.loads(path.read_text(encoding='utf-8')), {})

        with tempfile.TemporaryDirectory() as directory:
            home = Path(directory)
            settings_path = home / '.gemini' / 'settings.json'
            settings_path.parent.mkdir(parents=True)
            settings_path.write_text(json.dumps({'mcpServers': {}}), encoding='utf-8')
            for extra in (['--apply'], ['--uninstall', '--apply']):
                code, output, errors = self.run_installer([
                    '--client', 'gemini', '--target-home', str(home),
                    '--base-url', self.BASE_URL, '--json',
                ] + extra)
                self.assertEqual(code, 0, errors)
            self.assertEqual(json.loads(settings_path.read_text(encoding='utf-8')), {'mcpServers': {}})

    def test_codex_uninstall_keeps_separator_before_appended_user_content(self):
        with tempfile.TemporaryDirectory() as directory:
            home = Path(directory)
            config_path = home / '.codex' / 'config.toml'
            config_path.parent.mkdir(parents=True)
            config_path.write_text('model="keep"', encoding='utf-8')
            code, output, errors = self.run_installer([
                '--client', 'codex', '--target-home', str(home), '--base-url', self.BASE_URL,
                '--apply', '--json',
            ])
            self.assertEqual(code, 0, errors)
            installed = config_path.read_text(encoding='utf-8')
            config_path.write_text(
                installed + '[mcp_servers.other]\nurl = "https://other.invalid"\n',
                encoding='utf-8',
            )
            code, output, errors = self.run_installer([
                '--client', 'codex', '--target-home', str(home), '--uninstall', '--apply', '--json',
            ])
            self.assertEqual(code, 0, errors)
            text = config_path.read_text(encoding='utf-8')
            self.assertNotIn('model="keep"[', text)
            self.assertTrue(text.startswith('model="keep"\n[mcp_servers.other]\n'))
            parsed = tomllib.loads(text)
            self.assertEqual(parsed['model'], 'keep')
            self.assertEqual(parsed['mcp_servers']['other']['url'], 'https://other.invalid')
            self.assertNotIn('graphstead', parsed['mcp_servers'])

    def test_rollback_restores_applied_changes_on_publish_and_delete_failures(self):
        with tempfile.TemporaryDirectory() as directory:
            home = Path(directory)
            before = self.snapshot_tree(home)
            real_replace = os.replace
            calls = {'count': 0}

            def flaky_replace(source, destination):
                calls['count'] += 1
                if calls['count'] == 3:
                    raise PermissionError('synthetic publish failure')
                return real_replace(source, destination)

            with patch.object(self.installer.os, 'replace', side_effect=flaky_replace):
                code, output, errors = self.run_installer([
                    '--client', 'claude', '--target-home', str(home),
                    '--base-url', self.BASE_URL, '--apply', '--json',
                ])
            self.assertNotEqual(code, 0)
            self.assertFalse(json.loads(output)['ok'])
            self.assertNotIn('Traceback', output + errors)
            self.assertEqual(self.snapshot_tree(home), before)

        with tempfile.TemporaryDirectory() as directory:
            home = Path(directory)
            self.seed_unrelated(home, 'claude')
            install_args = [
                '--client', 'claude', '--target-home', str(home), '--base-url', self.BASE_URL,
                '--apply', '--json',
            ]
            self.assertEqual(self.run_installer(install_args)[0], 0)
            before = self.snapshot_tree(home)
            real_unlink = os.unlink
            calls = {'count': 0}

            def flaky_unlink(path):
                calls['count'] += 1
                if calls['count'] == 2:
                    raise PermissionError('synthetic delete failure')
                return real_unlink(path)

            uninstall_args = [
                '--client', 'claude', '--target-home', str(home), '--uninstall', '--apply', '--json',
            ]
            with patch.object(self.installer.os, 'unlink', side_effect=flaky_unlink):
                code, output, errors = self.run_installer(uninstall_args)
            self.assertNotEqual(code, 0)
            self.assertFalse(json.loads(output)['ok'])
            self.assertNotIn('Traceback', output + errors)
            self.assertEqual(self.snapshot_tree(home), before)
            code, output, errors = self.run_installer(uninstall_args)
            self.assertEqual(code, 0, errors)
            self.assertTrue(json.loads(output)['ok'])

    def test_keyboard_interrupt_during_install_and_uninstall_rolls_back_all_clients(self):
        for client in self.CLIENTS:
            with self.subTest(client=client, operation='install'), tempfile.TemporaryDirectory() as directory:
                home = Path(directory)
                self.seed_unrelated(home, client)
                before = self.snapshot_tree(home)
                install_args = [
                    '--client', client, '--target-home', str(home), '--base-url', self.BASE_URL,
                    '--apply', '--json',
                ]
                real_replace = os.replace
                calls = {'count': 0}

                def interrupt_second_replace(source, destination):
                    calls['count'] += 1
                    if calls['count'] == 2:
                        raise KeyboardInterrupt()
                    return real_replace(source, destination)

                with patch.object(self.installer.os, 'replace', side_effect=interrupt_second_replace):
                    code, output, errors = self.run_installer(install_args)
                self.assertEqual(code, 130)
                data = json.loads(output)
                self.assertFalse(data['ok'])
                self.assertIs(data['rollback_complete'], True)
                self.assertEqual(data['rollback_errors'], [])
                self.assertIn('rollback complete', data['error'])
                self.assertNotIn('rollback incomplete', data['error'])
                self.assertNotIn('Traceback', output + errors)
                self.assertEqual(self.snapshot_tree(home), before)

                code, output, errors = self.run_installer(install_args)
                self.assertEqual(code, 0, errors)
                uninstall_args = [
                    '--client', client, '--target-home', str(home), '--uninstall', '--apply', '--json',
                ]
                code, output, errors = self.run_installer(uninstall_args)
                self.assertEqual(code, 0, errors)

            with self.subTest(client=client, operation='uninstall'), tempfile.TemporaryDirectory() as directory:
                home = Path(directory)
                self.seed_unrelated(home, client)
                install_args = [
                    '--client', client, '--target-home', str(home), '--base-url', self.BASE_URL,
                    '--apply', '--json',
                ]
                code, output, errors = self.run_installer(install_args)
                self.assertEqual(code, 0, errors)
                before = self.snapshot_tree(home)
                uninstall_args = [
                    '--client', client, '--target-home', str(home), '--uninstall', '--apply', '--json',
                ]
                real_unlink = os.unlink
                calls = {'count': 0}

                def interrupt_second_unlink(path):
                    calls['count'] += 1
                    if calls['count'] == 2:
                        raise KeyboardInterrupt()
                    return real_unlink(path)

                with patch.object(self.installer.os, 'unlink', side_effect=interrupt_second_unlink):
                    code, output, errors = self.run_installer(uninstall_args)
                self.assertEqual(code, 130)
                data = json.loads(output)
                self.assertFalse(data['ok'])
                self.assertIs(data['rollback_complete'], True)
                self.assertEqual(data['rollback_errors'], [])
                self.assertIn('rollback complete', data['error'])
                self.assertNotIn('rollback incomplete', data['error'])
                self.assertNotIn('Traceback', output + errors)
                self.assertEqual(self.snapshot_tree(home), before)

                code, output, errors = self.run_installer(uninstall_args)
                self.assertEqual(code, 0, errors)
                code, output, errors = self.run_installer(install_args)
                self.assertEqual(code, 0, errors)

    def test_second_keyboard_interrupt_during_rollback_still_restores_all_entries(self):
        for client in self.CLIENTS:
            with self.subTest(client=client, operation='install'), tempfile.TemporaryDirectory() as directory:
                home = Path(directory)
                self.seed_unrelated(home, client)
                before = self.snapshot_tree(home)
                install_args = [
                    '--client', client, '--target-home', str(home), '--base-url', self.BASE_URL,
                    '--apply', '--json',
                ]
                real_replace = os.replace
                state = {'count': 0, 'interrupted': False, 'second': False}

                def double_interrupt_replace(source, destination):
                    if not state['interrupted']:
                        state['count'] += 1
                        if state['count'] == 2:
                            state['interrupted'] = True
                            raise KeyboardInterrupt()
                        return real_replace(source, destination)
                    if not state['second']:
                        state['second'] = True
                        raise KeyboardInterrupt()
                    return real_replace(source, destination)

                with patch.object(self.installer.os, 'replace', side_effect=double_interrupt_replace):
                    code, output, errors = self.run_installer(install_args)
                self.assertEqual(code, 130)
                data = json.loads(output)
                self.assertIs(data['rollback_complete'], True)
                self.assertEqual(data['rollback_errors'], [])
                self.assertIn('rollback complete', data['error'])
                self.assertNotIn('rollback incomplete', data['error'])
                self.assertNotIn('Traceback', output + errors)
                self.assertTrue(state['second'])
                self.assertEqual(self.snapshot_tree(home), before)

                code, output, errors = self.run_installer(install_args)
                self.assertEqual(code, 0, errors)

            with self.subTest(client=client, operation='uninstall'), tempfile.TemporaryDirectory() as directory:
                home = Path(directory)
                self.seed_unrelated(home, client)
                install_args = [
                    '--client', client, '--target-home', str(home), '--base-url', self.BASE_URL,
                    '--apply', '--json',
                ]
                code, output, errors = self.run_installer(install_args)
                self.assertEqual(code, 0, errors)
                before = self.snapshot_tree(home)
                uninstall_args = [
                    '--client', client, '--target-home', str(home), '--uninstall', '--apply', '--json',
                ]
                real_unlink = os.unlink
                real_replace = os.replace
                state = {'unlink_count': 0, 'interrupted': False, 'second': False}

                def first_interrupt_unlink(path):
                    if not state['interrupted']:
                        state['unlink_count'] += 1
                        if state['unlink_count'] == 2:
                            state['interrupted'] = True
                            raise KeyboardInterrupt()
                    return real_unlink(path)

                def second_interrupt_replace(source, destination):
                    if state['interrupted'] and not state['second']:
                        state['second'] = True
                        raise KeyboardInterrupt()
                    return real_replace(source, destination)

                with patch.object(self.installer.os, 'unlink', side_effect=first_interrupt_unlink), \
                        patch.object(self.installer.os, 'replace', side_effect=second_interrupt_replace):
                    code, output, errors = self.run_installer(uninstall_args)
                self.assertEqual(code, 130)
                data = json.loads(output)
                self.assertIs(data['rollback_complete'], True)
                self.assertEqual(data['rollback_errors'], [])
                self.assertIn('rollback complete', data['error'])
                self.assertNotIn('rollback incomplete', data['error'])
                self.assertNotIn('Traceback', output + errors)
                self.assertTrue(state['second'])
                self.assertEqual(self.snapshot_tree(home), before)

                code, output, errors = self.run_installer(uninstall_args)
                self.assertEqual(code, 0, errors)

    def test_chmod_failure_after_guard_scripts_mkdir_rolls_back_all_clients(self):
        for client in self.CLIENTS:
            with self.subTest(client=client), tempfile.TemporaryDirectory() as directory:
                home = Path(directory)
                before = self.snapshot_tree(home)
                real_chmod = os.chmod

                def fail_scripts_chmod(path, mode):
                    if Path(path).name == 'scripts':
                        raise PermissionError('synthetic chmod failure')
                    return real_chmod(path, mode)

                install_args = [
                    '--client', client, '--target-home', str(home), '--base-url', self.BASE_URL,
                    '--apply', '--json',
                ]
                with patch.object(self.installer.os, 'chmod', side_effect=fail_scripts_chmod):
                    code, output, errors = self.run_installer(install_args)
                self.assertNotEqual(code, 0)
                data = json.loads(output)
                self.assertFalse(data['ok'])
                self.assertIs(data['rollback_complete'], True)
                self.assertEqual(data['rollback_errors'], [])
                self.assertIn('rollback complete', data['error'])
                self.assertNotIn('rollback incomplete', data['error'])
                self.assertNotIn('Traceback', output + errors)
                self.assertEqual(self.snapshot_tree(home), before)

                code, output, errors = self.run_installer(install_args)
                self.assertEqual(code, 0, errors)

    def test_exclusive_index_close_failure_rolls_back_index_and_directories(self):
        for client in self.CLIENTS:
            with self.subTest(client=client), tempfile.TemporaryDirectory() as directory:
                home = Path(directory)
                index_path = home / '.graphstead' / 'capture-keys.txt'
                before = self.snapshot_tree(home)
                real_close = os.close
                raised = {'done': False}

                def fail_index_close(descriptor):
                    if index_path.exists() and not raised['done']:
                        raised['done'] = True
                        raise OSError('synthetic close failure')
                    return real_close(descriptor)

                install_args = [
                    '--client', client, '--target-home', str(home), '--base-url', self.BASE_URL,
                    '--apply', '--json',
                ]
                with patch.object(self.installer.os, 'close', side_effect=fail_index_close):
                    code, output, errors = self.run_installer(install_args)
                self.assertTrue(raised['done'])
                self.assertNotEqual(code, 0)
                data = json.loads(output)
                self.assertFalse(data['ok'])
                self.assertIs(data['rollback_complete'], True)
                self.assertEqual(data['rollback_errors'], [])
                self.assertIn('rollback complete', data['error'])
                self.assertNotIn('rollback incomplete', data['error'])
                self.assertNotIn('Traceback', output + errors)
                self.assertEqual(self.snapshot_tree(home), before)

                code, output, errors = self.run_installer(install_args)
                self.assertEqual(code, 0, errors)

    def test_failed_staged_temp_cleanup_reports_incomplete_rollback(self):
        with tempfile.TemporaryDirectory() as directory:
            home = Path(directory)
            before = self.snapshot_tree(home)
            real_replace = os.replace
            replace_calls = {'count': 0}

            def fail_second_replace(source, destination):
                replace_calls['count'] += 1
                if replace_calls['count'] == 2:
                    raise PermissionError('synthetic publish failure')
                return real_replace(source, destination)

            real_unlink = os.unlink
            unlink_state = {'failed': False}

            def fail_one_temp_unlink(path):
                if Path(path).name.startswith('.graphstead-tmp-') and not unlink_state['failed']:
                    unlink_state['failed'] = True
                    raise PermissionError('synthetic temp cleanup failure')
                return real_unlink(path)

            with patch.object(self.installer.os, 'replace', side_effect=fail_second_replace), \
                    patch.object(self.installer.os, 'unlink', side_effect=fail_one_temp_unlink):
                code, output, errors = self.run_installer([
                    '--client', 'claude', '--target-home', str(home),
                    '--base-url', self.BASE_URL, '--apply', '--json',
                ])
            self.assertNotEqual(code, 0)
            data = json.loads(output)
            self.assertFalse(data['ok'])
            self.assertIs(data['rollback_complete'], False)
            self.assertTrue(data['rollback_errors'])
            self.assertIn('rollback incomplete', data['error'])
            self.assertNotIn('rollback complete', data['error'])
            self.assertNotIn('was rolled back', data['error'])
            self.assertNotIn('Traceback', output + errors)

            residual_temp = sorted(home.rglob('.graphstead-tmp-*'))
            self.assertEqual(len(residual_temp), 1)
            residual_path = residual_temp[0]
            self.assertTrue(any(str(residual_path) in entry for entry in data['rollback_errors']))
            self.assertIn(str(residual_path), data['error'])
            after = self.snapshot_tree(home)
            added = set(after) - set(before)
            for relative in added:
                path = home / relative
                self.assertTrue(path.is_dir() or path == residual_path, relative)

    def test_failed_undo_of_published_file_reports_only_incomplete_rollback(self):
        with tempfile.TemporaryDirectory() as directory:
            home = Path(directory)
            self.seed_unrelated(home, 'claude')
            before = self.snapshot_tree(home)
            real_replace = os.replace
            calls = {'count': 0}

            def fail_publish_and_undo(source, destination):
                calls['count'] += 1
                if calls['count'] in (2, 3):
                    raise PermissionError('synthetic publish or undo failure')
                return real_replace(source, destination)

            with patch.object(self.installer.os, 'replace', side_effect=fail_publish_and_undo):
                code, output, errors = self.run_installer([
                    '--client', 'claude', '--target-home', str(home),
                    '--base-url', self.BASE_URL, '--apply', '--json',
                ])
            self.assertNotEqual(code, 0)
            data = json.loads(output)
            self.assertFalse(data['ok'])
            self.assertIs(data['rollback_complete'], False)
            config_path = home / '.claude.json'
            self.assertTrue(any(str(config_path) in entry for entry in data['rollback_errors']))
            self.assertIn('rollback incomplete', data['error'])
            self.assertNotIn('rollback complete', data['error'])
            self.assertNotIn('was rolled back', data['error'])
            self.assertNotIn('Traceback', output + errors)

            after = self.snapshot_tree(home)
            self.assertEqual(set(after), set(before))
            changed = {relative for relative in before if before[relative] != after[relative]}
            self.assertEqual(changed, {'.claude.json'})

    def test_index_creation_refusal_preserves_preexisting_empty_and_populated_index(self):
        for name, content in (
            ('empty', b''),
            ('populated', b'a' * 64 + b'\n'),
        ):
            with self.subTest(case=name), tempfile.TemporaryDirectory() as directory:
                home = Path(directory)
                index = home / '.graphstead' / 'capture-keys.txt'
                index.parent.mkdir(parents=True)
                index.write_bytes(content)
                os.chmod(index, 0o600)
                before = self.snapshot_tree(home)
                rollback_errors = []
                intent = {'action': 'create_index', 'path': index, 'created': False, 'inode': None}
                journal = [intent]
                with self.assertRaises(self.installer.IndexConflictError):
                    self.installer._create_empty_index_exclusive(
                        home, index, [], rollback_errors, intent,
                    )
                self.assertFalse(intent['created'])
                self.installer._rollback_transaction(home, journal, {}, [], rollback_errors)
                self.assertEqual(rollback_errors, [])
                self.assertEqual(self.snapshot_tree(home), before)
                self.assertEqual(index.read_bytes(), content)

    def test_index_close_error_with_transient_unlink_failure_reports_complete_rollback(self):
        for client in self.CLIENTS:
            with self.subTest(client=client), tempfile.TemporaryDirectory() as directory:
                home = Path(directory)
                index_path = home / '.graphstead' / 'capture-keys.txt'
                before = self.snapshot_tree(home)
                real_close = os.close
                close_raised = {'done': False}

                def fail_index_close(descriptor):
                    if index_path.exists() and not close_raised['done']:
                        close_raised['done'] = True
                        raise OSError('synthetic close failure')
                    return real_close(descriptor)

                real_unlink = os.unlink
                unlink_raised = {'done': False}

                def fail_first_index_unlink(path):
                    if Path(path) == index_path.resolve() and not unlink_raised['done']:
                        unlink_raised['done'] = True
                        raise PermissionError('transient unlink failure')
                    return real_unlink(path)

                install_args = [
                    '--client', client, '--target-home', str(home), '--base-url', self.BASE_URL,
                    '--apply', '--json',
                ]
                with patch.object(self.installer.os, 'close', side_effect=fail_index_close), \
                        patch.object(self.installer.os, 'unlink', side_effect=fail_first_index_unlink):
                    code, output, errors = self.run_installer(install_args)
                self.assertTrue(close_raised['done'])
                self.assertTrue(unlink_raised['done'])
                self.assertNotEqual(code, 0)
                data = json.loads(output)
                self.assertFalse(data['ok'])
                self.assertIs(data['rollback_complete'], True)
                self.assertEqual(data['rollback_errors'], [])
                self.assertIn('rollback complete', data['error'])
                self.assertNotIn('rollback incomplete', data['error'])
                self.assertNotIn('Traceback', output + errors)
                self.assertEqual(self.snapshot_tree(home), before)

                code, output, errors = self.run_installer(install_args)
                self.assertEqual(code, 0, errors)

    def test_direct_keyboard_interrupt_after_first_mkdir_rolls_back_new_directory(self):
        for client in self.CLIENTS:
            for preexisting in (False, True):
                with self.subTest(client=client, preexisting=preexisting), \
                        tempfile.TemporaryDirectory() as directory:
                    home = Path(directory)
                    if preexisting:
                        root = home / self.ROOTS[client]
                        root.mkdir()
                        (root / 'keep.txt').write_text('keep\n', encoding='utf-8')
                    before = self.snapshot_tree(home)
                    real_mkdir = os.mkdir
                    state = {'done': False}

                    def interrupt_first_mkdir(path, mode=0o777):
                        if not state['done']:
                            state['done'] = True
                            real_mkdir(path, mode)
                            raise KeyboardInterrupt()
                        return real_mkdir(path, mode)

                    install_args = [
                        '--client', client, '--target-home', str(home), '--base-url', self.BASE_URL,
                        '--apply', '--json',
                    ]
                    with patch.object(self.installer.os, 'mkdir', side_effect=interrupt_first_mkdir):
                        code, output, errors = self.run_installer(install_args)
                    self.assertTrue(state['done'])
                    self.assertEqual(code, 130)
                    data = json.loads(output)
                    self.assertFalse(data['ok'])
                    self.assertIs(data['rollback_complete'], True)
                    self.assertEqual(data['rollback_errors'], [])
                    self.assertIn('rollback complete', data['error'])
                    self.assertNotIn('rollback incomplete', data['error'])
                    self.assertNotIn('Traceback', output + errors)
                    self.assertEqual(self.snapshot_tree(home), before)

                    code, output, errors = self.run_installer(install_args)
                    self.assertEqual(code, 0, errors)

    def test_mismatched_recorded_index_identity_is_preserved_on_all_cleanup_paths(self):
        real_fstat = os.fstat

        def mismatched_fstat(descriptor):
            info = real_fstat(descriptor)
            return type('MismatchedStat', (), {
                'st_ino': info.st_ino + 1,
                'st_dev': info.st_dev,
            })()

        for case in ('chmod failure', 'close failure'):
            with self.subTest(case=case), tempfile.TemporaryDirectory() as directory:
                home = Path(directory)
                index = home / '.graphstead' / 'capture-keys.txt'
                index.parent.mkdir(parents=True)
                errors = []
                intent = {
                    'action': 'create_index',
                    'path': index,
                    'created': False,
                    'inode': None,
                    'dev': None,
                }
                journal = [intent]
                real_close = os.close

                def close_then_raise(descriptor):
                    real_close(descriptor)
                    raise OSError('synthetic close failure')

                if case == 'chmod failure':
                    with patch.object(self.installer.os, 'fstat', side_effect=mismatched_fstat), \
                            patch.object(
                                self.installer.os, 'fchmod',
                                side_effect=PermissionError('synthetic chmod failure'),
                            ):
                        with self.assertRaises(PermissionError):
                            self.installer._create_empty_index_exclusive(
                                home, index, [], errors, intent,
                            )
                else:
                    with patch.object(self.installer.os, 'fstat', side_effect=mismatched_fstat), \
                            patch.object(self.installer.os, 'close', side_effect=close_then_raise):
                        with self.assertRaises(OSError):
                            self.installer._create_empty_index_exclusive(
                                home, index, [], errors, intent,
                            )
                self.assertTrue(index.exists())
                self.assertTrue(any(str(index) in entry for entry in errors))
                rollback_errors = []
                self.installer._rollback_transaction(home, journal, {}, [], rollback_errors)
                self.assertTrue(index.exists())
                self.assertTrue(any(str(index) in entry for entry in rollback_errors))

        with tempfile.TemporaryDirectory() as directory:
            home = Path(directory)
            index = home / '.graphstead' / 'capture-keys.txt'
            index.parent.mkdir(parents=True)
            index.write_bytes(b'')
            info = os.stat(index)
            intent = {
                'action': 'create_index',
                'path': index,
                'created': True,
                'inode': info.st_ino + 1,
                'dev': info.st_dev,
            }
            rollback_errors = []
            self.installer._rollback_transaction(home, [intent], {}, [], rollback_errors)
            self.assertTrue(index.exists())
            self.assertTrue(any(str(index) in entry for entry in rollback_errors))

    def test_unavailable_index_identity_is_preserved_and_reported(self):
        with tempfile.TemporaryDirectory() as directory:
            home = Path(directory)
            index = home / '.graphstead' / 'capture-keys.txt'
            index.parent.mkdir(parents=True)
            errors = []
            intent = {
                'action': 'create_index',
                'path': index,
                'created': False,
                'inode': None,
                'dev': None,
            }
            journal = [intent]
            real_unlink = os.unlink
            unlink_state = {'done': False}

            def fail_first_unlink(path):
                if not unlink_state['done']:
                    unlink_state['done'] = True
                    raise PermissionError('transient unlink failure')
                return real_unlink(path)

            with patch.object(
                self.installer.os, 'fstat',
                side_effect=OSError('synthetic fstat failure'),
            ), patch.object(self.installer.os, 'unlink', side_effect=fail_first_unlink):
                with self.assertRaises(OSError):
                    self.installer._create_empty_index_exclusive(home, index, [], errors, intent)
            self.assertTrue(index.exists())
            self.assertFalse(unlink_state['done'])
            self.assertTrue(any(str(index) in entry for entry in errors))
            rollback_errors = []
            self.installer._rollback_transaction(home, journal, {}, [], rollback_errors)
            self.assertTrue(index.exists())
            self.assertTrue(any(str(index) in entry for entry in rollback_errors))

    def test_keyboard_interrupt_at_fstat_closes_descriptor_on_all_clients(self):
        for client in self.CLIENTS:
            with self.subTest(client=client), tempfile.TemporaryDirectory() as directory:
                home = Path(directory)
                before_fds = self.open_fd_count()

                def interrupt_fstat(descriptor):
                    raise KeyboardInterrupt()

                install_args = [
                    '--client', client, '--target-home', str(home), '--base-url', self.BASE_URL,
                    '--apply', '--json',
                ]
                with patch.object(self.installer.os, 'fstat', side_effect=interrupt_fstat):
                    code, output, errors = self.run_installer(install_args)
                after_fds = self.open_fd_count()
                self.assertEqual(code, 130)
                data = json.loads(output)
                self.assertFalse(data['ok'])
                self.assertIs(data['rollback_complete'], False)
                self.assertTrue(any('capture-keys.txt' in entry for entry in data['rollback_errors']))
                self.assertIn('rollback incomplete', data['error'])
                self.assertNotIn('rollback complete', data['error'])
                self.assertNotIn('Traceback', output + errors)
                if before_fds is not None and after_fds is not None:
                    self.assertEqual(after_fds, before_fds)

    def test_root_alias_exception_is_narrow_and_documented(self):
        self.assertFalse(self.installer._is_allowed_root_alias(Path('/not-an-os-alias')))
        if sys.platform == 'darwin':
            for alias in ('/etc', '/tmp', '/var'):
                if os.path.islink(alias):
                    self.assertTrue(self.installer._is_allowed_root_alias(Path(alias)), alias)
        else:
            self.assertFalse(self.installer._is_allowed_root_alias(Path('/var')))
        readme = README.read_text(encoding='utf-8')
        self.assertIn('sys.platform == "darwin"', readme)
        self.assertIn('/private/var', readme)
        self.assertIn('/private/tmp', readme)
        self.assertIn('/private/etc', readme)


if __name__ == '__main__':
    unittest.main()
