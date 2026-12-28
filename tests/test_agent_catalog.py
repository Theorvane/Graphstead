"""Synthetic provider and queue tests. No OAuth storage or live requests."""
import io
import json
import runpy
import sys
import time
import unittest
from unittest.mock import patch, Mock
from app import agent_api as agent, codex_bridge as bridge
from scripts import chatgpt_oauth as oauth


class Catalog(unittest.TestCase):
    def setUp(self):
        self.session = object.__new__(oauth.Session)
        self.session.error = None
        self.session.data = dict(expires=time.time()+600,refresh_token='private',access_token='private')
        model = dict(visibility='list',slug='example',display_name='Example',default_reasoning_level='high',
                     supported_reasoning_levels=[dict(effort=e) for e in ('high','persistent','ultra')],
                     sub='private',client_id='private')
        self.raw = json.dumps(dict(models=[model,model,{},dict(model,slug='../bad'),
                                          dict(model,slug='hidden',visibility='hide')])).encode()
        self.item = dict(id='example',label='Example',default_effort='high',efforts=['high'])

    def test_discovery_retry(self):
        err = oauth.HTTPError('https://example.invalid',401,'expired',{},None)
        with patch.object(oauth,'fetch',side_effect=[err,io.BytesIO(self.raw)]), \
             patch.object(self.session,'refresh',return_value=True) as refresh:
            self.assertEqual(self.session.models(),dict(items=[self.item]))
            refresh.assert_called_once()
        for invalid in (b'{}',b'x'*1048577):
            with patch.object(oauth,'fetch',return_value=io.BytesIO(invalid)):
                self.assertEqual(self.session.models(),dict(error='provider'))

    def test_inference(self):
        with patch.object(oauth,'fetch',side_effect=lambda *a,**k:io.BytesIO(self.raw)) as fetch, \
             patch.object(oauth,'stream_text',return_value='answer'):
            self.assertEqual(self.session.infer('s','u'),dict(error='model'))
            for effort in ('ultra','persistent','low'):
                self.assertEqual(self.session.infer('s','u','example',effort),dict(error='effort'))
            self.assertTrue(all(call.args[0].endswith('/models') for call in fetch.call_args_list))
            for effort in ('high',None):
                self.assertEqual(self.session.infer('s','u','example',effort),dict(text='answer'))
                expected = dict(model='example',instructions='s',store=False,stream=True,
                                input=[dict(role='user',content='u')])
                if effort:
                    expected['reasoning'] = dict(effort=effort)
                self.assertEqual(fetch.call_args.kwargs['body'],expected)

    def test_queue(self):
        with patch.dict(sys.modules,chatgpt_oauth=oauth):
            execute = runpy.run_path('scripts/codex-bridge.py')['execute']
        session = Mock()
        self.assertIs(execute(session,dict(action='models')),session.models.return_value)
        self.assertRaises(ValueError,execute,session,dict(action='models',token='private'))
        job = dict(action='infer',model='example',user='u',system='s',effort='high')
        for field,value in [('model','../bad'),('effort','persistent'),('effort',None)]:
            self.assertEqual(execute(session,{**job,field:value}),dict(error=field))
        session.infer.assert_not_called()
        execute(session,job)
        session.infer.assert_called_once_with('s','u',model='example',effort='high')
        with patch.object(bridge,'running',return_value=True):
            self.assertEqual(bridge.send(dict(job,user='한'*50000)),dict(error='provider'))
        with patch.object(bridge,'send',return_value=dict(items=[dict(self.item,token='private')])):
            self.assertEqual(bridge.models(),dict(items=[self.item]))

    def test_registration_and_overrides(self):
        payload = dict(base_url='https://example.invalid',model='example')
        candidate = dict(kind='custom',name='Team',base_url='https://example.invalid',expected_config_id=None)
        draft = agent.validate_provider_settings(candidate)
        self.assertEqual((draft['kind'],draft['name'],draft['base_url'],draft['api_key']),
                         ('custom','Team','https://example.invalid',None))
        for extra in [dict(model='example'),dict(reasoning_effort='high'),dict(enabled=False),
                      dict(user_id='other'),dict(api_key=None),dict(remove=True),
                      dict(name='OpenAI'),dict(name=''),dict(name='x'*81),
                      dict(base_url='http://example.invalid')]:
            self.assertRaises(ValueError,agent.validate_provider_settings,{**candidate,**extra})
        self.assertRaises(ValueError,agent.validate_provider_settings,dict(base_url='',model='',enabled=False))
        fixed = dict(kind='openai',api_key='fixture',expected_config_id=None)
        self.assertEqual(agent.validate_provider_settings(fixed)['base_url'],'https://api.openai.com/v1')
        for extra in [dict(base_url='https://api.openai.com/v1'),dict(name='OpenAI'),
                      dict(api_key=None),dict(api_key='')]:
            self.assertRaises(ValueError,agent.validate_provider_settings,{**fixed,**extra})
        self.assertRaises(ValueError,agent.validate_provider_settings,
                          dict(kind='codex',api_key='',expected_config_id=None))
        with patch.object(agent,'_discover_catalog',return_value=[self.item]):
            self.assertRaises(agent.HTTPException,agent._select_model,dict(reasoning_effort='low'),payload)
            self.assertEqual(agent._select_model(dict(reasoning_effort='high'),payload)['reasoning_effort'],'high')
