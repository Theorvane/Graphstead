import ast
import contextlib
import importlib.util
import io
import json
import re
import socket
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

REAL_TOOLS = {'list_notes', 'search', 'read', 'backlinks', 'links', 'list_collections'}
CAPTURE_ALLOWLIST = ['list_notes', 'search', 'read', 'backlinks', 'links']


def load_guard():
    spec = importlib.util.spec_from_file_location('capture_guard', GUARD)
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


if __name__ == '__main__':
    unittest.main()
