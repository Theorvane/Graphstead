"""Offline protocol and resource-bound tests for agent tool turns."""
import ast
import asyncio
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


class AgentTools(unittest.TestCase):
    def test_schemas(self):
        self.assertEqual(len(tools.responses_tools('workspace')), 8)
        self.assertFalse(tools.chat_completion_tools('chat'))
        self.assertEqual(set(tools.SCOPE_TOOLS['note']), {'read_note', 'extract_tasks'})
        self.assertNotIn('list_databases', tools.SCOPE_TOOLS['graph'])
        for spec in tools.responses_tools('workspace'):
            self.assertTrue(spec['strict'])
            schema = spec['parameters']
            self.assertFalse(schema['additionalProperties'])
            self.assertEqual(set(schema['required']), set(schema['properties']))

    def test_arguments(self):
        for raw in ['[]', '{"q":1,"q":2}', '{"x":NaN}', '{"x":Infinity}',
                    json.dumps({'q':'a'*5000})]:
            with self.subTest(raw=raw[:20]), self.assertRaises(ValueError):
                tools.parse_arguments(raw)
        ctx = self.context()
        for raw in ['{"limit":true,"query":null}', '{"limit":2}', '{"limit":2,"query":"","extra":1}']:
            self.assertEqual(json.loads(ctx.execute('list_notes',raw))['error'], 'invalid_arguments')
        self.assertEqual(json.loads(ctx.execute('delete_note','{}'))['error'], 'tool_unavailable')

    def context(self):
        return tools.ToolContext(scope=Mock(), scope_mode='workspace', lang='en', desktop=False,
            expected_cfg_id=None, local_ids_fn=Mock(), check_sources_fn=Mock(), initial_allowed_ids=[])

    def test_aggregate_limit(self):
        ctx = self.context()
        with patch.object(ctx, '_dispatch', side_effect=[{'body':'a'*8100}]*8+[{'body':'b'*400}]*8):
            outputs = [ctx.execute('read_note',json.dumps({'note_id':str(i)})).encode() for i in range(16)]
        self.assertLessEqual(max(map(len, outputs)), 12288)
        self.assertLessEqual(sum(map(len, outputs)), 65536)

    def test_daemon_imports(self):
        for file in ['scripts/chatgpt_oauth.py','scripts/codex-bridge.py']:
            tree = ast.parse(Path(file).read_text())
            modules = [n.module for n in ast.walk(tree) if isinstance(n, ast.ImportFrom)]
            modules += [a.name for n in ast.walk(tree) if isinstance(n, ast.Import) for a in n.names]
            self.assertFalse({m.split('.')[0] for m in modules if m} & {'app','psycopg','psycopg2','sqlalchemy'})

    def loop(self, ctx, desktop=True, seconds=92):
        cfg = dict(base_url='codex://desktop' if desktop else 'https://example.invalid', model='one')
        with patch.object(api,'db'), patch.object(api,'_check_sources'):
            return api._run_tool_loop(cfg, 'rules', 'question', ctx, time.monotonic()+seconds, [])

    def test_sse_replay(self):
        reasoning = dict(type='reasoning', encrypted_content='opaque', summary=[])
        call = dict(type='function_call', call_id='abc', name='get_workspace_info', arguments='{}')
        result = oauth.stream_turn(stream(
            dict(type='response.output_item.done', output_index=0,item=reasoning),
            dict(type='response.function_call_arguments.delta',delta='{'),
            dict(type='response.function_call_arguments.delta',delta='}'),
            dict(type='response.output_item.done', output_index=1,item=call),
            dict(type='response.completed',response={'status':'completed'})))
        final = oauth.stream_turn(stream(dict(type='response.output_text.delta',delta='an'),
            dict(type='response.output_text.delta',delta='swer'),dict(type='response.completed')))
        ctx = self.context()
        ctx.execute = Mock(return_value='{}')
        with patch.object(api.codex_bridge,'turn',side_effect=[result,final]) as turn:
            self.assertEqual(self.loop(ctx), ('answer',None,False))
            self.assertEqual(turn.call_args.args[1][-3:], [reasoning,call,
                dict(type='function_call_output',call_id='abc',output='{}')])
        with self.assertRaises(ValueError):
            oauth.stream_turn(stream(dict(type='response.incomplete')))

    def test_http_turn(self):
        client = httpx.AsyncClient
        def request(req):
            self.assertEqual(req.url.path,'/chat/completions')
            fn = dict(name='get_workspace_info',arguments='{}')
            msg = dict(tool_calls=[dict(type='function',id='abc',function=fn)])
            return httpx.Response(status,stream=httpx.ByteStream(json.dumps(dict(choices=[dict(message=msg)])).encode()))
        def send():
            return asyncio.run(api._completion_turn('https://example.invalid',{},dict(tools=[{}])))
        with patch.object(api,'_pinned_targets',return_value=([httpx.URL('https://example.invalid/chat/completions')],{})), \
                patch.object(httpx,'AsyncClient',side_effect=lambda **kw:client(transport=httpx.MockTransport(request),**kw)):
            for status in (400,404,422):
                with self.assertRaises(api.ToolUnsupported):
                    send()
            status=200
            result=send()
        ctx = self.context()
        ctx.execute = Mock(return_value='{}')
        with patch.object(api,'_completion_turn',side_effect=[result,dict(text='ok')]) as turn:
            self.assertEqual(self.loop(ctx,False),('ok',None,False))
            self.assertEqual(turn.call_args.args[2]['messages'][-1],dict(role='tool',tool_call_id='abc',content='{}'))

    def test_limits(self):
        for batch, duplicate, count, turns in [(1,False,5,6),(5,False,16,5),(1,True,1,3)]:
            ctx = self.context()
            ctx.execute = Mock(return_value='{}')
            def response(*args,**kw):
                if not kw['tools']:
                    return dict(text='final')
                return dict(tool_calls=[dict(call_id=str(i),name='list_notes',
                    arguments=json.dumps({'limit':1 if duplicate else turn.call_count*5+i,'query':None}))
                    for i in range(batch)])
            with patch.object(api.codex_bridge,'turn',side_effect=response) as turn:
                self.assertEqual(self.loop(ctx,seconds=-1),(None,'timeout',False))
                turn.assert_not_called()
                self.assertEqual(self.loop(ctx), ('final',None,False))
                self.assertEqual(ctx.execute.call_count,count)
                self.assertEqual(turn.call_count,turns)
