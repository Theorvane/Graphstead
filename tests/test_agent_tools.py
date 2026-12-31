"""Offline protocol and resource-bound tests for agent tool turns."""
import ast
import asyncio
from contextlib import nullcontext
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
        self.assertEqual(len(default_defs), 13)
        self.assertEqual(len(tools.responses_tools('workspace', 'viewer', True)), 13)
        self.assertEqual(len(tools.responses_tools('workspace', 'editor', True)), 25)
        self.assertEqual(len(tools.responses_tools('workspace', 'owner', True)), 26)
        self.assertEqual(len(tools.responses_tools('workspace', 'owner', False)), 13)
        self.assertFalse(tools.chat_completion_tools('chat'))
        self.assertEqual(set(tools.SCOPE_TOOLS['note']), {'read_note', 'extract_tasks'})
        self.assertEqual(set(tools.SCOPE_TOOLS['graph']), {
            'list_notes', 'read_note', 'search_notes', 'get_graph_neighbors',
            'get_backlinks', 'extract_tasks',
        })
        self.assertNotIn('list_collections', tools.SCOPE_TOOLS['graph'])
        for mode, role, durable, count in [
            ('workspace', None, False, 13), ('workspace', 'editor', True, 25),
            ('workspace', 'owner', True, 26), ('note', 'owner', True, 2),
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
        self.assertEqual(len(tools.STEP_LABELS), 26)
        for name in tools.TOOL_BY_NAME:
            self.assertIn(name, tools.STEP_LABELS)
        self.assertEqual(tools.STEP_LABELS['delete_collection_item'], ('항목 제거', 'Remove item'))
        self.assertEqual(len(tools.PROPOSAL_TOOL_NAMES), 13)
        for name in tools.PROPOSAL_TOOL_NAMES:
            self.assertNotIn(name, {s['name'] for s in default_defs})
        query_spec = tools.TOOL_BY_NAME['query_collection_items']['parameters']
        self.assertTrue({'q', 'filters', 'sorts', 'group_by'} <= set(query_spec['required']))
        self.assertNotIn('query', query_spec['properties'])
        self.assertEqual(len(tools.TOOL_DEFS), 26)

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
        state = {'status': 200, 'body': None}
        def request(req):
            path = req.url.path
            if path == '/chat/completions':
                msg = dict(tool_calls=[dict(type='function', id='abc',
                    function=dict(name='get_workspace_info', arguments='{}'))])
                body = state['body'] if state['body'] is not None else dict(
                    choices=[dict(message=msg, finish_reason='tool_calls')])
            else:
                body = state['body']
            raw = body if isinstance(body, bytes) else json.dumps(body).encode()
            return httpx.Response(state['status'], stream=httpx.ByteStream(raw))
        def send_chat(payload=None):
            state['status'] = 200
            state['body'] = None
            return asyncio.run(api._completion_turn('https://example.invalid', {}, payload or dict(tools=[{}])))
        def send_responses(payload=None):
            return asyncio.run(api._responses_turn(
                'https://api.openai.com/v1', {}, payload or dict(tools=[{}], store=False)))
        with patch.object(api, '_pinned_targets', return_value=([httpx.URL('https://example.invalid/chat/completions')], {})), \
                patch.object(httpx, 'AsyncClient', side_effect=lambda **kw: client(transport=httpx.MockTransport(request), **kw)):
            result = send_chat()
            cases = [
                (400, {'error': {'message': 'tools are not supported'}}, dict(tools=[{}]), 'tools_unsupported'),
                (400, {'error': {'message': "Unknown parameter: 'tool_choice'"}}, dict(tools=[{}]), 'tools_unsupported'),
                (422, {'error': {'code': 'function_calling_unsupported'}}, dict(tools=[{}]), 'tools_unsupported'),
                (400, {'error': {'message': 'tools are not supported'}}, dict(), 'request'),
                (404, {'error': {'message': 'Not Found'}}, dict(tools=[{}]), 'request'),
                (405, {}, dict(tools=[{}]), 'request'),
                (400, {'error': {'message': "Invalid schema for function 'x': parameters"}}, dict(tools=[{}]), 'request'),
                (400, {'error': {'param': 'tools[0].strict', 'message': 'Unsupported parameter: tools[0].strict'}}, dict(tools=[{}]), 'request'),
                (400, {'error': {'param': 'tools[0].type', 'message': 'Unsupported value for tools[0].type'}}, dict(tools=[{}]), 'request'),
                (404, {'error': {'code': 'model_not_found', 'message': 'The model does not exist'}}, dict(tools=[{}]), 'model'),
                (400, {'error': {'param': 'reasoning.effort', 'message': 'Unsupported value'}}, dict(tools=[{}]), 'effort'),
                (400, {'error': {'message': "Unsupported parameter: 'reasoning_effort'"}}, dict(), 'effort'),
                (401, {}, dict(tools=[{}]), 'auth'),
                (403, {}, dict(tools=[{}]), 'auth'),
                (429, {}, dict(tools=[{}]), 'quota'),
                (408, {}, dict(tools=[{}]), 'timeout'),
                (504, {}, dict(tools=[{}]), 'timeout'),
                (500, {}, dict(tools=[{}]), 'provider'),
            ]
            for status, body, payload, expected in cases:
                state['status'] = status
                state['body'] = body
                with self.subTest(status=status, body=body):
                    if expected == 'tools_unsupported':
                        with self.assertRaises(api.ToolUnsupported):
                            asyncio.run(api._completion_turn('https://example.invalid', {}, payload))
                    else:
                        with self.assertRaises(api.ModelFailure) as exc:
                            asyncio.run(api._completion_turn('https://example.invalid', {}, payload))
                        self.assertEqual(str(exc.exception), expected)
                        self.assertNotIsInstance(exc.exception, api.ToolUnsupported)
        # Responses path uses the same bounded classifier, not blanket 404/405 tool retries.
        with patch.object(api, '_pinned_targets', return_value=([httpx.URL('https://api.openai.com/v1/responses')], {})), \
                patch.object(httpx, 'AsyncClient', side_effect=lambda **kw: client(transport=httpx.MockTransport(request), **kw)):
            for status, body, payload, expected in cases:
                state['status'] = status
                state['body'] = body
                with self.subTest(responses=True, status=status, body=body):
                    send = (lambda: asyncio.run(api._responses_turn('https://api.openai.com/v1', {}, payload if payload is not None else dict(tools=[{}]))))
                    if expected == 'tools_unsupported':
                        with self.assertRaises(api.ToolUnsupported):
                            send()
                    else:
                        with self.assertRaises(api.ModelFailure) as exc:
                            send()
                        self.assertEqual(str(exc.exception), expected)
            state['status'] = 200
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
                return dict(tool_calls=[dict(call_id=f'{turn.call_count}-{i}', name='list_notes',
                    arguments=json.dumps({'limit': 1 if duplicate else turn.call_count * 5 + i, 'query': None}))
                    for i in range(batch)])
            with patch.object(api.codex_bridge, 'turn', side_effect=response) as turn:
                self.assertEqual(self.loop(ctx, seconds=-1), (None, 'timeout', False))
                turn.assert_not_called()
                self.assertEqual(self.loop(ctx), ('final', None, False))
                self.assertEqual(ctx.execute.call_count, count)
                self.assertEqual(turn.call_count, turns)

    def test_openai_model_capabilities(self):
        base = 'https://api.openai.com/v1'
        full = ['low', 'medium', 'high', 'xhigh', 'max']
        cases = [
            ('o1', ['low', 'medium', 'high'], 'medium', True),
            ('o3', ['low', 'medium', 'high'], 'medium', True),
            ('o3-mini', ['low', 'medium', 'high'], 'medium', True),
            ('o4-mini', ['low', 'medium', 'high'], 'medium', True),
            ('gpt-5', ['low', 'medium', 'high'], 'medium', True),
            ('gpt-5-mini', ['low', 'medium', 'high'], 'medium', True),
            ('gpt-5-nano', ['low', 'medium', 'high'], 'medium', True),
            ('gpt-5.1', ['low', 'medium', 'high'], None, True),
            ('gpt-5.2', ['low', 'medium', 'high', 'xhigh'], None, True),
            ('gpt-5.4', ['low', 'medium', 'high', 'xhigh'], None, True),
            ('gpt-5.4-mini', ['low', 'medium', 'high', 'xhigh'], None, True),
            ('gpt-5.5', ['low', 'medium', 'high', 'xhigh'], 'medium', True),
            ('gpt-5-pro', ['high'], 'high', True),
            ('gpt-5.2-pro', ['medium', 'high', 'xhigh'], None, True),
            ('gpt-5.4-pro', ['medium', 'high', 'xhigh'], 'medium', True),
            ('gpt-5.5-pro', ['medium', 'high', 'xhigh'], 'high', True),
            ('gpt-6-luna', full, 'medium', True),
            ('gpt-6.1-terra', full, 'medium', True),
            ('gpt-6.2-sol', full, None, True),
            ('gpt-6.3-astra', full, None, True),
            ('gpt-5.4-2026-01-15', ['low', 'medium', 'high', 'xhigh'], None, True),
            ('gpt-6.2-sol-2026-04-01', full, None, True),
            ('gpt-5.9-foo', [], None, True),
            ('o3-pro', [], None, False),
            ('gpt-4o', [], None, False),
            ('gpt-5-search-api', [], None, False),
            ('gpt-5-chat-latest', [], None, False),
            ('gpt-realtime', [], None, False),
            ('gpt-audio', [], None, False),
            ('o1-mini', [], None, False),
            ('o1-preview', [], None, False),
            ('o3-deep-research', [], None, False),
        ]
        for model, efforts, default, uses in cases:
            with self.subTest(model=model):
                self.assertEqual(api._openai_model_efforts('openai', base, model), (efforts, default))
                self.assertEqual(api._uses_openai_responses('openai', base, model), uses)
        self.assertEqual(api._openai_model_efforts('custom', 'https://example.invalid/v1', 'gpt-6.2-sol'), ([], None))
        self.assertFalse(api._uses_openai_responses('custom', base, 'gpt-6.2-sol'))
        self.assertTrue(api._openai_model_efforts(None, base, 'gpt-5.4')[0])
        self.assertFalse(api._uses_openai_responses(None, 'https://example.invalid/v1', 'gpt-5.4'))
        self.assertEqual(api._openai_model_efforts('openai', base, '  '), ([], None))

    def test_responses_completion_gate_and_replay(self):
        reasoning = {'type': 'reasoning', 'id': 'rs_1', 'summary': [],
                     'encrypted_content': 'opaque-ciphertext'}
        message = {'type': 'message', 'id': 'msg_1', 'status': 'completed', 'role': 'assistant',
                   'content': [{'type': 'output_text', 'text': 'partial note'}]}
        call = {'type': 'function_call', 'id': 'fc_1', 'call_id': 'call_1', 'name': 'list_notes',
                'arguments': '{"query":"2026","limit":10}', 'status': 'completed'}
        sent_payloads = []
        client = httpx.AsyncClient

        def run(body, status=200, payload=None):
            raw = body if isinstance(body, bytes) else json.dumps(body).encode()
            def request(req):
                sent_payloads.append(json.loads(req.content))
                return httpx.Response(status, stream=httpx.ByteStream(raw))
            with patch.object(api, '_pinned_targets', return_value=([httpx.URL('https://api.openai.com/v1/responses')], {})), \
                    patch.object(httpx, 'AsyncClient', side_effect=lambda **kw: client(transport=httpx.MockTransport(request), **kw)):
                return asyncio.run(api._responses_turn(
                    'https://api.openai.com/v1', {},
                    payload if payload is not None else {'model': 'gpt-6.2-sol', 'tools': [{}], 'store': False},
                ))

        ok = {'status': 'completed', 'output': [reasoning, message, call]}
        res = run(ok, payload={'model': 'gpt-6.2-sol', 'tools': [{}], 'store': True, 'previous_response_id': 'resp_old'})
        self.assertEqual(sent_payloads[-1]['store'], False)
        self.assertNotIn('previous_response_id', sent_payloads[-1])
        self.assertEqual(res['tool_calls'], [{
            'call_id': 'call_1', 'name': 'list_notes', 'arguments': '{"query":"2026","limit":10}',
        }])
        self.assertEqual([i['type'] for i in res['output']], ['reasoning', 'message', 'function_call'])
        self.assertEqual(res['output'][0]['encrypted_content'], 'opaque-ciphertext')
        self.assertEqual(res['output'][0], reasoning)
        text_res = run({'status': 'completed', 'output': [reasoning, message]})
        self.assertEqual(text_res['text'], 'partial note')
        self.assertEqual(text_res['output'][0]['encrypted_content'], 'opaque-ciphertext')

        invalid = [
            [],
            None,
            {'output': [message]},  # missing status
            {'status': 'failed', 'output': [message]},
            {'status': 'incomplete', 'output': [message]},
            {'status': 'completed', 'incomplete_details': {'reason': 'max_output_tokens'}, 'output': [message]},
            {'status': 'completed', 'error': {'message': 'bad'}, 'output': [message]},
            {'status': 'completed'},  # missing output
            {'status': 'completed', 'output': ['bad']},
            {'status': 'completed', 'output': [{'type': 'message', 'status': 'in_progress',
                                                 'content': [{'type': 'output_text', 'text': 'x'}]}]},
            {'status': 'completed', 'output': [{'type': 'message', 'status': 'completed',
                                                 'content': [{'type': 'refusal', 'refusal': 'no'}]}]},
            {'status': 'completed', 'output': [{'type': 'message', 'status': 'completed',
                                                 'content': [{'type': 'output_text', 'text': ''}]}]},
            {'status': 'completed', 'output': [call, dict(call, id='fc_2')]},  # duplicate call_id
            {'status': 'completed', 'output': [message, dict(message, status=None)]},  # duplicate id
            # Null/absent item status is rejected even with a fresh distinct IDs.
            {'status': 'completed', 'output': [dict(message, id='msg_null_status', status=None)]},
            {'status': 'completed', 'output': [{k: v for k, v in message.items() if k != 'status'} | {'id': 'msg_absent_status'}]},
            {'status': 'completed', 'output': [dict(call, id='fc_null_status', call_id='call_null_status', status=None)]},
            {'status': 'completed', 'output': [{k: v for k, v in call.items() if k != 'status'} | {'id': 'fc_absent_status', 'call_id': 'call_absent_status'}]},
            {'status': 'completed', 'output': [dict(call, id='fc_newline', call_id='call_\nbad')]},
            {'status': 'completed', 'output': [{'type': 'function_call', 'call_id': '', 'name': 'x', 'arguments': '{}'}]},
            {'status': 'completed', 'output': [{'type': 'function_call', 'status': 'completed', 'call_id': 'c1', 'name': 'x', 'arguments': 5}]},
            {'status': 'completed', 'output': [{'type': 'unknown_item'}]},
        ]
        for body in invalid:
            with self.subTest(body=str(body)[:80]), self.assertRaises(api.ModelFailure):
                run(body)
        # Oversized successful response body is rejected before parsing.
        with self.assertRaises(api.ModelFailure):
            run(b' ' * (2_097_153))
        # Actual JSON captured at send time proves ordered replay and forced final synthesis.
        ctx = self.context()
        ctx.execute = Mock(return_value='{"notes":[]}')
        cfg = {'kind': 'openai', 'base_url': 'https://api.openai.com/v1', 'model': 'gpt-6.2-sol',
               'reasoning_effort': 'high', 'api_key': ''}
        round_calls = [
            dict(call_id=f'c{i}', name='list_notes', arguments=json.dumps({'query': f'q{i}', 'limit': 1}))
            for i in range(1, 6)
        ]
        outputs = []
        counter = {'n': 0}
        sent = []
        def turn(base, headers, payload, **kwargs):
            sent.append(json.loads(json.dumps(payload)))
            n = counter['n']
            counter['n'] += 1
            if n < 5:
                call = round_calls[n]
                item = {'type': 'function_call', **call}
                replay = ([reasoning, item] if n == 0 else [item])
                return {'tool_calls': [call], 'output': replay}
            return {'text': 'done', 'output': []}
        with patch.object(api, 'db', lambda: nullcontext(object())), \
                patch.object(api, '_check_sources'), \
                patch.object(api, '_responses_turn', side_effect=turn) as rturn, \
                patch.object(api, '_completion_turn') as cturn:
            self.assertEqual(api._run_tool_loop(cfg, 'sys', '2026', ctx, time.monotonic() + 30, []),
                             ('done', None, False))
            cturn.assert_not_called()
            first = sent[0]
            second = sent[1]
            final = sent[-1]
            self.assertEqual(first['reasoning'], {'effort': 'high'})
            self.assertEqual(first['store'], False)
            self.assertEqual(first['tools'], tools.responses_tools('workspace'))
            self.assertEqual(first['tool_choice'], 'auto')
            self.assertNotIn('tools', final)
            self.assertNotIn('tool_choice', final)
            self.assertEqual(final['reasoning'], {'effort': 'high'})
            self.assertEqual(second['input'][-1],
                             {'type': 'function_call_output', 'call_id': 'c1', 'output': '{"notes":[]}'})
            self.assertEqual(second['input'][1], reasoning)
            self.assertEqual(second['input'][2], {'type': 'function_call', **round_calls[0]})
            final_input = final['input']
            self.assertEqual(sum(1 for item in final_input if item.get('type') == 'function_call'), 5)
            self.assertEqual(sum(1 for item in final_input if item.get('type') == 'reasoning'), 1)
            self.assertEqual(sum(1 for item in final_input if item.get('type') == 'function_call_output'), 5)
            self.assertEqual(final_input[0], {'role': 'user', 'content': '2026'})
            self.assertEqual(final_input[1], reasoning)
            for i, call in enumerate(round_calls, 1):
                self.assertEqual(final_input[2 + (i - 1) * 2], {'type': 'function_call', **call})
                self.assertEqual(final_input[3 + (i - 1) * 2],
                                 {'type': 'function_call_output', 'call_id': f'c{i}', 'output': '{"notes":[]}'})
        # Null effort is omitted on both transports; responses force rejects further calls.
        ctx = self.context()
        ctx.execute = Mock(return_value='{}')
        cfg_null = {**cfg, 'reasoning_effort': None}
        null_sent = []
        null_counter = {'n': 0}
        def turn_null(base, headers, payload, **kwargs):
            null_sent.append(json.loads(json.dumps(payload)))
            n = null_counter['n']
            null_counter['n'] += 1
            base_call = round_calls[min(n, 4)]
            call = {**base_call, 'call_id': f'null-{n}'}
            return {'tool_calls': [call], 'output': [{'type': 'function_call', **call}]}
        with patch.object(api, 'db', lambda: nullcontext(object())), \
                patch.object(api, '_check_sources'), \
                patch.object(api, '_responses_turn', side_effect=turn_null):
            self.assertEqual(api._run_tool_loop(cfg_null, 'sys', 'x', ctx, time.monotonic() + 30, []),
                             (None, 'incomplete', False))
            self.assertEqual(len(null_sent), 6)
            self.assertIn('tools', null_sent[0])
            self.assertNotIn('tools', null_sent[-1])
            self.assertNotIn('tool_choice', null_sent[-1])
            for payload in null_sent:
                self.assertNotIn('reasoning', payload)
        # Plain external LLM forwards effort only when set, omits when null.
        with patch.object(api, '_completion_turn', return_value={'text': 'ok'}) as cturn, \
                patch.dict('os.environ', {'AGENT_ENCRYPTION_KEY': ''}):
            chat_cfg = {'base_url': 'https://example.invalid/v1', 'model': 'fixture-model', 'api_key': ''}
            self.assertEqual(api._call_external_llm({**chat_cfg, 'reasoning_effort': 'high'}, 's', 'u'), 'ok')
            self.assertEqual(cturn.call_args.args[2]['reasoning_effort'], 'high')
            api._call_external_llm({**chat_cfg, 'reasoning_effort': None}, 's', 'u')
            self.assertNotIn('reasoning_effort', cturn.call_args.args[2])
        with patch.object(api, '_responses_turn', return_value={'text': 'ok', 'output': []}) as rturn:
            resp_cfg = {'kind': 'openai', 'base_url': 'https://api.openai.com/v1',
                        'model': 'gpt-5.4', 'api_key': '', 'reasoning_effort': 'xhigh'}
            with patch.object(api, '_validate_configured_provider'), patch.object(api, '_auth_headers', return_value={}):
                self.assertEqual(api._call_external_llm(resp_cfg, 's', 'u'), 'ok')
                self.assertEqual(rturn.call_args.args[2]['reasoning'], {'effort': 'xhigh'})
                self.assertEqual(rturn.call_args.args[2]['store'], False)
                api._call_external_llm({**resp_cfg, 'reasoning_effort': None}, 's', 'u')
                self.assertNotIn('reasoning', rturn.call_args.args[2])

    def test_korean_search_tokens(self):
        from app.read_service import _search_tokens
        self.assertEqual(_search_tokens('2026으로 시작하는 문서 본문 알려줘'), ['2026', '2026으로'])
        self.assertEqual(_search_tokens('회고가 들어있는 문서'), ['회고', '회고가'])
        self.assertEqual(_search_tokens('파이프라인은 뭐야'), ['파이프라인', '파이프라인은'])
        self.assertEqual(_search_tokens('test 노트에 있는 asdfas 내용 찾아줘'), ['test', 'asdfas'])
        self.assertTrue(len(_search_tokens('문서 내용')) >= 1)

    def test_search_terms_dates_particles_and_caps(self):
        from app import read_service
        toks = read_service._search_tokens('2026-12-28으로 회고를 보여줘')
        self.assertEqual(toks[:3], ['2026-12-28', '2026-12-28으로', '회고'])
        self.assertNotIn('12', toks)
        self.assertNotIn('28', toks)
        for query, expected in [
            ('집을', ['집', '집을']),
            ('家를', ['家', '家를']),
            ('집', ['집']),
        ]:
            self.assertEqual(read_service._search_tokens(query), expected)
        self.assertEqual(read_service._search_tokens('a 회고'), ['회고'])
        self.assertEqual(read_service._search_tokens('!!!'), ['!!!'])
        self.assertEqual(read_service._search_tokens('문서 내용'), ['문서', '내용'])
        many = ' '.join(f'term{i}' for i in range(30))
        capped = read_service._search_tokens(many)
        self.assertLessEqual(len(capped), 16)
        self.assertEqual(len(capped), len(set(capped)))
        pattern = read_service._like_pattern('50%_\\')
        self.assertEqual(pattern, '%50\\%\\_\\\\%')
        # NFC comparison without rewriting the source.
        nfd_title = 'Cafe\u0301 2026-12-28'
        key_nfd = read_service._lexical_key(nfd_title, '', '', 'Café 2026-12-28', ['café', '2026-12-28'])
        key_plain = read_service._lexical_key('Cafe 2026-12-28', '', '', 'Café 2026-12-28', ['café', '2026-12-28'])
        self.assertGreater(key_nfd[0], 0)
        self.assertGreater(key_plain[0], 0)
        snippet = read_service._match_snippet('x' * 750 + '2026-12-28 needle', '2026-12-28', ['2026-12-28'], limit=120)
        self.assertIn('2026-12-28', snippet)
        self.assertLessEqual(len(snippet), 120)

    def test_title_tier_and_passage_diversity(self):
        from app import read_service
        q = '2026-12-28'
        terms = ['2026-12-28']
        exact = read_service._lexical_key('2026-12-28', '', 'body', q, terms)
        prefix = read_service._lexical_key('2026-12-28 회고', '', 'body', q, terms)
        substring = read_service._lexical_key('회고 2026-12-28', '', 'body', q, terms)
        heading = read_service._lexical_key('Other', '2026-12-28', 'body', q, terms)
        body = read_service._lexical_key('Other', 'Other', 'mentions 2026-12-28', q, terms)
        self.assertGreater(exact[0], prefix[0])
        self.assertGreater(prefix[0], substring[0])
        self.assertGreater(substring[0], heading[0])
        self.assertEqual(heading[0], body[0])
        self.assertGreater(heading[2], body[2])
        # Filler-only literal title match stays ranked as a title match.
        filler_key = read_service._lexical_key('문서', '', '', '문서 알려줘', read_service._search_tokens('문서 알려줘'))
        self.assertGreaterEqual(filler_key[0], 3)
        # A synthetic Introduction heading label is not matched as body evidence.
        synthetic = read_service._lexical_key('Title', 'Introduction', 'body', 'introduction', ['introduction'])
        self.assertEqual(synthetic[0], 0)
        hits = [{'id': 'a', 'order': 0}, {'id': 'a', 'order': 1}, {'id': 'b', 'order': 2}]
        diverse = read_service._diversify(hits, 3)
        self.assertEqual([h['id'] for h in diverse], ['a', 'b', 'a'])
        # High-frequency repeated term does not dominate coverage across terms.
        repeated = read_service._lexical_key('Other', '', 'alpha ' * 50, 'alpha beta', ['alpha', 'beta'])
        covered = read_service._lexical_key('Other', '', 'alpha beta', 'alpha beta', ['alpha', 'beta'])
        self.assertGreater(covered[1], repeated[1])

    def _ctx_with_bounds(self, ids, mode='workspace', **kw):
        ctx = tools.ToolContext(
            scope=Mock(), scope_mode=mode, lang='en', desktop=False,
            expected_cfg_id=None, local_ids_fn=Mock(), check_sources_fn=Mock(),
            initial_allowed_ids=ids, **kw,
        )
        return ctx

    def test_read_note_utf8_budget_and_empty_draft(self):
        nid = '00000000-0000-0000-0000-000000000001'
        cases = [
            ('a' * 8001, 'title'),
            ('가' * 8000, '한' * 180),
            ('😀' * 8001, 'emoji'),
            ('"' + '\\' + '\n' + '😀' * 4000, 'escaped'),
        ]
        for body, title in cases:
            with self.subTest(on=title[:8]):
                ctx = self._ctx_with_bounds([nid])
                ctx._current_bounds = Mock(return_value=[nid])
                note = {'id': nid, 'title': title, 'body': body, 'rev': 3}
                with patch.object(tools, 'db', lambda: nullcontext(object())), \
                        patch.object(tools.read_service, 'read_note', return_value=note):
                    raw = ctx.execute('read_note', json.dumps({'note_id': nid}))
                self.assertLessEqual(len(raw.encode('utf-8')), tools.MAX_RESULT_BYTES)
                data = json.loads(raw)
                self.assertTrue(data['truncated'])
                self.assertTrue(data['body'])
                self.assertTrue(body.startswith(data['body']))
                self.assertLessEqual(len(data['body']), tools.MAX_BODY_CHARS)
                self.assertEqual(len(ctx.citations), 1)
                self.assertEqual(ctx.citations[0]['snippet'][:len(data['body'][:240])], data['body'][:240])
                self.assertEqual(data['citation'], '[1]')
                self.assertTrue(ctx.source_truncated)
                self.assertEqual(len(ctx.steps), 1)
                self.assertEqual(ctx.steps[0]['status'], 'done')
                self.assertTrue(ctx.steps[0].get('partial'))
                self.assertIn('duration_ms', ctx.steps[0])
                self.assertNotIn(nid, json.dumps(ctx.steps))
        # Remaining byte budget keeps a nonempty prefix rather than a success empty body.
        ctx = self._ctx_with_bounds([nid])
        ctx._current_bounds = Mock(return_value=[nid])
        ctx.total_bytes = tools.MAX_TOTAL_RESULT_BYTES - 600
        note = {'id': nid, 'title': 't', 'body': 'b' * 1000, 'rev': 1}
        with patch.object(tools, 'db', lambda: nullcontext(object())), \
                patch.object(tools.read_service, 'read_note', return_value=note):
            raw = ctx.execute('read_note', json.dumps({'note_id': nid}))
        data = json.loads(raw)
        if 'error' in data:
            self.assertEqual(data['error'], 'result_too_large')
        else:
            self.assertTrue(data['body'])
            self.assertTrue(data['truncated'])
        # Empty stored body and explicit empty unsaved draft both return successful empty bodies.
        ctx = self._ctx_with_bounds([nid])
        ctx._current_bounds = Mock(return_value=[nid])
        with patch.object(tools, 'db', lambda: nullcontext(object())), \
                patch.object(tools.read_service, 'read_note', return_value={'id': nid, 'title': 'Empty', 'body': '', 'rev': 1}):
            data = json.loads(ctx.execute('read_note', json.dumps({'note_id': nid})))
        self.assertEqual((data['body'], data['truncated']), ('', False))
        self.assertFalse(ctx.source_truncated)
        ctx = self._ctx_with_bounds([nid], mode='note', active_note_id=nid, active_title='Draft',
                                    active_draft_body='', active_rev=2)
        ctx._current_bounds = Mock(return_value=[nid])
        with patch.object(tools, 'db', lambda: nullcontext(object())):
            data = json.loads(ctx.execute('read_note', json.dumps({'note_id': nid})))
        self.assertEqual((data['body'], data['truncated'], data['unsaved_draft']), ('', False, True))
        self.assertFalse(ctx.source_truncated)
        self.assertEqual(ctx.steps[0]['status'], 'done')

    def test_list_hit_counts_after_fit(self):
        class Rows(list):
            def fetchall(self): return list(self)
        ids = [f'00000000-0000-0000-0000-{i:012d}' for i in range(50)]
        rows = [{'id': i, 'title': 'T' * 160 + str(n), 'rev': 1, 'updated': '2026-01-01',
                 'parent_id': None, 'notebook': ''} for n, i in enumerate(ids)]
        class DB:
            def execute(self, sql, args=()):
                return Rows(rows)
        ctx = self._ctx_with_bounds(ids)
        ctx._current_bounds = Mock(return_value=ids)
        ctx.total_bytes = tools.MAX_TOTAL_RESULT_BYTES - 1200
        with patch.object(tools, 'db', lambda: nullcontext(DB())):
            data = json.loads(ctx.execute('list_notes', json.dumps({'query': None, 'limit': 50})))
        self.assertLess(data['count'], 50)
        self.assertEqual(data['count'], len(data['notes']))
        self.assertTrue(data['has_more'])
        self.assertTrue(data['truncated'])
        self.assertTrue(ctx.source_truncated)
        self.assertEqual(ctx.sources, {n['id'] for n in data['notes']})
        self.assertIn(str(data['count']), ctx.steps[-1]['detail'])
        self.assertTrue(ctx.steps[-1].get('partial'))

        # Search staging commits citations only for returned hits and reports real count.
        from app.read_service import SearchResults
        hits = SearchResults()
        for i in range(8):
            hits.append({
                'id': ids[i], 'title': 'H' * 120, 'heading': 'Heading', 'anchor': 'heading',
                'snippet': 'Snippet ' * 100, 'revision': 1, 'citation_id': f'wiki:{ids[i]}:r1:heading:0:abc',
            })
        hits.semantic_available = False
        ctx = self._ctx_with_bounds(ids[:8])
        ctx._current_bounds = Mock(return_value=ids[:8])
        ctx.total_bytes = tools.MAX_TOTAL_RESULT_BYTES - 1800
        with patch.object(tools, 'db', lambda: nullcontext(object())), \
                patch.object(tools.read_service, 'search_notes', return_value=hits):
            data = json.loads(ctx.execute('search_notes', json.dumps({'query': 'alpha', 'mode': 'keyword'})))
        self.assertLess(data['count'], 8)
        self.assertEqual(data['count'], len(data['hits']))
        self.assertTrue(data['truncated'])
        self.assertEqual(len(ctx.citations), len(data['hits']))
        self.assertEqual(ctx.sources, {h['id'] for h in data['hits']})
        self.assertNotIn('keyword fallback', ctx.steps[-1]['detail'])
        self.assertEqual([h['citation'] for h in data['hits']],
                         [f'[{i + 1}]' for i in range(len(data['hits']))])
        ctx = self._ctx_with_bounds(ids[:8])
        ctx._current_bounds = Mock(return_value=ids[:8])
        with patch.object(tools, 'db', lambda: nullcontext(object())), \
                patch.object(tools.read_service, 'search_notes', return_value=hits):
            data = json.loads(ctx.execute('search_notes', json.dumps({'query': 'alpha', 'mode': 'keyword'})))
        self.assertEqual(data['count'], 8)
        self.assertFalse(data['truncated'])
        self.assertFalse(ctx.source_truncated)
        self.assertNotIn('keyword fallback', ctx.steps[-1]['detail'])
        # Hybrid degradation is marked; intentional keyword mode is not.
        ctx = self._ctx_with_bounds([ids[0]])
        ctx._current_bounds = Mock(return_value=[ids[0]])
        one = SearchResults([dict(hits[0])])
        one.semantic_available = False
        with patch.object(tools, 'db', lambda: nullcontext(object())), \
                patch.object(tools.read_service, 'search_notes', return_value=one):
            json.loads(ctx.execute('search_notes', json.dumps({'query': 'alpha', 'mode': 'hybrid'})))
        self.assertIn('keyword fallback', ctx.steps[-1]['detail'])
        self.assertTrue(ctx.steps[-1].get('partial'))
        self.assertTrue(ctx.source_truncated)

    def test_partial_coverage_and_step_timing(self):
        nid = '00000000-0000-0000-0000-000000000001'
        ctx = self._ctx_with_bounds([nid])
        ctx._current_bounds = Mock(return_value=[nid])
        with patch.object(tools.time, 'monotonic_ns', return_value=5_000_000):
            raw = ctx.execute('list_notes', json.dumps({'query': None, 'limit': True}))
        self.assertEqual(json.loads(raw)['error'], 'invalid_arguments')
        self.assertEqual(len(ctx.steps), 1)
        step = ctx.steps[0]
        self.assertEqual((step['tool'], step['status'], step['detail']), ('list_notes', 'error', 'invalid_arguments'))
        self.assertEqual(step['duration_ms'], 0)
        self.assertNotIn('partial', step)
        # Empty result still yields a row.
        rows = []
        class DB:
            def execute(self, sql, args=()): return type('R', (), {'fetchall': lambda self: []})()
        ctx = self._ctx_with_bounds([])
        ctx._current_bounds = Mock(return_value=[])
        with patch.object(tools, 'db', lambda: nullcontext(DB())):
            data = json.loads(ctx.execute('list_notes', json.dumps({'query': None, 'limit': None})))
        self.assertEqual(data['count'], 0)
        self.assertEqual(len(ctx.steps), 1)
        self.assertEqual(ctx.steps[0]['status'], 'done')
        # Partial task scan propagates aggregate truncation.
        scan = [{'id': nid, 'title': 'Big', 'body': '- [ ] ' + 'x' * 8100}]
        class ScanDB:
            def execute(self, sql, args=()): return type('R', (), {'fetchall': lambda self: scan})()
        ctx = self._ctx_with_bounds([nid])
        ctx._current_bounds = Mock(return_value=[nid])
        with patch.object(tools, 'db', lambda: nullcontext(ScanDB())):
            data = json.loads(ctx.execute('extract_tasks', json.dumps({'note_id': None})))
        self.assertTrue(data['partial'])
        self.assertTrue(ctx.source_truncated)
        self.assertTrue(ctx.steps[-1].get('partial'))

    def test_reasoning_summary_extraction_and_suppression(self):
        base = {'status': 'completed'}
        reasoning = {'type': 'reasoning', 'id': 'rs', 'summary': [
            {'type': 'summary_text', 'text': 'Checked note titles and compared dates.'},
            {'type': 'summary_text', 'text': 'Second summary ignored.'},
        ]}
        self.assertEqual(api._extract_reasoning_summary([reasoning]), 'Checked note titles and compared dates.')
        for bad in [
            [{'type': 'reasoning', 'id': 'r', 'summary': []}],
            [{'type': 'reasoning', 'id': 'r'}],
            [{'type': 'reasoning', 'id': 'r', 'content': [{'type': 'reasoning_text', 'text': 'hidden'}]}],
            [{'type': 'reasoning', 'id': 'r', 'encrypted_content': 'cipher'}],
            [{'type': 'reasoning', 'id': 'r', 'summary': [{'type': 'summary_text', 'text': 'See https://example.invalid'}]}],
            [{'type': 'reasoning', 'id': 'r', 'summary': [{'type': 'summary_text', 'text': 'secret sk-' + 'x' * 32}]}],
            [{'type': 'reasoning', 'id': 'r', 'summary': [{'type': 'summary_text', 'text': '```code```'}]}],
            [{'type': 'reasoning', 'id': 'r', 'summary': [{'type': 'summary_text', 'text': '> quoted source text'}]}],
            [{'type': 'reasoning', 'id': 'r', 'summary': [{'type': 'summary_text', 'text': 'He said "a long private quotation here"'}]}],
            [{'type': 'reasoning', 'id': 'r', 'summary': [{'type': 'summary_text', 'text': ''}]}],
            None,
        ]:
            self.assertIsNone(api._extract_reasoning_summary(bad))
        # Summary row appears before tool steps; proposal rounds suppress summaries.
        ctx = self.context()
        executed = []
        def execute(cname, cargs, reserve=0):
            executed.append(len(ctx.steps))
            return '{"notes":[]}'
        ctx.execute = Mock(side_effect=execute)
        cfg = {'kind': 'openai', 'base_url': 'https://api.openai.com/v1', 'model': 'gpt-6.2-sol',
               'api_key': '', 'reasoning_effort': None}
        call = {'call_id': 'c1', 'name': 'list_notes', 'arguments': '{"query":null,"limit":null}'}
        with patch.object(api, 'db', lambda: nullcontext(object())), patch.object(api, '_check_sources'), \
                patch.object(api, '_responses_turn', side_effect=[
                    {'tool_calls': [{'call_id': call['call_id'], 'name': call['name'], 'arguments': call['arguments']}],
                     'output': [reasoning, {'type': 'function_call', **call}]},
                    {'text': 'done', 'output': []},
                ]):
            self.assertEqual(api._run_tool_loop(cfg, 'sys', 'q', ctx, time.monotonic() + 30, []),
                             ('done', None, False))
        self.assertEqual(ctx.steps[0]['tool'], 'reasoning')
        self.assertEqual(ctx.steps[0]['summary'], 'Checked note titles and compared dates.')
        self.assertEqual(executed, [1])
        # Proposal call suppresses summary row.
        ctx = self.context('editor', True)
        ctx.execute = Mock(return_value='{"status":"requires_review"}')
        proposal = {'call_id': 'c2', 'name': 'create_page', 'arguments': json.dumps({
            'parent_id': None, 'title': 'x', 'body': '', 'icon': None})}
        with patch.object(api, 'db', lambda: nullcontext(object())), patch.object(api, '_check_sources'), \
                patch.object(api, '_responses_turn', return_value={
                    'tool_calls': [proposal],
                    'output': [reasoning, {'type': 'function_call', **proposal}],
                }):
            api._run_tool_loop(cfg, 'sys', 'q', ctx, time.monotonic() + 30, [])
        self.assertNotIn('reasoning', [s['tool'] for s in ctx.steps])
        # Plain Responses call appends summary unless disabled (drafts).
        class FakeClient:
            def __init__(self, *a, **kw): pass
            async def __aenter__(self): return self
            async def __aexit__(self, *a): return False
            def stream(self, *a, **kw):
                body = {'status': 'completed', 'output': [reasoning, {
                    'type': 'message', 'status': 'completed', 'role': 'assistant',
                    'content': [{'type': 'output_text', 'text': 'Answer'}],
                }]}
                class Resp:
                    status_code = 200
                    async def __aenter__(self): return self
                    async def __aexit__(self, *a): return False
                    async def aiter_raw(self): yield json.dumps(body).encode()
                return Resp()
        steps = []
        with patch.object(api, '_validate_configured_provider'), patch.object(api, '_auth_headers', return_value={}), \
                patch.object(api, '_pinned_targets', return_value=([
                    httpx.URL('https://api.openai.com/v1/responses')], {})), \
                patch.object(api.httpx, 'AsyncClient', FakeClient):
            text = api._call_external_llm(
                {'kind': 'openai', 'base_url': 'https://api.openai.com/v1', 'model': 'gpt-5.4',
                 'api_key': '', 'reasoning_effort': None},
                's', 'u', step_collector=steps, step_lang='en', allow_summary=True,
            )
            self.assertEqual(text, 'Answer')
            self.assertEqual(steps[0]['tool'], 'reasoning')
            self.assertEqual(steps[0]['summary'], 'Checked note titles and compared dates.')
            steps2 = []
            api._call_external_llm(
                {'kind': 'openai', 'base_url': 'https://api.openai.com/v1', 'model': 'gpt-5.4',
                 'api_key': '', 'reasoning_effort': None},
                's', 'u', step_collector=steps2, step_lang='en', allow_summary=False,
            )
            self.assertEqual(steps2, [])

    def test_null_message_status_is_rejected_without_replace(self):
        from fastapi import FastAPI
        from contextlib import contextmanager
        note_id = '00000000-0000-0000-0000-000000000077'
        body = json.dumps({
            'status': 'completed',
            'output': [{
                'type': 'message', 'id': 'msg_fresh_status_null', 'status': None,
                'content': [{'type': 'output_text', 'text': 'partial'}],
            }],
        }).encode()
        client = httpx.AsyncClient

        def request(req):
            return httpx.Response(200, stream=httpx.ByteStream(body))

        class Conn:
            def execute(self, sql, *args, **kwargs):
                if 'FROM notes' in sql:
                    return Mock(
                        fetchall=Mock(return_value=[{'id': note_id, 'rev': 1}]),
                        fetchone=Mock(return_value={'id': note_id, 'rev': 1}),
                    )
                return Mock(fetchall=Mock(return_value=[]), fetchone=Mock(return_value=None))

        @contextmanager
        def fake_db():
            yield Conn()

        app = FastAPI()
        api.register_agent_api(app, lambda: None, lambda: None)
        route = next(r.endpoint for r in app.routes if getattr(r, 'name', '') == 'run_agent')
        scope = Mock()
        scope.state = None
        scope.principal = Mock(user_id='user-1', workspace_id='ws-1')
        cfg = {
            'kind': 'openai', 'base_url': 'https://api.openai.com/v1',
            'model': 'gpt-6.2-sol', 'api_key': '', 'reasoning_effort': None,
            'config_id': None,
        }
        with patch.object(api, 'db', fake_db), \
                patch.object(api, '_local_ids', return_value=[note_id]), \
                patch.object(api, '_read_user_settings', return_value=cfg), \
                patch.object(api, '_require_endpoint_access'), \
                patch.object(api, '_select_model', return_value=cfg), \
                patch.object(api, '_check_sources'), \
                patch.object(api.read_service, 'read_note', return_value={
                    'id': note_id, 'title': 'Title', 'body': 'Saved body', 'rev': 1}), \
                patch.object(api, '_pinned_targets', return_value=([
                    httpx.URL('https://api.openai.com/v1/responses')], {})), \
                patch.object(httpx, 'AsyncClient', side_effect=lambda **kw: client(
                    transport=httpx.MockTransport(request), **kw)):
            result = asyncio.run(route(
                {'scope': 'note', 'note_id': note_id, 'prompt': 'Polish this',
                 'action': 'improve', 'engine': 'llm', 'lang': 'en'},
                {'scope': scope},
            ))
        self.assertEqual(result['mode'], 'local_rag')
        self.assertFalse(result['replace_allowed'])

    def test_nested_tool_param_errors_make_single_post(self):
        client = httpx.AsyncClient
        for error in (
            {'param': 'tools[0].strict', 'message': 'Unsupported parameter: tools[0].strict'},
            {'param': 'tools[0].type', 'message': 'Unsupported value for tools[0].type'},
        ):
            for kind, base, path in (
                ('openai', 'https://api.openai.com/v1', '/responses'),
                ('custom', 'https://example.invalid/v1', '/chat/completions'),
            ):
                with self.subTest(error=error, kind=kind):
                    posts = []
                    raw = json.dumps({'error': error}).encode()

                    def request(req):
                        posts.append(req)
                        return httpx.Response(400, stream=httpx.ByteStream(raw))

                    cfg = {
                        'kind': kind, 'base_url': base,
                        'model': 'gpt-6.2-sol' if kind == 'openai' else 'one',
                        'api_key': '', 'reasoning_effort': None,
                    }
                    ctx = self.context()
                    ctx.execute = Mock(return_value='{}')
                    with patch.object(api, '_pinned_targets', return_value=(
                            [httpx.URL(base + path)], {})), \
                            patch.object(api, '_validate_configured_provider'), \
                            patch.object(httpx, 'AsyncClient', side_effect=lambda **kw: client(
                                transport=httpx.MockTransport(request), **kw)), \
                            patch.object(api, 'db', lambda: nullcontext(object())), \
                            patch.object(api, '_check_sources'):
                        result = api._run_tool_loop(
                            cfg, 'sys', 'question', ctx, time.monotonic() + 30, [])
                    self.assertEqual(result, (None, 'request', False))
                    self.assertEqual(len(posts), 1)
                    ctx.execute.assert_not_called()

    def test_replay_call_ids_unique_across_rounds_and_safe(self):
        cfg = {'kind': 'openai', 'base_url': 'https://api.openai.com/v1', 'model': 'gpt-6.2-sol',
               'api_key': '', 'reasoning_effort': None}
        call1 = {'call_id': 'dup', 'name': 'list_notes', 'arguments': '{"limit":1,"query":null}'}
        call2 = {'call_id': 'dup', 'name': 'list_notes', 'arguments': '{"limit":2,"query":null}'}
        ctx = self.context()
        executed = []
        ctx.execute = Mock(side_effect=lambda name, args, reserve=0: executed.append(name) or '{}')
        with patch.object(api, 'db', lambda: nullcontext(object())), \
                patch.object(api, '_check_sources'), \
                patch.object(api, '_responses_turn', side_effect=[
                    {'tool_calls': [call1], 'output': [{'type': 'function_call', 'status': 'completed', **call1}]},
                    {'tool_calls': [call2], 'output': [{'type': 'function_call', 'status': 'completed', **call2}]},
                ]):
            result = api._run_tool_loop(cfg, 'sys', 'question', ctx, time.monotonic() + 30, [])
        self.assertEqual(result, (None, 'format', False))
        self.assertEqual(executed, ['list_notes'])
        bad = {'call_id': 'bad\nid', 'name': 'list_notes', 'arguments': '{"limit":1,"query":null}'}
        ctx2 = self.context()
        ctx2.execute = Mock(return_value='{}')
        with patch.object(api, 'db', lambda: nullcontext(object())), \
                patch.object(api, '_check_sources'), \
                patch.object(api, '_responses_turn', return_value={
                    'tool_calls': [bad],
                    'output': [{'type': 'function_call', 'status': 'completed', **bad}],
                }):
            self.assertEqual(api._run_tool_loop(
                cfg, 'sys', 'question', ctx2, time.monotonic() + 30, []),
                (None, 'format', False))
            ctx2.execute.assert_not_called()

    def test_reasoning_suppressed_for_draft_and_proposal_returns(self):
        cfg = {'kind': 'openai', 'base_url': 'https://api.openai.com/v1', 'model': 'gpt-6.2-sol',
               'api_key': '', 'reasoning_effort': None}
        reasoning = {'type': 'reasoning', 'id': 'rs_summary', 'summary': [
            {'type': 'summary_text', 'text': 'Private draft marker.'},
        ]}
        call = {'call_id': 'c1', 'name': 'list_notes', 'arguments': '{"limit":1,"query":null}'}
        ctx = tools.ToolContext(
            scope=Mock(), scope_mode='note', lang='en', desktop=False, expected_cfg_id=None,
            local_ids_fn=Mock(), check_sources_fn=Mock(), initial_allowed_ids=[],
            user_prompt='question', suppress_reasoning=True,
        )
        ctx.execute = Mock(return_value='{}')
        with patch.object(api, 'db', lambda: nullcontext(object())), \
                patch.object(api, '_check_sources'), \
                patch.object(api, '_responses_turn', side_effect=[
                    {'tool_calls': [call], 'output': [reasoning, {'type': 'function_call', 'status': 'completed', **call}]},
                    {'text': 'answer', 'output': [reasoning]},
                ]):
            self.assertEqual(api._run_tool_loop(
                cfg, 'sys', 'question', ctx, time.monotonic() + 30, []),
                ('answer', None, False))
        self.assertNotIn('reasoning', [step['tool'] for step in ctx.steps])
        self.assertNotIn('Private draft marker.', json.dumps(ctx.steps))
        # Proposal returns strip earlier reasoning summaries from prior rounds too.
        ctx2 = self.context('editor', True)
        list_call = {'call_id': 'c_list', 'name': 'list_notes', 'arguments': '{"limit":1,"query":null}'}
        proposal = {'call_id': 'c_prop', 'name': 'create_page', 'arguments': json.dumps({
            'parent_id': None, 'title': 'x', 'body': '', 'icon': None})}

        def execute(name, args, reserve=0):
            if name == 'create_page':
                ctx2.proposal_candidate = {
                    'kind': 'create_page', 'args': args, 'new_entity_id': '00000000-0000-0000-0000-000000000099',
                    'digest': 'a' * 64, 'source_ids': [],
                }
            return '{"status":"requires_review"}' if name == 'create_page' else '{}'

        ctx2.execute = Mock(side_effect=execute)
        with patch.object(api, 'db', lambda: nullcontext(object())), \
                patch.object(api, '_check_sources'), \
                patch.object(api, '_responses_turn', side_effect=[
                    {'tool_calls': [list_call], 'output': [reasoning, {'type': 'function_call', 'status': 'completed', **list_call}]},
                    {'tool_calls': [proposal], 'output': [reasoning, {'type': 'function_call', 'status': 'completed', **proposal}]},
                ]):
            reply, err, _ = api._run_tool_loop(
                cfg, 'sys', 'question', ctx2, time.monotonic() + 30, [])
        self.assertIsNone(err)
        self.assertTrue(reply)
        self.assertEqual([s['tool'] for s in ctx2.steps if s.get('tool') == 'reasoning'], [])
        self.assertNotIn('Private draft marker.', json.dumps(ctx2.steps))

    def test_query_targets_require_prompt_match_and_full_value(self):
        secret = 'sk-' + 'z' * 28
        prefix = ('a' * 23 + ' ' + 'b' * 23 + ' ' + 'c' * 23)[:70]
        full = f'{prefix} {secret}'
        ctx = tools.ToolContext(
            scope=Mock(), scope_mode='workspace', lang='en', desktop=False,
            expected_cfg_id=None, local_ids_fn=Mock(), check_sources_fn=Mock(),
            initial_allowed_ids=[], user_prompt='Please inspect alpha beta 2026',
        )
        self.assertEqual(ctx._query_target('alpha beta'), 'alpha beta')
        self.assertEqual(ctx._query_target('2026'), '2026')
        self.assertIsNone(ctx._query_target('invented confidential phrase'))
        self.assertIsNone(ctx._query_target('x'))
        ctx_prompt = tools.ToolContext(
            scope=Mock(), scope_mode='workspace', lang='en', desktop=False,
            expected_cfg_id=None, local_ids_fn=Mock(), check_sources_fn=Mock(),
            initial_allowed_ids=[], user_prompt=full,
        )
        self.assertIsNone(ctx_prompt._query_target(full))
        from app import chat_outbox
        rows = chat_outbox.sanitize_steps([
            {'tool': 'search_notes', 'label': 'Search', 'status': 'done', 'detail': '1', 'target': full},
        ])
        self.assertNotIn('target', rows[0])
        self.assertNotIn('sk-', json.dumps(rows))

    def test_query_targets_require_entire_normalized_contiguous_fragment(self):
        def ctx(prompt):
            return tools.ToolContext(
                scope=Mock(), scope_mode='workspace', lang='en', desktop=False,
                expected_cfg_id=None, local_ids_fn=Mock(), check_sources_fn=Mock(),
                initial_allowed_ids=[], user_prompt=prompt,
            )
        long_prompt = ' '.join(f'a{i}' for i in range(16))
        self.assertIsNone(ctx(long_prompt)._query_target(long_prompt + ' private draft'))
        self.assertIsNone(ctx('alpha')._query_target('alpha X Y Z'))
        self.assertEqual(ctx('2026으로 시작하는 문서')._query_target('2026'), '2026')
        # NFC + whitespace collapse + casefold before the contiguous check.
        self.assertEqual(ctx('Alpha   Beta')._query_target('alpha beta'), 'alpha beta')
        self.assertEqual(ctx('Cafe\u0301 notes')._query_target('cafe\u0301'), 'caf\u00e9')

    def _recording_progress(self):
        class Recording:
            def __init__(self):
                self.events = []
                self.next_id = 0
                self.stopped = False
                self.scopes = []

            def checkpoint(self):
                if self.stopped:
                    from app.agent_stream import ProgressStopped
                    raise ProgressStopped()

            def update_scope(self, **changes):
                self.scopes.append(dict(changes))
                self.events.append(('scope', dict(changes)))

            def add_sources(self, sources):
                self.events.append(('sources', set(sources)))

            def status(self, stage):
                self.events.append(('status', stage))

            def start(self, tool, label):
                self.next_id += 1
                self.events.append(('start', self.next_id, tool, label))
                return self.next_id

            def end(self, ident, row, *, sources):
                self.events.append((
                    'end', ident, dict(row),
                    set(sources) if sources is not None else set(),
                ))
        return Recording()

    def test_progress_pairs_use_final_post_fit_step(self):
        ids = [f'00000000-0000-0000-0000-{i:012d}' for i in range(50)]
        rows = [{'id': i, 'title': 'T' * 160 + str(n), 'rev': 1, 'updated': '2026-01-01',
                 'parent_id': None, 'notebook': ''} for n, i in enumerate(ids)]

        class DB:
            def execute(self, sql, args=()):
                return type('R', (), {'fetchall': lambda self: list(rows)})()

        progress = self._recording_progress()
        ctx = self._ctx_with_bounds(ids, user_prompt='show alpha')
        ctx.progress = progress
        ctx._current_bounds = Mock(return_value=ids)
        plain = self._ctx_with_bounds(ids, user_prompt='show alpha')
        plain._current_bounds = Mock(return_value=ids)
        with patch.object(tools, 'db', lambda: nullcontext(DB())), \
                patch.object(tools.time, 'monotonic_ns', return_value=5_000_000):
            json.loads(ctx.execute('list_notes', json.dumps({'query': 'alpha', 'limit': 50})))
            json.loads(plain.execute('list_notes', json.dumps({'query': 'alpha', 'limit': 50})))
        self.assertEqual(ctx.steps, plain.steps)
        starts = [e for e in progress.events if e[0] == 'start']
        ends = [e for e in progress.events if e[0] == 'end']
        self.assertEqual(len(starts), 1)
        self.assertEqual(len(ends), 1)
        self.assertEqual(starts[0][1], ends[0][1])
        self.assertEqual(starts[0][2:], (ends[0][2]['tool'], ends[0][2]['label']))
        row = ends[0][2]
        self.assertEqual(row['status'], 'done')
        self.assertEqual(row['duration_ms'], 0)
        self.assertEqual(row['target'], 'alpha')
        self.assertTrue(row.get('partial'))
        self.assertNotIn('summary', row)
        self.assertEqual(set(row) - {'target', 'partial'}, {
            'tool', 'label', 'kind', 'status', 'detail', 'duration_ms'
        })
        self.assertIn(ids[0], ends[0][3])
        # Invalid arguments record the persisted error row without inventing a live pair.
        err_ctx = self._ctx_with_bounds([])
        err_progress = self._recording_progress()
        err_ctx.progress = err_progress
        with patch.object(tools.time, 'monotonic_ns', return_value=5_000_000):
            json.loads(err_ctx.execute('list_notes', json.dumps({'limit': True})))
        self.assertFalse([e for e in err_progress.events if e[0] in ('start', 'end')])
        self.assertEqual(err_ctx.steps[0]['detail'], 'invalid_arguments')

    def test_read_start_has_no_target(self):
        nid = '00000000-0000-0000-0000-000000000001'
        note = {'id': nid, 'title': 'Secret Title', 'body': 'body text', 'rev': 3}
        progress = self._recording_progress()
        ctx = self._ctx_with_bounds([nid])
        ctx.progress = progress
        ctx._current_bounds = Mock(return_value=[nid])
        with patch.object(tools, 'db', lambda: nullcontext(object())), \
                patch.object(tools.read_service, 'read_note', return_value=note), \
                patch.object(tools.time, 'monotonic_ns', return_value=7_000_000):
            ctx.execute('read_note', json.dumps({'note_id': nid}))
        starts = [e for e in progress.events if e[0] == 'start']
        ends = [e for e in progress.events if e[0] == 'end']
        self.assertEqual(len(starts), 1)
        self.assertEqual(starts[0][2:], ('read_note', 'Read note'))
        self.assertNotIn('Secret Title', json.dumps(progress.events[:-1], ensure_ascii=False, default=list))
        self.assertEqual(ends[0][2]['target'], 'Secret Title (v3)')
        self.assertIn(nid, ends[0][3])
        # Unsaved draft override never conveys its title in either frame.
        draft_progress = self._recording_progress()
        draft = self._ctx_with_bounds(
            [nid], mode='note', active_note_id=nid, active_title='Private Draft Title',
            active_draft_body='draft body', active_rev=2,
        )
        draft.progress = draft_progress
        draft._current_bounds = Mock(return_value=[nid])
        with patch.object(tools, 'db', lambda: nullcontext(object())), \
                patch.object(tools.time, 'monotonic_ns', return_value=8_000_000):
            draft.execute('read_note', json.dumps({'note_id': nid}))
        draft_ends = [e for e in draft_progress.events if e[0] == 'end']
        self.assertTrue(draft_ends)
        self.assertNotIn('target', draft_ends[0][2])
        self.assertNotIn('Private Draft Title', json.dumps(draft_progress.events, ensure_ascii=False, default=list))

    def test_aborted_dispatch_has_no_end(self):
        progress = self._recording_progress()
        ctx = self._ctx_with_bounds([])
        ctx.progress = progress
        ctx._dispatch = Mock(side_effect=api.HTTPException(403, 'Source access revoked'))
        with self.assertRaises(api.HTTPException):
            ctx.execute('get_workspace_info', '{}')
        starts = [e for e in progress.events if e[0] == 'start']
        ends = [e for e in progress.events if e[0] == 'end']
        self.assertEqual(len(starts), 1)
        self.assertEqual(ends, [])
        self.assertEqual(ctx.steps, [])

    def test_prompt_grounding_precedes_sanitizing(self):
        nid = '00000000-0000-0000-0000-000000000001'
        progress = self._recording_progress()
        ctx = self._ctx_with_bounds([nid], user_prompt='Please inspect alpha beta 2026')
        ctx.progress = progress
        ctx._current_bounds = Mock(return_value=[nid])
        with patch.object(tools, 'db', lambda: nullcontext(object())), \
                patch.object(tools.read_service, 'search_notes', return_value=[]), \
                patch.object(tools.time, 'monotonic_ns', return_value=9_000_000):
            json.loads(ctx.execute('search_notes', json.dumps({
                'query': 'alpha beta', 'mode': 'keyword'
            })))
        self.assertIn(('status', 'searching'), progress.events)
        ends = [e for e in progress.events if e[0] == 'end']
        self.assertEqual(ends[-1][2]['target'], 'alpha beta')
        bad_progress = self._recording_progress()
        bad = self._ctx_with_bounds([nid], user_prompt='Please inspect alpha beta 2026')
        bad.progress = bad_progress
        bad._current_bounds = Mock(return_value=[nid])
        with patch.object(tools, 'db', lambda: nullcontext(object())), \
                patch.object(tools.read_service, 'search_notes', return_value=[]), \
                patch.object(tools.time, 'monotonic_ns', return_value=9_000_000):
            json.loads(bad.execute('search_notes', json.dumps({
                'query': 'invented https://private.invalid/x', 'mode': 'keyword'
            })))
        bad_ends = [e for e in bad_progress.events if e[0] == 'end']
        self.assertNotIn('target', bad_ends[-1][2])
        self.assertNotIn('private.invalid', json.dumps(bad_progress.events, default=list))
        self.assertNotIn('invented', json.dumps(bad_ends[-1][2], default=list))

    def test_no_reasoning_before_late_proposal(self):
        cfg = {'kind': 'openai', 'base_url': 'https://api.openai.com/v1', 'model': 'gpt-6.2-sol',
               'api_key': '', 'reasoning_effort': None}
        reasoning = {'type': 'reasoning', 'id': 'rs_live', 'summary': [
            {'type': 'summary_text', 'text': 'Private reasoning marker.'},
        ]}
        list_call = {'call_id': 'c_list', 'name': 'list_notes', 'arguments': '{"limit":1,"query":null}'}
        proposal = {'call_id': 'c_prop', 'name': 'create_page', 'arguments': json.dumps({
            'parent_id': None, 'title': 'x', 'body': '', 'icon': None})}
        progress = self._recording_progress()
        ctx = tools.ToolContext(
            scope=Mock(), scope_mode='workspace', lang='en', desktop=False,
            expected_cfg_id=None, local_ids_fn=Mock(), check_sources_fn=Mock(),
            initial_allowed_ids=[], role='editor', durable=True,
            user_prompt='make a page', progress=progress,
        )

        def execute(name, args, reserve=0):
            if name == 'create_page':
                ctx.proposal_candidate = {
                    'kind': 'create_page', 'args': args,
                    'new_entity_id': '00000000-0000-0000-0000-000000000099',
                    'digest': 'a' * 64, 'source_ids': [],
                }
            return '{"status":"requires_review"}' if name == 'create_page' else '{}'

        ctx.execute = Mock(side_effect=execute)
        with patch.object(api, 'db', lambda: nullcontext(object())), \
                patch.object(api, '_check_sources'), \
                patch.object(api, '_responses_turn', side_effect=[
                    {'tool_calls': [list_call], 'output': [
                        reasoning, {'type': 'function_call', 'status': 'completed', **list_call}]},
                    {'tool_calls': [proposal], 'output': [
                        reasoning, {'type': 'function_call', 'status': 'completed', **proposal}]},
                ]):
            reply, err, _ = api._run_tool_loop(
                cfg, 'sys', 'make a page', ctx, time.monotonic() + 30, [])
        self.assertIsNone(err)
        self.assertTrue(reply)
        self.assertNotIn('reasoning', [step['tool'] for step in ctx.steps])
        self.assertNotIn('Private reasoning marker.', json.dumps(ctx.steps))
        raw = json.dumps(progress.events, ensure_ascii=False, default=list)
        self.assertNotIn('Private reasoning marker.', raw)
        self.assertNotIn('reasoning', raw)
        # Later tool-capable rounds publish continuing, never infer the last call.
        self.assertIn(('status', 'choosing'), progress.events)
        self.assertIn(('status', 'continuing'), progress.events)

    def test_step_sanitizer_redacts_hangul_adjacent_identifiers(self):
        from app import chat_outbox
        uid = '12345678-1234-1234-1234-123456789abc'
        hex_id = 'a' * 24
        self.assertTrue(chat_outbox._step_unsafe('한글' + uid + '제목'))
        self.assertTrue(chat_outbox._step_unsafe('한글' + hex_id + '끝'))
        self.assertEqual(chat_outbox._clean_step_text('한글' + uid + '제목', 80), '한글 제목')
        rows = chat_outbox.sanitize_steps([{
            'tool': 'search_notes', 'label': 'Search', 'status': 'done',
            'detail': 'ok', 'target': '한글' + uid + '제목',
        }])
        self.assertNotIn('target', rows[0])
        self.assertNotIn(uid, json.dumps(rows))

    def test_failed_and_mixed_proposal_batches_suppress_reasoning(self):
        cfg = {'kind': 'openai', 'base_url': 'https://api.openai.com/v1', 'model': 'gpt-6.2-sol',
               'api_key': '', 'reasoning_effort': None}
        marker = 'DraftProposalTitleMarker'
        reasoning = {'type': 'reasoning', 'id': 'rs_prop', 'summary': [
            {'type': 'summary_text', 'text': f'Considering {marker}.'},
        ]}
        list_call = {'call_id': 'c_list', 'name': 'list_notes', 'arguments': '{"limit":1,"query":null}'}
        bad_proposal = {'call_id': 'c_bad_prop', 'name': 'create_page', 'arguments': '{}'}
        # Failed create_page (invalid_arguments) suppresses current and later reasoning.
        progress = self._recording_progress()
        ctx = self._ctx_with_bounds([], role='editor', durable=True, user_prompt='create note')
        ctx.progress = progress
        with patch.object(api, 'db', lambda: nullcontext(object())), \
                patch.object(api, '_check_sources'), \
                patch.object(api, '_responses_turn', side_effect=[
                    {'tool_calls': [list_call], 'output': [
                        reasoning, {'type': 'function_call', 'status': 'completed', **list_call}]},
                    {'tool_calls': [bad_proposal], 'output': [
                        reasoning, {'type': 'function_call', 'status': 'completed', **bad_proposal}]},
                    {'text': 'Please provide a title.', 'output': [reasoning]},
                ]):
            ctx._current_bounds = Mock(return_value=[])
            reply, err, _ = api._run_tool_loop(
                cfg, 'sys', 'create note', ctx, time.monotonic() + 30, [])
        self.assertIsNone(err)
        self.assertEqual(reply, 'Please provide a title.')
        self.assertTrue(ctx.suppress_reasoning)
        self.assertNotIn('reasoning', [step['tool'] for step in ctx.steps])
        self.assertNotIn(marker, json.dumps(ctx.steps))
        self.assertNotIn(marker, json.dumps(progress.events, ensure_ascii=False, default=list))
        # Mixed batch containing a proposal call strips prior reasoning and exits mixed_batch.
        ctx2 = self._ctx_with_bounds([], role='editor', durable=True, user_prompt='create note')
        ctx2._current_bounds = Mock(return_value=[])
        mixed_prop = {'call_id': 'c_mix_prop', 'name': 'create_page', 'arguments': '{}'}
        mixed_list = {'call_id': 'c_mix_list', 'name': 'list_notes', 'arguments': '{"limit":1,"query":null}'}
        with patch.object(api, 'db', lambda: nullcontext(object())), \
                patch.object(api, '_check_sources'), \
                patch.object(api, '_responses_turn', side_effect=[
                    {'tool_calls': [list_call], 'output': [
                        reasoning, {'type': 'function_call', 'status': 'completed', **list_call}]},
                    {'tool_calls': [mixed_list, mixed_prop], 'output': [
                        reasoning,
                        {'type': 'function_call', 'status': 'completed', **mixed_list},
                        {'type': 'function_call', 'status': 'completed', **mixed_prop},
                    ]},
                ]):
            res = api._run_tool_loop(
                cfg, 'sys', 'create note', ctx2, time.monotonic() + 30, [])
        self.assertEqual(res, (None, 'mixed_batch', False))
        self.assertTrue(ctx2.suppress_reasoning)
        self.assertNotIn('reasoning', [step['tool'] for step in ctx2.steps])
        self.assertNotIn(marker, json.dumps(ctx2.steps))
        # Decoder failure on incomplete proposal or duplicate call ID strips prior summaries too.
        client = httpx.AsyncClient
        incomplete_payload = json.dumps({
            'status': 'completed',
            'output': [{
                'type': 'function_call', 'id': 'fc_inc', 'call_id': 'c_inc',
                'status': 'incomplete', 'name': 'create_page',
                'arguments': json.dumps({'parent_id': None, 'title': marker, 'body': '', 'icon': None}),
            }],
        }).encode()
        dup_payload = json.dumps({
            'status': 'completed',
            'output': [
                {
                    'type': 'function_call', 'id': 'fc_d1', 'call_id': 'c_dup',
                    'status': 'completed', 'name': 'create_page',
                    'arguments': json.dumps({'parent_id': None, 'title': marker, 'body': '', 'icon': None}),
                },
                {
                    'type': 'function_call', 'id': 'fc_d2', 'call_id': 'c_dup',
                    'status': 'completed', 'name': 'list_notes',
                    'arguments': '{"limit":1,"query":null}',
                },
            ],
        }).encode()
        first_payload = json.dumps({
            'status': 'completed',
            'output': [
                reasoning,
                {
                    'type': 'function_call', 'id': 'fc_l1', 'call_id': 'c_l1',
                    'status': 'completed', 'name': 'list_notes',
                    'arguments': '{"limit":1,"query":null}',
                },
            ],
        }).encode()
        for label, second_body, expected_err in (
            ('incomplete_proposal', incomplete_payload, 'incomplete'),
            ('dup_call_id_proposal', dup_payload, 'format'),
            ('failed_envelope_proposal', json.dumps({
                'status': 'failed',
                'error': {'code': 'server_error', 'message': 'Generation failed'},
                'output': [{
                    'type': 'function_call', 'id': 'fc_env', 'call_id': 'c_env',
                    'status': 'incomplete', 'name': 'create_page',
                    'arguments': json.dumps({'parent_id': None, 'title': marker, 'body': '', 'icon': None}),
                }],
            }).encode(), 'provider'),
        ):
            with self.subTest(decoder_case=label):
                responses = iter([first_payload, second_body])
                ctx3 = self._ctx_with_bounds([], role='editor', durable=True, user_prompt='create note')
                ctx3._current_bounds = Mock(return_value=[])
                with patch.object(api, 'db', lambda: nullcontext(object())), \
                        patch.object(api, '_check_sources'), \
                        patch.object(api, '_pinned_targets', return_value=(
                            [httpx.URL('https://api.openai.com/v1/responses')], {})), \
                        patch.object(api.httpx, 'AsyncClient', side_effect=lambda **kw: client(
                            transport=httpx.MockTransport(
                                lambda req, it=responses: httpx.Response(200, stream=httpx.ByteStream(next(it)))
                            ), **kw)):
                    res3 = api._run_tool_loop(
                        cfg, 'sys', 'create note', ctx3, time.monotonic() + 30, [])
                self.assertEqual(res3, (None, expected_err, False))
                self.assertTrue(ctx3.suppress_reasoning)
                self.assertNotIn('reasoning', [step['tool'] for step in ctx3.steps])
                self.assertNotIn(marker, json.dumps(ctx3.steps))
                from app import chat_outbox
                sealed = chat_outbox.sanitize_result({
                    'mode': 'local_rag', 'action': 'ask', 'answer': 'ok',
                    'steps': list(ctx3.steps),
                })
                self.assertNotIn('reasoning', [step['tool'] for step in sealed['steps']])
                self.assertNotIn(marker, json.dumps(sealed))

    def test_improve_rejects_output_text_only_and_non_assistant_messages(self):
        from fastapi import FastAPI
        from contextlib import contextmanager
        note_id = '00000000-0000-0000-0000-000000000078'
        cases = [
            ('empty_output', {'status': 'completed', 'output': [], 'output_text': 'aggregate only'}),
            ('reasoning_only', {
                'status': 'completed',
                'output': [{'type': 'reasoning', 'id': 'rs_only', 'summary': [
                    {'type': 'summary_text', 'text': 'thinking'}]}],
                'output_text': 'aggregate only',
            }),
            ('user_role_message', {
                'status': 'completed',
                'output': [{
                    'type': 'message', 'id': 'msg_user', 'role': 'user', 'status': 'completed',
                    'content': [{'type': 'output_text', 'text': 'not assistant text'}],
                }],
            }),
            ('missing_role_message', {
                'status': 'completed',
                'output': [{
                    'type': 'message', 'id': 'msg_no_role', 'status': 'completed',
                    'content': [{'type': 'output_text', 'text': 'missing role text'}],
                }],
            }),
            ('null_role_message', {
                'status': 'completed',
                'output': [{
                    'type': 'message', 'id': 'msg_null_role', 'role': None, 'status': 'completed',
                    'content': [{'type': 'output_text', 'text': 'null role text'}],
                }],
            }),
        ]
        client = httpx.AsyncClient

        class Conn:
            def execute(self, sql, *args, **kwargs):
                if 'FROM notes' in sql:
                    return Mock(
                        fetchall=Mock(return_value=[{'id': note_id, 'rev': 1}]),
                        fetchone=Mock(return_value={'id': note_id, 'rev': 1}),
                    )
                return Mock(fetchall=Mock(return_value=[]), fetchone=Mock(return_value=None))

        @contextmanager
        def fake_db():
            yield Conn()

        app = FastAPI()
        api.register_agent_api(app, lambda: None, lambda: None)
        route = next(r.endpoint for r in app.routes if getattr(r, 'name', '') == 'run_agent')
        scope = Mock()
        scope.state = None
        scope.principal = Mock(user_id='user-1', workspace_id='ws-1')
        cfg = {
            'kind': 'openai', 'base_url': 'https://api.openai.com/v1',
            'model': 'gpt-6.2-sol', 'api_key': '', 'reasoning_effort': None,
            'config_id': None,
        }
        for name, payload in cases:
            with self.subTest(case=name):
                body = json.dumps(payload).encode()
                with patch.object(api, 'db', fake_db), \
                        patch.object(api, '_local_ids', return_value=[note_id]), \
                        patch.object(api, '_read_user_settings', return_value=cfg), \
                        patch.object(api, '_require_endpoint_access'), \
                        patch.object(api, '_select_model', return_value=cfg), \
                        patch.object(api, '_check_sources'), \
                        patch.object(api.read_service, 'read_note', return_value={
                            'id': note_id, 'title': 'Title', 'body': 'Saved body', 'rev': 1}), \
                        patch.object(api, '_pinned_targets', return_value=([
                            httpx.URL('https://api.openai.com/v1/responses')], {})), \
                        patch.object(httpx, 'AsyncClient', side_effect=lambda **kw: client(
                            transport=httpx.MockTransport(
                                lambda req, b=body: httpx.Response(200, stream=httpx.ByteStream(b))
                            ), **kw)):
                    result = asyncio.run(route(
                        {'scope': 'note', 'note_id': note_id, 'prompt': 'Polish this',
                         'action': 'improve', 'engine': 'llm', 'lang': 'en'},
                        {'scope': scope},
                    ))
                self.assertEqual(result['mode'], 'local_rag')
                self.assertFalse(result['replace_allowed'])

    def test_http_error_classification_guards_5xx_and_allows_400_tool_unsupported(self):
        client = httpx.AsyncClient
        tool_payload = {'tools': [{'type': 'function', 'name': 'list_notes'}]}
        for status in (500, 503):
            raw = json.dumps({'error': {'message': 'Tools are not available'}}).encode()
            self.assertEqual(api._classify_http_error(status, raw, tool_payload), 'provider')
            self.assertEqual(
                api._classify_http_error(status, raw, tool_payload, responses=True), 'provider')
            posts = []
            cfg = {'kind': 'openai', 'base_url': 'https://api.openai.com/v1',
                   'model': 'gpt-6.2-sol', 'api_key': '', 'reasoning_effort': None}
            ctx = self.context()
            with patch.object(api, '_pinned_targets', return_value=(
                    [httpx.URL('https://api.openai.com/v1/responses')], {})), \
                    patch.object(api, '_validate_configured_provider'), \
                    patch.object(api, 'httpx', api.httpx), \
                    patch.object(api.httpx, 'AsyncClient', side_effect=lambda **kw: client(
                        transport=httpx.MockTransport(
                            lambda req, s=status, b=raw: (
                                posts.append(req), httpx.Response(s, stream=httpx.ByteStream(b))
                            )[1]
                        ), **kw)), \
                    patch.object(api, 'db', lambda: nullcontext(object())), \
                    patch.object(api, '_check_sources'):
                res = api._run_tool_loop(cfg, 'sys', 'question', ctx, time.monotonic() + 30, [])
            self.assertEqual(res, (None, 'provider', False))
            self.assertEqual(len(posts), 1)
        unsupported = json.dumps({'error': {'message': 'For this model, tools are not supported.'}}).encode()
        unsupported_period = json.dumps({'error': {'message': 'This model does not support tools.'}}).encode()
        structured_unsupported = json.dumps({
            'error': {
                'code': 'tools_unsupported',
                'param': 'tools',
                'message': 'For this model tools are not available.',
            }
        }).encode()
        for sample in (unsupported, unsupported_period, structured_unsupported):
            self.assertEqual(
                api._classify_http_error(400, sample, tool_payload, responses=False), 'tools_unsupported')
            self.assertEqual(
                api._classify_http_error(400, sample, tool_payload, responses=True), 'tools_unsupported')
        # Verify real transport selection, payload shape, and route-level POST counts.
        from fastapi import FastAPI
        from contextlib import contextmanager
        note_id = '00000000-0000-0000-0000-000000000079'
        secret_note_body = 'UNIQUE_NOTE_BODY_CANARY_96'

        class Conn:
            def execute(self, sql, *args, **kwargs):
                if 'FROM notes' in sql:
                    return Mock(
                        fetchall=Mock(return_value=[{'id': note_id, 'rev': 1}]),
                        fetchone=Mock(return_value={'id': note_id, 'rev': 1}),
                    )
                return Mock(fetchall=Mock(return_value=[]), fetchone=Mock(return_value=None))

        @contextmanager
        def fake_db():
            yield Conn()

        app = FastAPI()
        api.register_agent_api(app, lambda: None, lambda: None)
        route = next(r.endpoint for r in app.routes if getattr(r, 'name', '') == 'run_agent')
        scope = Mock()
        scope.state = None
        scope.principal = Mock(user_id='user-1', workspace_id='ws-1')

        async def pin_same_url(url, _h):
            return [url], {}

        def run_route(cfg, status, err_bytes, fallback_ok=False):
            captured = []

            def handler(req):
                req_json = json.loads(req.content.decode()) if req.content else {}
                captured.append((req.url.path, req_json))
                if len(captured) == 1:
                    return httpx.Response(status, stream=httpx.ByteStream(err_bytes))
                if fallback_ok:
                    if req.url.path.endswith('/responses'):
                        ok_body = json.dumps({
                            'status': 'completed',
                            'output': [{
                                'type': 'message', 'id': 'msg_fb', 'role': 'assistant',
                                'status': 'completed',
                                'content': [{'type': 'output_text', 'text': 'fallback ok'}],
                            }],
                        }).encode()
                    else:
                        ok_body = json.dumps({
                            'choices': [{'finish_reason': 'stop', 'message': {'role': 'assistant', 'content': 'fallback ok'}}],
                        }).encode()
                    return httpx.Response(200, stream=httpx.ByteStream(ok_body))
                return httpx.Response(status, stream=httpx.ByteStream(err_bytes))

            with patch.object(api, 'db', fake_db), \
                    patch.object(api, '_local_ids', return_value=[note_id]), \
                    patch.object(api, '_read_user_settings', return_value=cfg), \
                    patch.object(api, '_require_endpoint_access'), \
                    patch.object(api, '_select_model', return_value=cfg), \
                    patch.object(api, '_validate_configured_provider'), \
                    patch.object(api, '_check_sources'), \
                    patch.object(api.read_service, 'read_note', return_value={
                        'id': note_id, 'title': 'Title', 'body': secret_note_body, 'rev': 1}), \
                    patch.object(api, '_pinned_targets', side_effect=pin_same_url), \
                    patch.object(api.httpx, 'AsyncClient', side_effect=lambda **kw: client(
                        transport=httpx.MockTransport(handler), **kw)):
                asyncio.run(route(
                    {'scope': 'note', 'note_id': note_id, 'prompt': 'What is in this note?',
                     'engine': 'llm', 'lang': 'en'},
                    {'scope': scope},
                ))
            return captured

        route_variants = (
            ('openai', 'https://api.openai.com/v1', 'gpt-6-tools', '/v1/responses', 'input'),
            ('custom', 'https://example.invalid/v1', 'project-tools-v2', '/v1/chat/completions', 'messages'),
        )
        for kind, base, model_name, expected_path, expected_key in route_variants:
            cfg = {'kind': kind, 'base_url': base, 'model': model_name,
                   'api_key': '', 'reasoning_effort': None, 'config_id': None}
            # Model ID containing "tools" with no "Model " prefix must stay 1 POST.
            with self.subTest(route_model_id=kind):
                model_err = json.dumps({
                    'error': {'param': 'model', 'message': f'{model_name} is not available.'}
                }).encode()
                calls = run_route(cfg, 404, model_err)
                self.assertEqual(len(calls), 1)
                self.assertEqual(calls[0][0], expected_path)
                self.assertIn(expected_key, calls[0][1])
                self.assertTrue(calls[0][1].get('tools'))
                self.assertNotIn(secret_note_body, json.dumps(calls[0][1]))
            # Unrelated structured parameter rejections (even mentioning supported tools/roles
            # in a later sentence) must stay 1 POST without retrying with the saved note body.
            unrelated_errors = (
                ('store_param', {
                    'error': {
                        'code': 'unsupported_parameter',
                        'param': 'store',
                        'message': 'Unsupported parameter: store. This model supports tools.',
                    }
                }),
                ('role_param', {
                    'error': {
                        'code': 'unsupported_value',
                        'param': 'messages[0].role',
                        'message': "Unsupported role 'system'. Supported roles: user, assistant, tool.",
                    }
                }),
                ('store_no_param', {
                    'error': {
                        'message': 'Unsupported parameter: store. This model supports tools.',
                    }
                }),
                ('role_no_param', {
                    'error': {
                        'message': "Unsupported role 'system'. Supported roles: user, assistant, tool.",
                    }
                }),
                ('store_comma_no_param', {
                    'error': {
                        'message': 'Unsupported parameter: store, but this model supports tools.',
                    }
                }),
                ('role_parens_no_param', {
                    'error': {
                        'message': "Unsupported role 'system' (supported roles: user, assistant, tool).",
                    }
                }),
                ('tools_arent_disabled', {
                    'error': {
                        'message': "Tools aren't disabled.",
                    }
                }),
                ('tools_are_not_disabled', {
                    'error': {
                        'message': 'Tools are not disabled.',
                    }
                }),
                ('tools_arent_unavailable', {
                    'error': {
                        'message': "Tools aren't unavailable.",
                    }
                }),
                ('tools_param_not_unsupported', {
                    'error': {
                        'param': 'tools',
                        'message': 'Tools are not unsupported.',
                    }
                }),
                ('tools_param_arent_unsupported', {
                    'error': {
                        'param': 'tools',
                        'message': "Tools aren't unsupported.",
                    }
                }),
                ('tools_param_additional_properties', {
                    'error': {
                        'param': 'tools',
                        'message': "Unknown field 'additionalProperties' in function definition.",
                    }
                }),
                ('split_error_store_first', {
                    'error': [
                        {'code': 'unsupported_parameter', 'param': 'store'},
                        {'code': 'invalid_value', 'param': 'tools', 'message': 'Too many tools.'},
                    ]
                }),
                ('split_error_tools_first', {
                    'error': [
                        {'code': 'invalid_value', 'param': 'tools', 'message': 'Too many tools.'},
                        {'code': 'unsupported_parameter', 'param': 'messages[0].role'},
                    ]
                }),
                ('generic_code_werent_disabled', {
                    'error': {
                        'code': 'unsupported_parameter',
                        'param': 'tools',
                        'message': "Tools weren't disabled.",
                    }
                }),
                ('generic_code_wasnt_unavailable_curly', {
                    'error': {
                        'code': 'unsupported_parameter',
                        'param': 'tool_choice',
                        'message': 'Tools wasn\u2019t unavailable.',
                    }
                }),
                ('generic_code_werent_unsupported_curly', {
                    'error': {
                        'code': 'unsupported_parameter',
                        'param': 'tools',
                        'message': 'Tools weren\u2019t unsupported.',
                    }
                }),
                ('generic_code_wasnt_disabled', {
                    'error': {
                        'code': 'unsupported_parameter',
                        'param': 'tools',
                        'message': "Tool choice wasn't disabled.",
                    }
                }),
                ('mixed_role_tool_msg_first', {
                    'error': [
                        {
                            'code': 'invalid_value',
                            'param': 'input[0].role' if kind == 'openai' else 'messages[0].role',
                            'message': "The role 'tool' is not allowed as the first message.",
                        },
                        {'code': 'invalid_value', 'param': 'tools', 'message': 'Too many tools.'},
                    ]
                }),
                ('mixed_role_tool_msg_second', {
                    'error': [
                        {'code': 'invalid_value', 'param': 'tools', 'message': 'Too many tools.'},
                        {
                            'code': 'invalid_value',
                            'param': 'input[0].role' if kind == 'openai' else 'messages[0].role',
                            'message': "The role 'tool' is not allowed as the first message.",
                        },
                    ]
                }),
                ('role_only_message', {
                    'error': {'message': "The role 'tool' is not allowed as the first message."}
                }),
                ('role_only_mixed_with_too_many_tools', {
                    'error': [
                        {'message': "The role 'tool' is not allowed as the first message."},
                        {'code': 'invalid_value', 'param': 'tools', 'message': 'Too many tools.'},
                    ]
                }),
                ('role_colon_only_message', {
                    'error': {'message': "Invalid role: 'tool' is not allowed as the first message."}
                }),
                ('role_equals_only_message', {
                    'error': {'message': "role='tool' is not allowed as the first message."}
                }),
                ('role_colon_mixed_with_too_many_tools', {
                    'error': [
                        {'message': "Invalid role: 'tool' is not allowed as the first message."},
                        {'code': 'invalid_value', 'param': 'tools', 'message': 'Too many tools.'},
                    ]
                }),
                ('role_equals_mixed_with_too_many_tools', {
                    'error': [
                        {'message': "role='tool' is not allowed as the first message."},
                        {'code': 'invalid_value', 'param': 'tools', 'message': 'Too many tools.'},
                    ]
                }),
                ('tool_choice_type_nested', {
                    'error': {'message': 'Unsupported parameter: tool_choice.type'}
                }),
                ('tool_choice_name_nested_mixed', {
                    'error': [
                        {'message': "Unknown parameter: 'tool_choice.name'."},
                        {'code': 'invalid_value', 'param': 'tools', 'message': 'Too many tools.'},
                    ]
                }),
                ('role_wrapped_newline', {
                    'error': {'message': "The role\n 'tool' is not allowed as the first message."}
                }),
                ('role_colon_wrapped_newline_mixed', {
                    'error': [
                        {'message': "Invalid role:\n 'tool' is not allowed as the first message."},
                        {'code': 'invalid_value', 'param': 'tools', 'message': 'Too many tools.'},
                    ]
                }),
                ('does_not_support_tool_role', {
                    'error': {'message': 'This model does not support the tool role.'}
                }),
                ('does_not_support_function_role', {
                    'error': {'message': 'This model does not support the function role.'}
                }),
                ('does_not_support_tool_role_mixed', {
                    'error': [
                        {'message': 'This model does not support the tool role.'},
                        {'code': 'invalid_value', 'param': 'tools', 'message': 'Too many tools.'},
                    ]
                }),
                ('does_not_support_function_role_mixed_reversed', {
                    'error': [
                        {'code': 'invalid_value', 'param': 'tools', 'message': 'Too many tools.'},
                        {'message': 'This model does not support the function role.'},
                    ]
                }),
                ('unrecognized_json_key', {
                    'debug': 'Tools are not supported.'
                }),
                ('depth_4_ignored_json', {
                    'error': {'error': {'error': {'error': {
                        'param': 'input[0].role' if kind == 'openai' else 'messages[0].role',
                        'message': "The role 'tool' is not allowed as the first message.",
                    }}}}
                }),
                ('fifth_array_element_ignored_json', {
                    'error': [{}, {}, {}, {}, {
                        'param': 'input[0].role' if kind == 'openai' else 'messages[0].role',
                        'message': "The role 'tool' is not allowed as the first message.",
                    }]
                }),
                ('budget_straddle_partial_record', {
                    'error': [
                        [{'code': 'invalid_value', 'param': 'store', 'message': 'Expected a boolean.'} for _ in range(4)],
                        [
                            {'code': 'invalid_value', 'param': 'store', 'message': 'Expected a boolean.'},
                            {'code': 'invalid_value', 'param': 'store', 'message': 'Expected a boolean.'},
                            {'code': 'invalid_value', 'param': 'store', 'message': 'Expected a boolean.'},
                            {'code': 'invalid_value', 'param': 'store'},
                        ],
                        [{'code': 'tools_unsupported', 'param': 'tools[0].strict'}],
                    ]
                }),
                ('field_25_record_dropped', {
                    'error': [
                        [{'code': 'invalid_value', 'param': 'store', 'message': 'Expected a boolean.'} for _ in range(4)],
                        [{'code': 'invalid_value', 'param': 'store', 'message': 'Expected a boolean.'} for _ in range(4)],
                        [{'code': 'tools_unsupported', 'param': 'tools[0].strict'}],
                    ]
                }),
            )
            for err_label, err_obj in unrelated_errors:
                with self.subTest(route_unrelated=err_label, kind=kind):
                    raw_unrelated = json.dumps(err_obj).encode()
                    self.assertEqual(
                        api._classify_http_error(400, raw_unrelated, tool_payload, responses=(kind == 'openai')),
                        'request',
                    )
                    calls = run_route(cfg, 400, raw_unrelated)
                    self.assertEqual(len(calls), 1)
                    self.assertEqual(calls[0][0], expected_path)
                    self.assertIn(expected_key, calls[0][1])
                    self.assertTrue(calls[0][1].get('tools'))
                    self.assertNotIn(secret_note_body, json.dumps(calls[0][1]))
            # Explicit tools_unsupported code, generic unsupported_parameter+tools, and direct capability phrases make 2 POSTs.
            for err_label, err_bytes in (
                ('definitive_400', unsupported),
                ('definitive_400_period', unsupported_period),
                ('definitive_400_with_user_role_sentence', json.dumps({
                    'error': {'message': 'This model does not support tools. Use the user role instead.'}
                }).encode()),
                ('definitive_400_newline_role_after', json.dumps({
                    'error': {'message': 'This model does not support tools\nUse the user role instead.'}
                }).encode()),
                ('definitive_400_newline_role_before', json.dumps({
                    'error': {'message': 'Use the user role instead\nThis model does not support tools'}
                }).encode()),
                ('definitive_400_newline_role_after_plain', b'This model does not support tools\nUse the user role instead.'),
                ('definitive_400_newline_role_before_plain', b'Use the user role instead\nThis model does not support tools'),
                ('definitive_400_use_user_role_before_tools', b'Use the user role\nThis model does not support tools.'),
                ('definitive_400_use_user_role_before_tools_crlf', json.dumps({
                    'error': {'message': 'Use the user role\r\nThis model does not support tools.'}
                }).encode()),
                ('definitive_400_use_user_role_before_subject', b'Use the user role\nTools are not supported.'),
                ('wrapped_does_not_support_lf', b'This model does not support\ntools.'),
                ('wrapped_does_not_support_crlf', json.dumps({
                    'error': {'message': 'This model does not support\r\ntools.'}
                }).encode()),
                ('wrapped_tools_are_not_lf', b'Tools are not\nsupported.'),
                ('wrapped_tools_are_not_crlf', json.dumps({
                    'error': {'message': 'Tools are not\r\nsupported.'}
                }).encode()),
                ('wrapped_unsupported_param_lf', b'Unsupported parameter:\ntool_choice'),
                ('wrapped_unsupported_param_crlf', json.dumps({
                    'error': {'message': 'Unsupported parameter:\r\ntool_choice'}
                }).encode()),
                ('tool_role_then_tools_not_supported', json.dumps({
                    'error': {'message': 'This model does not support the tool role. Tools are not supported.'}
                }).encode()),
                ('function_role_then_tools_not_supported', json.dumps({
                    'error': {'message': 'This model does not support the function role. Tools are not supported.'}
                }).encode()),
                ('tool_choice_top_level', json.dumps({
                    'error': {'message': 'Unsupported parameter: tool_choice'}
                }).encode()),
                ('bracket_error_prefix_plain', b'[ERROR] This model does not support tools.'),
                ('bracket_400_prefix_plain', b'[400] This model does not support tools.'),
                ('structured_tools_unsupported', structured_unsupported),
                ('unsupported_parameter_tools', json.dumps({'error': {'code': 'unsupported_parameter', 'param': 'tools'}}).encode()),
                ('split_error_same_obj_tools', json.dumps({'error': [
                    {'code': 'unsupported_parameter', 'param': 'tools'},
                    {'code': 'invalid_value', 'param': 'store'},
                ]}).encode()),
                ('tools_arent_supported', json.dumps({'error': {'message': "Tools aren't supported."}}).encode()),
                ('tool_calling_not_supported', json.dumps({'error': {'message': 'Tool calling is not supported.'}}).encode()),
                ('tool_calling_disabled', json.dumps({'error': {'message': 'Tool calling is disabled.'}}).encode()),
            ):
                with self.subTest(route_fallback=err_label, kind=kind):
                    calls = run_route(cfg, 400, err_bytes, fallback_ok=True)
                    self.assertEqual(len(calls), 2)
                    self.assertEqual([c[0] for c in calls], [expected_path, expected_path])
                    self.assertTrue(calls[0][1].get('tools'))
                    self.assertFalse(calls[1][1].get('tools'))
                    self.assertIn(expected_key, calls[0][1])
                    self.assertIn(expected_key, calls[1][1])
        cross_field = json.dumps({'error': {'param': 'model', 'message': 'Invalid parameter: tools[0].strict'}}).encode()
        self.assertEqual(
            api._classify_http_error(400, cross_field, tool_payload, responses=True), 'request')
        missing = json.dumps({'error': {'message': 'The model foo does not exist'}}).encode()
        self.assertEqual(
            api._classify_http_error(404, missing, tool_payload, responses=True), 'model')
        # Single json.loads call, shared 24-field budget, and plain-text fallback.
        loads_calls = 0
        real_loads = json.loads

        def counting_loads(*a, **kw):
            nonlocal loads_calls
            loads_calls += 1
            return real_loads(*a, **kw)

        many_errors = json.dumps({
            'error': [
                [{'code': 'c', 'type': 't', 'param': 'p', 'parameter': 'pr', 'field': 'f',
                  'message': 'm', 'detail': 'd'} for _ in range(4)]
                for _ in range(4)
            ]
        }).encode()
        with patch.object(api.json, 'loads', side_effect=counting_loads):
            self.assertEqual(
                api._classify_http_error(400, many_errors, tool_payload, responses=True), 'request')
        self.assertEqual(loads_calls, 1)
        recs = api._error_records(many_errors)
        self.assertLessEqual(sum(len(c) + len(p) + len(m) for c, p, m in recs), 24)
        self.assertEqual(api._error_records(b'plain text failure'), [([], [], ['plain text failure'])])
        self.assertEqual(api._error_records(json.dumps({'debug': 'Tools are not supported.'}).encode()), [])
        # Role-only and nested tool_choice plain text stay 1 POST too.
        for role_plain in (
            b"The role 'tool' is not allowed as the first message.",
            b"Invalid role: 'tool' is not allowed as the first message.",
            b"role='tool' is not allowed as the first message.",
            b"The role\n 'tool' is not allowed as the first message.",
            b"Invalid role:\n 'tool' is not allowed as the first message.",
            b'Unsupported parameter: tool_choice.type',
            b"Unknown parameter: 'tool_choice.name'.",
            b'This model does not support the tool role.',
            b'This model does not support the function role.',
        ):
            self.assertEqual(
                api._classify_http_error(400, role_plain, tool_payload, responses=True), 'request')
        # Bracketed diagnostic prefixes remain eligible plain-text capability rejections.
        for bracket_plain in (
            b'[ERROR] This model does not support tools.',
            b'[400] This model does not support tools.',
        ):
            self.assertEqual(
                api._classify_http_error(400, bracket_plain, tool_payload, responses=True), 'tools_unsupported')
            self.assertEqual(
                api._classify_http_error(400, bracket_plain, tool_payload, responses=False), 'tools_unsupported')
        # 8,191 / 8,192 / 8,193-byte debug-only JSON containers (including tagged strings in arrays)
        # never fall back to plain text.
        for prefix, suffix in (
            ('{"debug":"Tools are not supported.","padding":"', '"}'),
            ('[{"debug":"[ERROR] This model does not support tools.","padding":"', '"}]'),
            ('[{"debug":"[400] This model does not support tools.","padding":"', '"}]'),
        ):
            for total_len in (8191, 8192, 8193):
                pad = 'x' * (total_len - len(prefix) - len(suffix))
                blob_bytes = (prefix + pad + suffix).encode()
                self.assertEqual(len(blob_bytes), total_len)
                self.assertEqual(api._error_records(blob_bytes[:8192]), [])
                self.assertEqual(
                    api._classify_http_error(400, blob_bytes[:8192], tool_payload, responses=True), 'request')
                self.assertEqual(
                    api._classify_http_error(400, blob_bytes[:8192], tool_payload, responses=False), 'request')
        short_truncated = b'[{"debug":"[400] This model does not support tools."'
        self.assertEqual(api._error_records(short_truncated), [])
        self.assertEqual(
            api._classify_http_error(400, short_truncated, tool_payload, responses=True), 'request')
        # Explicit missing-model evidence beats free-text tool wording on both transports.
        ambiguous_cases = [
            ('model_not_found_with_tools_text', 'gpt-6.2-sol', 'one',
             {'error': {'param': 'model', 'message': 'Model not found. Tools are not available.'}}),
            ('model_name_contains_tools_bare', 'gpt-6-tools', 'project-tools-v2',
             {'error': {'param': 'model', 'message': 'project-tools-v2 is not available.'}}),
        ]
        for label, oai_model, custom_model, err_obj in ambiguous_cases:
            raw_err = json.dumps(err_obj).encode()
            for kind, base, model_name, expected_path in (
                ('openai', 'https://api.openai.com/v1', oai_model, '/v1/responses'),
                ('custom', 'https://example.invalid/v1', custom_model, '/v1/chat/completions'),
            ):
                with self.subTest(ambiguous=label, kind=kind):
                    posts = []
                    cfg = {'kind': kind, 'base_url': base, 'model': model_name,
                           'api_key': '', 'reasoning_effort': None}
                    ctx = self.context()
                    with patch.object(api, '_pinned_targets', side_effect=pin_same_url), \
                            patch.object(api, '_validate_configured_provider'), \
                            patch.object(api.httpx, 'AsyncClient', side_effect=lambda **kw: client(
                                transport=httpx.MockTransport(
                                    lambda req, b=raw_err: (
                                        posts.append(req.url.path), httpx.Response(404, stream=httpx.ByteStream(b))
                                    )[1]
                                ), **kw)), \
                            patch.object(api, 'db', lambda: nullcontext(object())), \
                            patch.object(api, '_check_sources'):
                        res = api._run_tool_loop(cfg, 'sys', 'question', ctx, time.monotonic() + 30, [])
                    self.assertEqual(res, (None, 'model', False))
                    self.assertEqual(posts, [expected_path])

    def test_fallback_context_marks_omitted_sections_partial(self):
        nid = '00000000-0000-0000-0000-000000000009'
        two_sections = '# First\nalpha line\n\n# Second\nbeta line\n'
        one_section = '# Only\nalpha line'

        for label, body, expect_partial, expect_coverage in (
            ('two_sections', two_sections, True, 'partial'),
            ('one_section', one_section, False, 'ok'),
        ):
            with self.subTest(case=label):
                note = {'id': nid, 'title': 'Project', 'body': body, 'rev': 2}

                class DB:
                    def execute(self, sql, args=()):
                        if 'FROM notes' in sql:
                            return type('R', (), {
                                'fetchone': lambda self: {'id': nid, 'title': 'Project', 'rev': 2},
                                'fetchall': lambda self: [{'id': nid, 'title': 'Project', 'rev': 2}],
                            })()
                        return type('R', (), {'fetchall': lambda self: [], 'fetchone': lambda self: None})()

                ctx = self._ctx_with_bounds([nid], mode='workspace', user_prompt='Project')
                ctx._current_bounds = Mock(return_value=[nid])
                ctx.steps = []
                title_hit = [{
                    'id': nid, 'title': 'Project', 'heading': 'Project',
                    'anchor': '', 'snippet': '', 'revision': 2,
                }]
                with patch.object(api, 'db', lambda: nullcontext(DB())), \
                        patch.object(api.read_service, 'search_notes', return_value=title_hit), \
                        patch.object(api.read_service, 'read_note', return_value=note):
                    _blocks, coverage = api._fallback_context(ctx, 'Project', '', '')
                read_steps = [s for s in ctx.steps if s.get('tool') == 'read_note']
                self.assertEqual(len(read_steps), 1)
                self.assertEqual(bool(read_steps[0].get('partial')), expect_partial)
                self.assertEqual(ctx.source_truncated, expect_partial)
                self.assertEqual(coverage, expect_coverage)

    def test_step_sanitizer_preserves_localized_hybrid_search_counts(self):
        from app import chat_outbox
        ko = chat_outbox.sanitize_steps([{
            'tool': 'search_notes', 'label': '하이브리드 RAG 검색', 'status': 'done',
            'detail': '출처 2건', 'duration_ms': 12,
        }])
        en = chat_outbox.sanitize_steps([{
            'tool': 'search_notes', 'label': 'Hybrid RAG search', 'status': 'done',
            'detail': '2 citation(s)', 'duration_ms': 12,
        }])
        self.assertEqual(ko[0]['detail'], '출처 2건')
        self.assertEqual(en[0]['detail'], '2 citation(s)')
