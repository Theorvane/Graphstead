"""Offline protocol and resource-bound tests for agent tool turns."""
import ast
import asyncio
import importlib.util
import io
import json
import time
import unittest
from pathlib import Path
from unittest.mock import Mock, patch

import httpx
from app import agent_api as api, agent_tools as tools
from scripts import chatgpt_oauth as oauth


def stream(*events):
    return io.BytesIO(b''.join(b'data: ' + json.dumps(e).encode() + b'\n\n' for e in events))


def _load_bridge():
    path = Path(__file__).resolve().parents[1] / 'scripts' / 'codex-bridge.py'
    spec = importlib.util.spec_from_file_location('codex_bridge_script', path)
    module = importlib.util.module_from_spec(spec)
    import sys
    sys.path.insert(0, str(path.parent))
    try:
        spec.loader.exec_module(module)
    finally:
        sys.path.remove(str(path.parent))
    return module


class AgentTools(unittest.TestCase):
    def _assert_closed(self, schema):
        self.assertNotIn('$defs', schema)
        self.assertNotIn('$ref', json.dumps(schema))
        self.assertIs(schema.get('additionalProperties'), False)
        self.assertEqual(set(schema['required']), set(schema['properties']))

        def walk(value):
            if isinstance(value, dict):
                if value.get('type') == 'object' and 'properties' in value:
                    self.assertIs(value.get('additionalProperties'), False)
                    self.assertEqual(set(value['required']), set(value['properties']))
                for item in value.values():
                    walk(item)
            elif isinstance(value, list):
                for item in value:
                    walk(item)
        walk(schema)

    def test_schemas(self):
        default_defs = tools.responses_tools('workspace')
        self.assertEqual(len(default_defs), 11)
        self.assertEqual(len(tools.responses_tools('workspace', 'viewer', True)), 11)
        self.assertEqual(len(tools.responses_tools('workspace', 'editor', True)), 19)
        self.assertEqual(len(tools.responses_tools('workspace', 'owner', True)), 20)
        self.assertEqual(len(tools.responses_tools('workspace', 'owner', False)), 11)
        self.assertFalse(tools.chat_completion_tools('chat'))
        self.assertEqual(set(tools.SCOPE_TOOLS['note']), {'read_note', 'extract_tasks'})
        self.assertEqual(set(tools.SCOPE_TOOLS['graph']), {
            'list_notes', 'read_note', 'search_notes', 'get_graph_neighbors',
            'get_backlinks', 'extract_tasks',
        })
        self.assertNotIn('list_databases', tools.SCOPE_TOOLS['graph'])
        for mode, role, durable, count in [
            ('workspace', None, False, 11), ('workspace', 'editor', True, 19),
            ('workspace', 'owner', True, 20), ('note', 'owner', True, 2),
            ('graph', 'owner', True, 6),
        ]:
            specs = tools.responses_tools(mode, role, durable)
            self.assertEqual(len(specs), count)
            self.assertEqual({s['name'] for s in specs},
                             {s['function']['name'] for s in tools.chat_completion_tools(mode, role, durable)})
            for spec in specs:
                self.assertTrue(spec['strict'])
                self._assert_closed(spec['parameters'])
        for name in ('approve', 'reject', 'execute', 'delete_note'):
            self.assertNotIn(name, tools.TOOL_BY_NAME)
        self.assertEqual(len(tools.STEP_LABELS), 20)
        for name in tools.TOOL_BY_NAME:
            self.assertIn(name, tools.STEP_LABELS)
        self.assertEqual(tools.STEP_LABELS['delete_database_row'], ('행 영구 삭제', 'Permanently delete row'))
        self.assertEqual(len(tools.PROPOSAL_TOOL_NAMES), 9)
        for name in tools.PROPOSAL_TOOL_NAMES:
            self.assertNotIn(name, {s['name'] for s in default_defs})
        query_spec = tools.TOOL_BY_NAME['query_database_rows']['parameters']
        self.assertTrue({'q', 'filters', 'sorts', 'group_by'} <= set(query_spec['required']))
        self.assertEqual(len(tools.TOOL_DEFS), 20)

    def test_arguments(self):
        for raw in ['[]', '{"q":1,"q":2}', '{"x":{"a":1,"a":2}}', '{"x":NaN}', '{"x":Infinity}',
                    '{"x":1e999}', '{"x":"\\u0000"}', '{"x":"\\ud800"}',
                    json.dumps({'q': 'a' * 5000})]:
            with self.subTest(raw=raw[:20]), self.assertRaises(ValueError):
                tools.parse_arguments(raw)
        ctx = self.context()
        for raw in ['{"limit":true,"query":null}', '{"limit":2}', '{"limit":2,"query":"","extra":1}']:
            self.assertEqual(json.loads(ctx.execute('list_notes', raw))['error'], 'invalid_arguments')
        self.assertEqual(json.loads(ctx.execute('delete_note', '{}'))['error'], 'tool_unavailable')
        self.assertEqual(json.loads(ctx.execute('create_page', '{}'))['error'], 'tool_unavailable')
        for bad in (
            {'parent_id': None, 'title': 'x', 'body': 'x'},
            {'parent_id': None, 'path': None, 'limit': True, 'offset': None},
            {'parent_id': None, 'path': ['a', 'a'], 'limit': None, 'offset': None},
            {'parent_id': 'bad', 'path': None, 'limit': None, 'offset': None},
            {'parent_id': None, 'path': ['cafe\u0301'], 'limit': None, 'offset': None},
        ):
            name = 'get_page_tree'
            if 'title' in bad:
                name = 'create_page'
            out = json.loads(ctx.execute(name, json.dumps(bad)))
            self.assertIn('error', out)

    def context(self, role=None, durable=False):
        return tools.ToolContext(scope=Mock(), scope_mode='workspace', lang='en', desktop=False,
            expected_cfg_id=None, local_ids_fn=Mock(), check_sources_fn=Mock(), initial_allowed_ids=[],
            role=role, durable=durable)

    def test_aggregate_limit(self):
        ctx = self.context()
        with patch.object(ctx, '_dispatch', side_effect=[{'body': 'a' * 8100}] * 8 + [{'body': 'b' * 400}] * 8):
            outputs = [ctx.execute('read_note', json.dumps({'note_id': str(i)})).encode() for i in range(16)]
        self.assertLessEqual(max(map(len, outputs)), 12288)
        self.assertLessEqual(sum(map(len, outputs)), 65536)

    def test_daemon_imports(self):
        for file in ['scripts/chatgpt_oauth.py', 'scripts/codex-bridge.py']:
            tree = ast.parse(Path(file).read_text())
            modules = [n.module for n in ast.walk(tree) if isinstance(n, ast.ImportFrom)]
            modules += [a.name for n in ast.walk(tree) if isinstance(n, ast.Import) for a in n.names]
            self.assertFalse({m.split('.')[0] for m in modules if m} & {'app', 'psycopg', 'psycopg2', 'sqlalchemy'})

    def test_bridge_tool_limit(self):
        bridge = _load_bridge()
        class FakeSession:
            def turn(self, *args, **kwargs):
                return {'text': 'ok'}
        tool = {'type': 'function', 'name': 'list_notes', 'parameters': {'type': 'object'}}
        job = dict(action='turn', system='s', input=[{'role': 'user', 'content': 'x'}],
                   model='example', tools=[tool] * 20, tool_choice='auto', timeout=10)
        self.assertEqual(bridge.execute(FakeSession(), job), {'text': 'ok'})
        with self.assertRaises(ValueError):
            bridge.execute(FakeSession(), dict(job, tools=[tool] * 21))
        with self.assertRaises(ValueError):
            bridge.execute(FakeSession(), dict(job, tools=[{'type': 'function', 'name': 'bad name', 'parameters': {}}]))
        with self.assertRaises(ValueError):
            bridge.execute(FakeSession(), dict(job, tools=[{'type': 'function', 'name': 'ok'}]))

    def loop(self, ctx, desktop=True, seconds=92):
        cfg = dict(base_url='codex://desktop' if desktop else 'https://example.invalid', model='one')
        with patch.object(api, 'db'), patch.object(api, '_check_sources'):
            return api._run_tool_loop(cfg, 'rules', 'question', ctx, time.monotonic() + seconds, [])

    def test_mixed_proposal_batch_rejected(self):
        ctx = self.context('editor', True)
        ctx.execute = Mock(return_value='{}')
        calls = [dict(call_id='a', name='list_notes', arguments='{"query":null,"limit":null}'),
                 dict(call_id='b', name='create_page', arguments=json.dumps({
                     'parent_id': None, 'title': 'x', 'body': '', 'icon': None}))]
        with patch.object(api.codex_bridge, 'turn', return_value=dict(tool_calls=calls)) as turn:
            self.assertEqual(self.loop(ctx), (None, 'mixed_batch', False))
            ctx.execute.assert_not_called()
            self.assertEqual(turn.call_count, 1)

    def test_sse_replay(self):
        reasoning = dict(type='reasoning', encrypted_content='opaque', summary=[])
        call = dict(type='function_call', call_id='abc', name='get_workspace_info', arguments='{}')
        result = oauth.stream_turn(stream(
            dict(type='response.output_item.done', output_index=0, item=reasoning),
            dict(type='response.function_call_arguments.delta', delta='{'),
            dict(type='response.function_call_arguments.delta', delta='}'),
            dict(type='response.output_item.done', output_index=1, item=call),
            dict(type='response.completed', response={'status': 'completed'})))
        final = oauth.stream_turn(stream(dict(type='response.output_text.delta', delta='an'),
            dict(type='response.output_text.delta', delta='swer'), dict(type='response.completed')))
        ctx = self.context()
        ctx.execute = Mock(return_value='{}')
        with patch.object(api.codex_bridge, 'turn', side_effect=[result, final]) as turn:
            self.assertEqual(self.loop(ctx), ('answer', None, False))
            self.assertEqual(turn.call_args.args[1][-3:], [reasoning, call,
                dict(type='function_call_output', call_id='abc', output='{}')])
        with self.assertRaises(ValueError):
            oauth.stream_turn(stream(dict(type='response.incomplete')))

    def test_http_turn(self):
        client = httpx.AsyncClient
        def request(req):
            self.assertEqual(req.url.path, '/chat/completions')
            fn = dict(name='get_workspace_info', arguments='{}')
            msg = dict(tool_calls=[dict(type='function', id='abc', function=fn)])
            return httpx.Response(status, stream=httpx.ByteStream(json.dumps(dict(choices=[dict(message=msg)])).encode()))
        def send():
            return asyncio.run(api._completion_turn('https://example.invalid', {}, dict(tools=[{}])))
        with patch.object(api, '_pinned_targets', return_value=([httpx.URL('https://example.invalid/chat/completions')], {})), \
                patch.object(httpx, 'AsyncClient', side_effect=lambda **kw: client(transport=httpx.MockTransport(request), **kw)):
            for status in (400, 404, 422):
                with self.assertRaises(api.ToolUnsupported):
                    send()
            status = 200
            result = send()
        ctx = self.context()
        ctx.execute = Mock(return_value='{}')
        with patch.object(api, '_completion_turn', side_effect=[result, dict(text='ok')]) as turn:
            self.assertEqual(self.loop(ctx, False), ('ok', None, False))
            self.assertEqual(turn.call_args.args[2]['messages'][-1], dict(role='tool', tool_call_id='abc', content='{}'))

    def test_limits(self):
        for batch, duplicate, count, turns in [(1, False, 5, 6), (5, False, 16, 5), (1, True, 1, 3)]:
            ctx = self.context()
            ctx.execute = Mock(return_value='{}')
            def response(*args, **kw):
                if not kw['tools']:
                    return dict(text='final')
                return dict(tool_calls=[dict(call_id=str(i), name='list_notes',
                    arguments=json.dumps({'limit': 1 if duplicate else turn.call_count * 5 + i, 'query': None}))
                    for i in range(batch)])
            with patch.object(api.codex_bridge, 'turn', side_effect=response) as turn:
                self.assertEqual(self.loop(ctx, seconds=-1), (None, 'timeout', False))
                turn.assert_not_called()
                self.assertEqual(self.loop(ctx), ('final', None, False))
                self.assertEqual(ctx.execute.call_count, count)
                self.assertEqual(turn.call_count, turns)
