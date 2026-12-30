"""Personal connection isolation using the disposable PostgreSQL fixture."""
import asyncio
import contextlib
import json
import os
import socket
from unittest.mock import AsyncMock, patch
from uuid import uuid4

from cryptography.fernet import Fernet
from fastapi import FastAPI, HTTPException

from app import agent_api as agent, workspace_api
from app.access import AccessScope
from app.domain.access import Principal
from app.migrations import migrate
from app.workspace_migration import DEFAULT, OWNER
from test_knowledge_sql import _KnowledgeDatabaseFixture


@contextlib.contextmanager
def fixed_provider_transport():
    requests = []

    class StreamResponse:
        def __init__(self, body):
            self.status_code = 200
            self.body = body

        async def __aenter__(self):
            return self

        async def __aexit__(self, *args):
            return False

        async def aiter_raw(self):
            yield json.dumps(self.body).encode()

    class Client:
        def __init__(self, *args, **kwargs):
            pass

        async def __aenter__(self):
            return self

        async def __aexit__(self, *args):
            return False

        def stream(self, method, url, headers=None, extensions=None, json=None):
            requests.append({
                'method': method, 'url': str(url),
                'headers': dict(headers or {}), 'json': json,
            })
            if method == 'GET':
                return StreamResponse({'data': [
                    {'id': 'gpt-fixture'}, {'id': 'gemini-fixture'},
                    {'id': 'text-embedding-3-small'},
                ]})
            return StreamResponse({'choices': [{
                'message': {'content': 'fixed completion'}, 'finish_reason': 'stop',
            }]})

    public = [(socket.AF_INET, socket.SOCK_STREAM, 6, '', ('93.184.216.34', 443))]
    with patch.object(asyncio.BaseEventLoop, 'getaddrinfo', AsyncMock(return_value=public)), \
            patch.object(agent.httpx, 'AsyncClient', Client):
        yield requests



class PersonalSettings(_KnowledgeDatabaseFixture):
    def setUp(self):
        super().setUp()
        for module in (agent, workspace_api):
            self.patches.enter_context(patch.object(module, 'db', self.db))
        self.patches.enter_context(patch.dict(os.environ, AGENT_ENCRYPTION_KEY=Fernet.generate_key().decode()))
        app = FastAPI()
        agent.register_agent_api(app, lambda: None, lambda: None)
        self.routes = {r.name:r.endpoint for r in app.routes}
        self.uid, self.wid = str(uuid4()), str(uuid4())
        self.viewer = AccessScope(Principal(self.uid, DEFAULT))
        self.editor = AccessScope(Principal(self.uid, self.wid))
        with self.db() as c:
            c.execute("INSERT INTO app_users(id,username) VALUES(%s,'reader')", (self.uid,))
            c.execute("INSERT INTO workspaces VALUES(%s,'other')", (self.wid,))
            c.execute("INSERT INTO workspace_members VALUES(%s,%s,'viewer'),(%s,%s,'editor')",
                      (DEFAULT,self.uid,self.wid,self.uid))
        self.real_discover = agent._discover_catalog
        self.catalog = self.patches.enter_context(patch.object(agent, '_discover_catalog',
            return_value=[dict(id=i,label=i,default_effort=None,efforts=[]) for i in ('one','two')]))

    def get(self, scope):
        return self.routes['get_agent_settings']({'scope':scope})

    def _version(self):
        with self.db() as c:
            return c.execute('SELECT version FROM access_version WHERE id=1').fetchone()['version']

    def save(self, scope, kind='custom', *, name='Team', base_url=None, api_key=None,
             provider_id=None, expected_provider_rev=None, expected_config_id='auto', **extra):
        current = self.get(scope)
        body = {
            'kind': kind,
            'expected_config_id': current['config_id'] if expected_config_id == 'auto' else expected_config_id,
        }
        if kind == 'custom':
            body['name'] = name
            body['base_url'] = base_url if base_url is not None else 'https://example.invalid'
        elif kind in ('ollama', 'lmstudio'):
            if base_url is not None:
                body['base_url'] = base_url
        if kind in ('openai', 'gemini') and api_key is not None:
            body['api_key'] = api_key
        if kind in ('custom', 'ollama', 'lmstudio') and api_key is not None:
            body['api_key'] = api_key
        if provider_id is not None:
            body['provider_id'] = provider_id
            body['expected_provider_rev'] = expected_provider_rev
        body.update(extra)
        return asyncio.run(self.routes['update_agent_settings'](body, {'scope':scope}))

    def edit(self, scope, provider, **fields):
        current = self.get(scope)
        body = {
            'kind': provider['kind'],
            'provider_id': provider['provider_id'],
            'expected_provider_rev': provider['provider_rev'],
            'expected_config_id': current['config_id'],
        }
        if provider['kind'] == 'custom':
            body['name'] = fields.pop('name', provider['name'])
            body['base_url'] = fields.pop('base_url', provider['base_url'])
        elif provider['kind'] in ('ollama', 'lmstudio') and 'base_url' in fields:
            body['base_url'] = fields.pop('base_url')
        if 'api_key' in fields:
            body['api_key'] = fields.pop('api_key')
        body.update(fields)
        return asyncio.run(self.routes['update_agent_settings'](body, {'scope':scope}))

    def remove(self, scope, provider, expected_config_id='auto'):
        current = self.get(scope)
        body = {
            'remove': True,
            'provider_id': provider['provider_id'],
            'expected_provider_rev': provider['provider_rev'],
            'expected_config_id': current['config_id'] if expected_config_id == 'auto' else expected_config_id,
        }
        return asyncio.run(self.routes['update_agent_settings'](body, {'scope':scope}))

    def draft_test(self, scope, body):
        return asyncio.run(self.routes['test_agent'](body, {'scope':scope}))

    def select(self, scope, saved, model, effort=None, provider=None):
        if provider is None:
            provider = next(p for p in saved['providers'] if p['provider_id'] == saved['provider_id'])
        return asyncio.run(self.routes['update_agent_selection']({
            'expected_config_id': saved['config_id'],
            'provider_id': provider['provider_id'],
            'expected_provider_rev': provider['provider_rev'],
            'model': model,
            'reasoning_effort': effort,
        }, {'scope':scope}))

    def test_upgrade(self):
        with self.db() as c:
            c.execute("DROP TABLE user_agent_settings")
            c.execute("DROP TABLE user_agent_providers")
            c.execute("DELETE FROM schema_migrations WHERE version IN (25,26,31)")
            c.execute("""INSERT INTO workspace_agent_settings(workspace_id,enabled,base_url,model)
                VALUES(%s,false,'codex://desktop','Codex (ChatGPT)'),(%s,true,'https://example.invalid','two')""",
                      (DEFAULT,self.wid))
            migrate(c)
            migrate(c)
            self.assertEqual(c.execute('SELECT count(*) n FROM schema_migrations WHERE version=25').fetchone()['n'],1)
            self.assertEqual(c.execute('SELECT count(*) n FROM schema_migrations WHERE version=31').fetchone()['n'],1)
            self.assertEqual(c.execute('SELECT count(*) n FROM user_agent_settings').fetchone()['n'],0)
            self.assertEqual(c.execute('SELECT count(*) n FROM user_agent_providers').fetchone()['n'],0)
            self.assertEqual(c.execute('SELECT count(*) n FROM workspace_agent_settings').fetchone()['n'],2)
        for scope in (self.editor,self.scope):
            self.assertFalse(self.get(scope)['enabled'])
            self.assertEqual(self.get(scope)['providers'], [])

    def test_upgrade_preserves_choices(self):
        from psycopg.errors import CheckViolation
        cols = 'user_id,base_url,model,api_key,reasoning_effort,config_id,updated'
        with self.db() as c:
            c.execute("ALTER TABLE user_agent_settings DROP CONSTRAINT user_agent_selected_provider_fk")
            c.execute("ALTER TABLE user_agent_settings DROP COLUMN provider_id")
            c.execute("DROP TABLE user_agent_providers")
            c.execute("DELETE FROM schema_migrations WHERE version=31")
            c.execute("ALTER TABLE user_agent_settings DROP CONSTRAINT user_agent_effort_requires_model")
            c.execute("ALTER TABLE user_agent_settings ALTER COLUMN model SET NOT NULL")
            c.execute("DELETE FROM schema_migrations WHERE version=26")
            key = 'enc:v1:' + Fernet(Fernet.generate_key()).encrypt(b'fixture').decode()
            c.execute("INSERT INTO user_agent_settings(user_id,base_url,model,api_key,reasoning_effort) VALUES(%s,'https://example.invalid','one',%s,'high')",(self.uid,key))
            before = c.execute(f'SELECT {cols} FROM user_agent_settings').fetchall()
            migrate(c)
            migrate(c)
            self.assertEqual(before,c.execute(f'SELECT {cols} FROM user_agent_settings').fetchall())
            self.assertEqual(c.execute('SELECT count(*) n FROM schema_migrations WHERE version=26').fetchone()['n'],1)
            row = c.execute('SELECT provider_id FROM user_agent_settings WHERE user_id=%s',(self.uid,)).fetchone()
            provider = c.execute('SELECT * FROM user_agent_providers WHERE user_id=%s',(self.uid,)).fetchall()
            self.assertEqual(len(provider), 1)
            self.assertEqual((provider[0]['kind'], provider[0]['name'], provider[0]['api_key']),
                             ('custom', 'Custom 1', key))
            self.assertEqual(provider[0]['provider_id'], row['provider_id'])
            c.execute('UPDATE user_agent_settings SET model=NULL, reasoning_effort=NULL')
            with self.assertRaises(CheckViolation):
                with c.transaction():
                    c.execute("UPDATE user_agent_settings SET reasoning_effort='high'")

    def test_v30_upgrade_preserves_legacy_projection(self):
        with self.db() as c:
            c.execute("ALTER TABLE user_agent_settings DROP CONSTRAINT user_agent_selected_provider_fk")
            c.execute("ALTER TABLE user_agent_settings DROP COLUMN provider_id")
            c.execute("DROP TABLE user_agent_providers")
            c.execute("DELETE FROM schema_migrations WHERE version=31")
            fernet = Fernet(Fernet.generate_key())
            key = 'enc:v1:' + fernet.encrypt(b'legacy-key').decode()
            users = {'openai': 'openai-user', 'gemini': 'gemini-user', 'custom': 'custom-user'}
            ids = {k: str(uuid4()) for k in users}
            for k, name in users.items():
                c.execute("INSERT INTO app_users(id,username) VALUES(%s,%s)", (ids[k], name))
            rows = [
                (ids['openai'], 'https://api.openai.com/v1', 'one', key, 'high'),
                (ids['gemini'], 'https://generativelanguage.googleapis.com/v1beta/openai', 'two', '', None),
                (OWNER, 'codex://desktop', 'one', '', None),
                (ids['custom'], 'https://example.invalid/v1', None, '', None),
            ]
            for uid, url, model, api_key, effort in rows:
                c.execute("INSERT INTO user_agent_settings(user_id,base_url,model,api_key,reasoning_effort) VALUES(%s,%s,%s,%s,%s)",
                          (uid, url, model, api_key, effort))
            cols = 'user_id,base_url,model,api_key,reasoning_effort,config_id,updated'
            before = c.execute(f'SELECT {cols} FROM user_agent_settings ORDER BY user_id').fetchall()
            migrate(c)
            migrate(c)
            self.assertEqual(before, c.execute(f'SELECT {cols} FROM user_agent_settings ORDER BY user_id').fetchall())
            self.assertEqual(c.execute('SELECT count(*) n FROM schema_migrations WHERE version=31').fetchone()['n'],1)
            mapping = {str(r['user_id']): (r['kind'], r['name']) for r in c.execute('SELECT * FROM user_agent_providers').fetchall()}
            self.assertEqual(mapping[ids['openai']], ('openai', 'OpenAI'))
            self.assertEqual(mapping[ids['gemini']], ('gemini', 'Gemini'))
            self.assertEqual(mapping[OWNER], ('codex', 'ChatGPT'))
            self.assertEqual(mapping[ids['custom']], ('custom', 'Custom 1'))
            for uid in [ids['openai'], ids['gemini'], OWNER, ids['custom']]:
                joined = c.execute('SELECT p.provider_rev FROM user_agent_settings s JOIN user_agent_providers p ON (p.user_id,p.provider_id)=(s.user_id,s.provider_id) WHERE s.user_id=%s',(uid,)).fetchone()
                self.assertIsNotNone(joined)

    def test_isolation_and_cascade(self):
        viewer_saved = self.save(self.viewer,api_key='viewer-key')
        self.assertTrue(viewer_saved['enabled'])
        self.assertEqual(len(viewer_saved['providers']),1)
        self.assertFalse(self.get(self.scope)['enabled'])
        owner_saved = self.save(self.scope,api_key='owner-key')
        self.select(self.scope,owner_saved,'two')
        self.assertEqual(self.get(self.editor), self.get(self.viewer))
        for who, key in [(self.scope,'owner-key'),(self.editor,'viewer-key')]:
            with self.db() as c:
                cfg = agent._read_user_settings(who,c)
                self.assertEqual(agent._auth_headers(cfg)['Authorization'],'Bearer '+key)
                self.assertNotIn(key,cfg['api_key'])
                self.assertNotIn('api_key',self.get(who))
        removed = self.remove(self.editor, viewer_saved['providers'][0])
        self.assertFalse(removed['enabled'])
        self.assertEqual(removed['providers'], [])
        self.assertEqual(self.get(self.scope)['model'],'two')
        with self.db() as c:
            c.execute('DELETE FROM workspace_members WHERE user_id=%s',(self.uid,))
            c.execute('DELETE FROM app_users WHERE id=%s',(self.uid,))
            self.assertIsNone(c.execute('SELECT 1 FROM user_agent_settings WHERE user_id=%s',(self.uid,)).fetchone())
            self.assertIsNone(c.execute('SELECT 1 FROM user_agent_providers WHERE user_id=%s',(self.uid,)).fetchone())

    def test_restricted_endpoints_and_sources(self):
        with self.assertRaises(HTTPException) as exc:
            self.save(self.viewer, kind='codex')
        self.assertEqual(exc.exception.status_code,403)
        for kind in ('ollama','lmstudio'):
            with self.assertRaises(HTTPException) as exc:
                self.save(self.viewer, kind=kind)
            self.assertEqual(exc.exception.status_code,403)
        self.assertTrue(self.save(self.scope, kind='codex')['enabled'])
        self.assertTrue(self.save(self.scope, kind='ollama')['enabled'])
        self.assertTrue(self.save(self.scope, kind='lmstudio')['enabled'])
        with self.db() as c:
            c.execute("INSERT INTO note_shares(note_id,user_id,role,created_by) VALUES(%s,%s,'viewer',%s)",
                      (self.nid,self.uid,OWNER))
            self.assertIn(self.nid,self.editor.ids(c))
            self.assertNotIn(self.nid,agent._local_ids(self.editor,c))
            c.execute('DELETE FROM workspace_members WHERE user_id=%s',(self.uid,))
        with self.assertRaises(HTTPException):
            self.get(self.editor)

    def test_config_changed_during_discovery(self):
        self.save(self.viewer)
        def race(cfg):
            with self.db() as c:
                c.execute('UPDATE user_agent_settings SET config_id=gen_random_uuid() WHERE user_id=%s',(self.uid,))
            return self.catalog.return_value
        self.catalog.side_effect = race
        with self.assertRaises(HTTPException) as exc:
            self.save(self.editor, name='Other')
        self.assertEqual(exc.exception.status_code,409)
        self.assertEqual(self.get(self.viewer)['model'],'')

    def test_remove_during_probe_discovery(self):
        saved = self.save(self.viewer, api_key='synthetic')
        provider = saved['providers'][0]
        draft = {
            'kind': 'custom', 'name': provider['name'], 'base_url': provider['base_url'],
            'provider_id': provider['provider_id'],
            'expected_provider_rev': provider['provider_rev'],
            'expected_config_id': saved['config_id'],
        }
        def remove(cfg):
            with self.db() as c:
                c.execute('DELETE FROM user_agent_settings WHERE user_id=%s',(self.uid,))
            return self.catalog.return_value
        self.catalog.side_effect = remove
        with patch.object(agent, '_call_external_llm') as infer:
            with self.assertRaises(HTTPException) as exc:
                self.draft_test(self.viewer, draft)
            self.assertEqual(exc.exception.status_code,409)
            self.assertFalse(infer.called, 'Inference used stale credential after removal')

    def test_provider_only(self):
        draft = {
            'kind': 'custom', 'name': 'Team', 'base_url': 'https://example.invalid',
            'expected_config_id': None,
        }
        with patch.object(agent,'_call_external_llm') as infer:
            result = self.draft_test(self.viewer, draft)
            self.assertTrue(result['ok'])
            self.assertEqual(result['model_count'],2)
            self.assertFalse(self.get(self.viewer)['enabled'])
            saved = self.save(self.viewer)
            self.assertTrue(saved['enabled'])
            self.assertEqual(saved['model'],'')
            self.assertIsNone(saved['reasoning_effort'])
            self.assertEqual(self.get(self.viewer),saved)
            grouped = asyncio.run(self.routes['agent_models']({'scope':self.viewer}))
            self.assertEqual(grouped['config_id'], saved['config_id'])
            self.assertEqual([i['id'] for i in grouped['groups'][0]['items']],['one','two'])
            selected = self.select(self.viewer,saved,'two')
            edited = self.edit(self.viewer, saved['providers'][0])
            self.assertEqual(edited['model'],'two')
            changed = self.edit(self.viewer, selected['providers'][0], api_key='changed')
            self.assertEqual(changed['model'],'')
            infer.assert_not_called()

    def test_selection_and_clear(self):
        a = self.save(self.viewer, name='A', base_url='https://a.invalid/v1')
        b = self.save(self.scope, name='B', base_url='https://b.invalid/v1')
        for scope,item,model,effort,code in [
                (self.scope,a,'one',None,404),(self.viewer,b,'one',None,404),
                (self.viewer,a,'other',None,409),(self.viewer,a,'one','high',409),
                (self.viewer,{**a,'config_id':b['config_id']},'one',None,409)]:
            with self.assertRaises(HTTPException) as exc:
                self.select(scope,item,model,effort)
            self.assertEqual(exc.exception.status_code,code)
        chosen = self.select(self.viewer,a,'one')
        self.assertNotEqual(chosen['config_id'],a['config_id'])
        self.assertEqual(self.get(self.editor),chosen)
        self.assertEqual(self.get(self.scope),b)
        with self.assertRaises(HTTPException) as exc:
            self.select(self.viewer,a,'two')
        self.assertEqual(exc.exception.status_code,409)
        self.catalog.reset_mock()
        cleared = self.select(self.viewer,chosen,'')
        self.catalog.assert_not_called()
        self.assertTrue(cleared['enabled'])
        self.assertEqual(cleared['model'],'')
        with self.assertRaises(HTTPException) as exc:
            self.select(self.viewer,chosen,'')
        self.assertEqual(exc.exception.status_code,409)

    def test_desktop_resave(self):
        self.catalog.return_value[0]['efforts'] = ['high']
        registered = self.save(self.scope,kind='codex')
        chosen = self.select(self.scope,registered,'one','high')
        saved = self.edit(self.scope, chosen['providers'][0])
        self.assertEqual((saved['model'],saved['reasoning_effort']),('one','high'))
        self.assertEqual(saved['providers'][0]['provider_rev'], chosen['providers'][0]['provider_rev'])

    def test_unselected_run(self):
        saved = self.save(self.viewer)
        def run(**fields):
            return asyncio.run(self.routes['run_agent'](
                dict(scope='note',draft_body='fixture',action='summarize',**fields),{'scope':self.viewer}))
        with patch.object(agent,'_call_external_llm') as infer:
            self.assertEqual(run()['mode'],'local_rag')
            self.assertEqual(run(engine='local')['mode'],'local_rag')
            for extra in [dict(engine='llm'),dict(reasoning_effort='high')]:
                with self.subTest(extra=extra):
                    with self.assertRaises(HTTPException) as exc:
                        run(**extra)
                    self.assertEqual(exc.exception.status_code,409)
            self.select(self.viewer,saved,'one')
            with self.assertRaises(HTTPException) as exc:
                run(engine='llm',model='one',expected_config_id=saved['config_id'])
            self.assertEqual(exc.exception.status_code,409)
            infer.assert_not_called()

    def test_cannot_bypass_unselected_provider(self):
        saved = self.save(self.viewer)
        body = dict(scope='note',draft_body='fixture',action='summarize',model='one',
                    engine='llm',expected_config_id=saved['config_id'])
        with patch.object(agent,'_call_external_llm',return_value='synthetic') as infer:
            with self.assertRaises(HTTPException) as exc:
                asyncio.run(self.routes['run_agent'](body,{'scope':self.viewer}))
            self.assertEqual(exc.exception.status_code,409)
            infer.assert_not_called()

    def test_personal_multi_provider(self):
        shared = 'https://shared.invalid/v1'
        a = self.save(self.viewer, name='A', base_url=shared, api_key='a-key')
        b = self.save(self.editor, name='B', base_url=shared, api_key='b-key')
        current = self.get(self.editor)
        self.assertEqual(self.get(self.viewer), current)
        self.assertEqual(len(current['providers']), 2)
        self.assertEqual(len({p['provider_id'] for p in current['providers']}), 2)
        self.assertFalse(self.get(self.scope)['enabled'])
        b_public = next(p for p in current['providers'] if p['provider_id'] == b['providers'][1]['provider_id'])
        captured = []
        def capture(cfg):
            captured.append(cfg)
            return self.catalog.return_value
        self.catalog.side_effect = capture
        result = self.draft_test(self.viewer, {
            'kind': 'custom', 'name': b_public['name'], 'base_url': shared,
            'provider_id': b_public['provider_id'],
            'expected_provider_rev': b_public['provider_rev'],
            'expected_config_id': current['config_id'],
        })
        self.assertTrue(result['ok'])
        self.assertEqual(agent._cipher().decrypt(captured[-1]['api_key'][7:].encode()).decode(), 'b-key')
        # Changing B's URL without a key must not forward the previous credential.
        self.catalog.reset_mock()
        self.catalog.side_effect = None
        with self.assertRaises(ValueError):
            self.edit(self.viewer, b_public, base_url='https://changed.invalid/v1')
        self.catalog.assert_not_called()
        changed_b = self.edit(self.viewer, b_public, base_url='https://changed.invalid/v1', api_key='')
        b_after = next(p for p in changed_b['providers'] if p['provider_id'] == b_public['provider_id'])
        self.assertEqual(b_after['base_url'], 'https://changed.invalid/v1')
        self.assertFalse(b_after['has_api_key'])
        self.assertNotEqual(b_after['provider_rev'], b_public['provider_rev'])
        # Inactive removal preserves the active selection and config token.
        selected_a = self.select(self.viewer, changed_b, 'one')
        removed = self.remove(self.viewer, b_after)
        self.assertEqual(removed['config_id'], selected_a['config_id'])
        self.assertEqual(removed['model'], 'one')
        self.assertEqual(len(removed['providers']), 1)
        # Active credential replacement clears model/effort and rotates config_id.
        a_public = removed['providers'][0]
        with self.db() as c:
            version_before = c.execute('SELECT version FROM access_version WHERE id=1').fetchone()['version']
        replaced = self.edit(self.viewer, a_public, api_key='a-key-2')
        self.assertEqual(replaced['model'], '')
        self.assertIsNone(replaced['reasoning_effort'])
        self.assertNotEqual(replaced['config_id'], removed['config_id'])
        with self.db() as c:
            version_after = c.execute('SELECT version FROM access_version WHERE id=1').fetchone()['version']
        self.assertEqual(version_after, version_before + 1)
        # Active removal repoints to the remaining registration with model cleared.
        c_saved = self.save(self.viewer, name='C', base_url='https://c.invalid/v1')
        c_public = next(p for p in c_saved['providers'] if p['name'] == 'C')
        active_removed = self.remove(self.viewer, c_saved['providers'][0])
        self.assertTrue(active_removed['enabled'])
        self.assertEqual(active_removed['provider_id'], c_public['provider_id'])
        self.assertEqual((active_removed['model'], active_removed['reasoning_effort']), ('', None))
        self.assertNotEqual(active_removed['config_id'], c_saved['config_id'])
        empty = self.remove(self.viewer, active_removed['providers'][0])
        self.assertEqual(empty, agent._empty_settings())

    def test_selection_cas(self):
        a = self.save(self.viewer, name='A', base_url='https://a.invalid/v1')
        b = self.save(self.viewer, name='B', base_url='https://b.invalid/v1')
        with self.assertRaises(HTTPException) as exc:
            self.save(self.viewer, name='Other', expected_config_id=None)
        self.assertEqual(exc.exception.status_code, 409)
        # openai is not yet created for scope; verify duplicate create instead for viewer custom name.
        winner = self.select(self.viewer, a, 'one')
        stale = a
        with self.assertRaises(HTTPException) as exc:
            self.select(self.viewer, stale, 'two')
        self.assertEqual(exc.exception.status_code, 409)
        provider_b = b['providers'][1]
        c2 = self.select(self.viewer, winner, 'one', provider=provider_b)
        c3 = self.select(self.viewer, c2, 'one', provider=winner['providers'][0])
        self.assertEqual(len({winner['config_id'], c2['config_id'], c3['config_id']}), 3)
        # Provider edit during discovery rejects the stale selection before commit.
        self.catalog.reset_mock()
        def race(cfg):
            with self.db() as c:
                c.execute('UPDATE user_agent_providers SET provider_rev=gen_random_uuid() WHERE user_id=%s AND provider_id=%s',
                          (self.uid, provider_b['provider_id']))
            return self.catalog.return_value
        self.catalog.side_effect = race
        with self.assertRaises(HTTPException) as exc:
            self.select(self.viewer, c3, 'two', provider=provider_b)
        self.assertEqual(exc.exception.status_code, 409)
        self.catalog.side_effect = None
        self.assertEqual(self.get(self.viewer)['config_id'], c3['config_id'])
        # Duplicate fixed creation conflicts instead of overwriting.
        first = self.save(self.scope, kind='openai', api_key='first')
        with self.assertRaises(HTTPException) as exc:
            self.save(self.scope, kind='openai', api_key='second')
        self.assertEqual(exc.exception.status_code, 409)
        self.assertEqual(exc.exception.detail, 'agent_provider_exists')
        latest = self.get(self.scope)
        self.assertEqual(latest['providers'][0]['provider_rev'], first['providers'][0]['provider_rev'])

    def test_grouped_catalog(self):
        a = self.save(self.viewer, name='A', base_url='https://a.invalid/v1', api_key='a-key')
        b = self.save(self.viewer, name='B', base_url='https://b.invalid/v1', api_key='b-key')
        self.assertEqual(asyncio.run(self.routes['agent_models']({'scope':self.scope})),
                         {'config_id': None, 'groups': []})
        a_public = next(p for p in b['providers'] if p['name'] == 'A')
        b_public = next(p for p in b['providers'] if p['name'] == 'B')
        chosen = self.select(self.viewer, b, 'one', provider=b_public)

        def partial(cfg):
            if cfg['provider_id'] == a_public['provider_id']:
                return [
                    dict(id='shared', label='shared', efforts=[], default_effort=None),
                    dict(id='one', label='one', efforts=[], default_effort=None),
                ]
            if cfg['provider_id'] == b_public['provider_id']:
                raise agent.ModelFailure('timeout')
            return []

        self.catalog.side_effect = partial
        data = asyncio.run(self.routes['agent_models']({'scope':self.viewer}))
        self.assertEqual(data['config_id'], chosen['config_id'])
        self.assertEqual([g['provider_id'] for g in data['groups']],
                         [b_public['provider_id'], a_public['provider_id']])
        failed_group, ok_group = data['groups']
        self.assertEqual((failed_group['name'], failed_group['error'], failed_group['items']),
                         ('B', 'timeout', []))
        self.assertEqual(ok_group['name'], 'A')
        self.assertIsNone(ok_group['error'])
        self.assertEqual([i['id'] for i in ok_group['items']], ['shared', 'one'])
        self.assertEqual(ok_group['provider_rev'], a_public['provider_rev'])

        def both(cfg):
            return [
                dict(id='one', label='one', efforts=['high'], default_effort='high'),
                dict(id='shared', label='shared', efforts=[], default_effort=None),
            ]

        self.catalog.side_effect = both
        data = asyncio.run(self.routes['agent_models']({'scope':self.viewer}))
        self.assertEqual(len(data['groups']), 2)
        for group in data['groups']:
            self.assertEqual([i['id'] for i in group['items']], ['one', 'shared'])
            self.assertEqual(group['items'][0]['efforts'], ['high'])
        self.assertEqual({g['name'] for g in data['groups']}, {'A', 'B'})

        def race(cfg):
            with self.db() as c:
                c.execute('UPDATE user_agent_providers SET provider_rev=gen_random_uuid() '
                          'WHERE user_id=%s AND provider_id=%s',
                          (self.uid, a_public['provider_id']))
            return both(cfg)

        self.catalog.side_effect = race
        with self.assertRaises(HTTPException) as exc:
            asyncio.run(self.routes['agent_models']({'scope':self.viewer}))
        self.assertEqual(exc.exception.status_code, 409)
        self.catalog.side_effect = partial

    def test_missing_server_key_failures(self):
        a = self.save(self.viewer, name='A', base_url='https://a.invalid/v1', api_key='a-key')
        b = self.save(self.viewer, name='B', base_url='https://b.invalid/v1')
        a_public = next(p for p in b['providers'] if p['name'] == 'A')
        b_public = next(p for p in b['providers'] if p['name'] == 'B')
        def keyed(cfg):
            if cfg['base_url'] == a_public['base_url']:
                return self.real_discover(cfg)
            return self.catalog.return_value
        self.catalog.side_effect = keyed
        with patch.dict(os.environ, {'AGENT_ENCRYPTION_KEY': ''}):
            data = asyncio.run(self.routes['agent_models']({'scope':self.viewer}))
            self.assertEqual(data['config_id'], b['config_id'])
            by_name = {g['name']: g for g in data['groups']}
            self.assertEqual(by_name['A']['error'], 'agent_encryption_key_unavailable')
            self.assertEqual(by_name['A']['items'], [])
            self.assertEqual([i['id'] for i in by_name['B']['items']], ['one', 'two'])
            self.assertIsNone(by_name['B']['error'])
            # Draft test and selection fail closed on the keyed provider.
            with self.assertRaises(HTTPException) as exc:
                self.draft_test(self.viewer, {
                    'kind': 'custom', 'name': 'A', 'base_url': a_public['base_url'],
                    'provider_id': a_public['provider_id'],
                    'expected_provider_rev': a_public['provider_rev'],
                    'expected_config_id': b['config_id'],
                })
            self.assertEqual((exc.exception.status_code, exc.exception.detail),
                             (503, 'agent_encryption_key_unavailable'))
            with self.assertRaises(HTTPException) as exc:
                self.select(self.viewer, b, 'one', provider=a_public)
            self.assertEqual((exc.exception.status_code, exc.exception.detail),
                             (503, 'agent_encryption_key_unavailable'))
            with self.assertRaises(HTTPException) as exc:
                self.save(self.viewer, kind='openai', api_key='new-key')
            self.assertEqual((exc.exception.status_code, exc.exception.detail),
                             (503, 'agent_encryption_key_unavailable'))
            self.assertEqual(len(self.get(self.viewer)['providers']), 2)
            self.assertEqual(self.get(self.viewer)['config_id'], b['config_id'])
            # Remove the keyless provider without touching encryption.
            removed = self.remove(self.viewer, b_public)
            self.assertEqual(len(removed['providers']), 1)
            with self.assertRaises(HTTPException) as exc:
                asyncio.run(self.routes['agent_models']({'scope':self.viewer}))
            self.assertEqual((exc.exception.status_code, exc.exception.detail),
                             (503, 'agent_encryption_key_unavailable'))
            # Keyless drafts and selection still work without a server key.
            keyless = self.save(self.viewer, name='Keyless', base_url='https://keyless.invalid/v1')
            keyless_public = next(p for p in keyless['providers'] if p['name'] == 'Keyless')
            chosen = self.select(self.viewer, keyless, 'one', provider=keyless_public)
            self.assertEqual(chosen['model'], 'one')
        self.assertEqual(len(self.get(self.viewer)['providers']), 2)


    def test_custom_restricted_urls_non_owner_403(self):
        self.catalog.side_effect = None
        self.catalog.reset_mock()
        for url in ['http://127.0.0.1:11434/v1', 'codex://desktop', 'http://public.invalid/v1']:
            draft = {
                'kind': 'custom', 'name': 'Probe', 'base_url': url,
                'expected_config_id': None,
            }
            with self.assertRaises(HTTPException) as exc:
                self.draft_test(self.viewer, draft)
            self.assertEqual(exc.exception.status_code, 403)
            with self.assertRaises(HTTPException) as exc:
                asyncio.run(self.routes['discover_draft_models'](draft, {'scope': self.viewer}))
            self.assertEqual(exc.exception.status_code, 403)
            with self.assertRaises(HTTPException) as exc:
                asyncio.run(self.routes['update_agent_settings'](draft, {'scope': self.viewer}))
            self.assertEqual(exc.exception.status_code, 403)
        self.catalog.assert_not_called()
        for url in ['http://127.0.0.1:11434/v1', 'codex://desktop', 'http://public.invalid/v1']:
            draft = {
                'kind': 'custom', 'name': 'Probe', 'base_url': url,
                'expected_config_id': None,
            }
            with self.assertRaises(ValueError):
                self.draft_test(self.scope, draft)

    def test_provider_mutations_bump_access_version(self):
        base = self._version()
        a = self.save(self.viewer, name='A', base_url='https://a.invalid/v1', api_key='a-key')
        self.assertEqual(self._version(), base + 1)
        chosen = self.select(self.viewer, a, 'one', provider=a['providers'][0])
        self.assertEqual(self._version(), base + 2)
        version = self._version()
        config = chosen['config_id']
        # Inactive create.
        b = self.save(self.viewer, name='B', base_url='https://b.invalid/v1', api_key='b-key')
        self.assertEqual(self._version(), version + 1)
        version = self._version()
        self.assertEqual(self.get(self.viewer)['config_id'], config)
        self.assertEqual(self.get(self.viewer)['model'], 'one')
        b_public = next(p for p in b['providers'] if p['name'] == 'B')
        # Inactive rename.
        b_renamed = self.edit(self.viewer, b_public, name='B2')
        self.assertEqual(self._version(), version + 1)
        version = self._version()
        self.assertEqual((b_renamed['config_id'], b_renamed['model']), (config, 'one'))
        b2_public = next(p for p in b_renamed['providers'] if p['name'] == 'B2')
        # Inactive credential change.
        b_cred = self.edit(self.viewer, b2_public, api_key='b-key-2')
        self.assertEqual(self._version(), version + 1)
        version = self._version()
        self.assertEqual((b_cred['config_id'], b_cred['model']), (config, 'one'))
        b3_public = next(p for p in b_cred['providers'] if p['name'] == 'B2')
        # Inactive delete.
        b_removed = self.remove(self.viewer, b3_public)
        self.assertEqual(self._version(), version + 1)
        version = self._version()
        self.assertEqual((b_removed['config_id'], b_removed['model']), (config, 'one'))
        # Active name-only edit.
        a_public = next(p for p in b_removed['providers'] if p['name'] == 'A')
        a_renamed = self.edit(self.viewer, a_public, name='A2')
        self.assertEqual(self._version(), version + 1)
        version = self._version()
        self.assertEqual((a_renamed['config_id'], a_renamed['model']), (config, 'one'))
        # Active credential change.
        a2_public = next(p for p in a_renamed['providers'] if p['name'] == 'A2')
        a_cred = self.edit(self.viewer, a2_public, api_key='a-key-2')
        self.assertEqual(self._version(), version + 1)
        version = self._version()
        self.assertNotEqual(a_cred['config_id'], config)
        self.assertEqual(a_cred['model'], '')
        self.assertIsNone(a_cred['reasoning_effort'])
        # Inactive Codex disconnect.
        self.save(self.scope, kind='codex')
        self.assertEqual(self._version(), version + 1)
        version = self._version()
        c_created = self.save(self.scope, name='C', base_url='https://c.invalid/v1')
        self.assertEqual(self._version(), version + 1)
        version = self._version()
        c_public = next(p for p in c_created['providers'] if p['name'] == 'C')
        owner_chosen = self.select(self.scope, c_created, 'one', provider=c_public)
        self.assertEqual(self._version(), version + 1)
        version = self._version()
        owner_config = owner_chosen['config_id']
        with patch.object(agent.codex_bridge, 'send', return_value={'connected': False, 'pending': False}):
            state = self.routes['desktop_oauth']({'action': 'logout'}, {'scope': self.scope})
        self.assertFalse(state['connected'])
        self.assertEqual(self._version(), version + 1)
        version = self._version()
        owner_after = self.get(self.scope)
        self.assertEqual((owner_after['config_id'], owner_after['model']), (owner_config, 'one'))
        self.assertEqual([p['kind'] for p in owner_after['providers']], ['custom'])
        # True no-ops must not bump or rotate.
        unchanged = self.edit(self.scope, owner_after['providers'][0])
        self.assertEqual(self._version(), version)
        self.assertEqual(unchanged['config_id'], owner_config)
        with patch.object(agent.codex_bridge, 'send', return_value={'connected': False, 'pending': False}):
            self.routes['desktop_oauth']({'action': 'logout'}, {'scope': self.scope})
        self.assertEqual(self._version(), version)
        self.assertEqual(self.get(self.scope)['config_id'], owner_config)

    def test_fixed_provider_draft_routes_real_routing(self):
        self.catalog.side_effect = self.real_discover
        with fixed_provider_transport() as requests:
            with self.assertRaises(ValueError):
                self.draft_test(self.viewer, {
                    'kind': 'openai', 'api_key': 'openai-key',
                    'base_url': agent.OPENAI_URL, 'expected_config_id': None,
                })
            self.assertEqual(requests, [])
            openai_draft = {
                'kind': 'openai', 'api_key': 'openai-key', 'expected_config_id': None,
            }
            result = self.draft_test(self.viewer, openai_draft)
            self.assertTrue(result['ok'])
            self.assertEqual(result['model_count'], 2)
            self.assertEqual([r['method'] for r in requests], ['GET'])
            self.assertEqual(requests[-1]['headers'].get('Host'), 'api.openai.com')
            self.assertEqual(requests[-1]['headers'].get('Authorization'), 'Bearer openai-key')
            self.assertIn('/v1/models', requests[-1]['url'])
            catalog = asyncio.run(self.routes['discover_draft_models'](openai_draft, {'scope': self.viewer}))
            self.assertEqual(set(catalog['models']), {'gpt-fixture', 'gemini-fixture'})
            saved_openai = self.save(self.viewer, kind='openai', api_key='openai-key')
            self.assertTrue(saved_openai['enabled'])
            self.assertEqual(saved_openai['providers'][0]['kind'], 'openai')
            self.assertEqual(saved_openai['providers'][0]['base_url'], agent.OPENAI_URL)
            self.assertTrue(saved_openai['providers'][0]['has_api_key'])
            self.assertEqual(len(requests), 3)
            self.assertTrue(all(r['method'] == 'GET' for r in requests))
            gemini_draft = {
                'kind': 'gemini', 'api_key': 'gemini-key',
                'expected_config_id': saved_openai['config_id'],
            }
            result = self.draft_test(self.viewer, gemini_draft)
            self.assertTrue(result['ok'])
            self.assertEqual(result['model_count'], 2)
            self.assertEqual(requests[-1]['headers'].get('Host'), 'generativelanguage.googleapis.com')
            self.assertEqual(requests[-1]['headers'].get('Authorization'), 'Bearer gemini-key')
            self.assertIn('/v1beta/openai/models', requests[-1]['url'])
            catalog = asyncio.run(self.routes['discover_draft_models'](gemini_draft, {'scope': self.viewer}))
            self.assertEqual(set(catalog['models']), {'gpt-fixture', 'gemini-fixture'})
            saved_gemini = self.save(
                self.viewer, kind='gemini', api_key='gemini-key',
                expected_config_id=saved_openai['config_id'])
            self.assertEqual(saved_gemini['config_id'], saved_openai['config_id'])
            self.assertEqual(saved_gemini['provider_id'], saved_openai['provider_id'])
            kinds = {p['kind']: p for p in saved_gemini['providers']}
            self.assertEqual(set(kinds), {'openai', 'gemini'})
            self.assertEqual(kinds['gemini']['base_url'], agent.GEMINI_URL)
            self.assertTrue(kinds['gemini']['has_api_key'])
            self.assertEqual(len(requests), 6)
            self.assertTrue(all(r['method'] == 'GET' for r in requests))

    def test_migrated_fixed_rows_select_and_run(self):
        uid2 = str(uuid4())
        scope2 = AccessScope(Principal(uid2, DEFAULT))
        with self.db() as c:
            c.execute("INSERT INTO app_users(id,username) VALUES(%s,'gemini-reader')", (uid2,))
            c.execute("INSERT INTO workspace_members VALUES(%s,%s,'viewer')", (DEFAULT, uid2))
            c.execute("ALTER TABLE user_agent_settings DROP CONSTRAINT user_agent_selected_provider_fk")
            c.execute("ALTER TABLE user_agent_settings DROP COLUMN provider_id")
            c.execute("DROP TABLE user_agent_providers")
            c.execute("DELETE FROM schema_migrations WHERE version=31")
            openai_key = 'enc:v1:' + agent._cipher().encrypt(b'openai-key').decode()
            gemini_key = 'enc:v1:' + agent._cipher().encrypt(b'gemini-key').decode()
            c.execute(
                "INSERT INTO user_agent_settings(user_id,base_url,model,api_key,reasoning_effort) "
                "VALUES(%s,%s,'gpt-fixture',%s,NULL)", (self.uid, agent.OPENAI_URL, openai_key))
            c.execute(
                "INSERT INTO user_agent_settings(user_id,base_url,model,api_key,reasoning_effort) "
                "VALUES(%s,%s,'gemini-fixture',%s,NULL)", (uid2, agent.GEMINI_URL, gemini_key))
            migrate(c)
            migrate(c)
        self.catalog.side_effect = self.real_discover
        with fixed_provider_transport() as requests:
            initial_openai = self.get(self.viewer)
            with patch.dict(os.environ, {'AGENT_ENCRYPTION_KEY': ''}):
                with self.assertRaises(HTTPException) as exc:
                    asyncio.run(self.routes['agent_models']({'scope': self.viewer}))
                self.assertEqual((exc.exception.status_code, exc.exception.detail),
                                 (503, 'agent_encryption_key_unavailable'))
                with self.assertRaises(HTTPException) as exc:
                    asyncio.run(self.routes['run_agent']({
                        'scope': 'note', 'draft_body': 'fixture', 'action': 'summarize',
                        'engine': 'llm', 'model': 'gpt-fixture',
                        'expected_config_id': initial_openai['config_id'],
                        'reasoning_effort': None,
                    }, {'scope': self.viewer}))
                self.assertEqual((exc.exception.status_code, exc.exception.detail),
                                 (503, 'agent_encryption_key_unavailable'))
                self.assertEqual(requests, [])
            for scope, kind, host, base, model, api_key, models_path in [
                (self.viewer, 'openai', 'api.openai.com', agent.OPENAI_URL,
                 'gpt-fixture', 'openai-key', '/v1/models'),
                (scope2, 'gemini', 'generativelanguage.googleapis.com', agent.GEMINI_URL,
                 'gemini-fixture', 'gemini-key', '/v1beta/openai/models'),
            ]:
                settings = self.get(scope)
                self.assertTrue(settings['enabled'])
                self.assertEqual(len(settings['providers']), 1)
                provider = settings['providers'][0]
                self.assertEqual(
                    (provider['kind'], provider['base_url'], provider['has_api_key']),
                    (kind, base, True))
                grouped = asyncio.run(self.routes['agent_models']({'scope': scope}))
                self.assertEqual(grouped['config_id'], settings['config_id'])
                self.assertEqual(grouped['groups'][0]['provider_id'], provider['provider_id'])
                self.assertIsNone(grouped['groups'][0]['error'])
                self.assertIn(model, [i['id'] for i in grouped['groups'][0]['items']])
                req = requests[-1]
                self.assertEqual(req['method'], 'GET')
                self.assertEqual(req['headers'].get('Host'), host)
                self.assertEqual(req['headers'].get('Authorization'), 'Bearer ' + api_key)
                self.assertIn(models_path, req['url'])
                chosen = self.select(scope, settings, model, provider=provider)
                self.assertEqual(chosen['model'], model)
                self.assertEqual(chosen['config_id'], settings['config_id'])
                self.assertEqual(requests[-1]['method'], 'GET')
                result = asyncio.run(self.routes['run_agent']({
                    'scope': 'note', 'draft_body': 'fixture', 'action': 'summarize',
                    'engine': 'llm', 'model': model,
                    'expected_config_id': chosen['config_id'],
                    'reasoning_effort': None,
                }, {'scope': scope}))
                self.assertEqual(result['mode'], 'llm_rag')
                self.assertEqual(result['answer'], 'fixed completion')
                post = requests[-1]
                self.assertEqual(post['method'], 'POST')
                self.assertEqual(post['headers'].get('Host'), host)
                self.assertEqual(post['headers'].get('Authorization'), 'Bearer ' + api_key)
                self.assertEqual(post['json']['model'], model)
                self.assertIn('/chat/completions', post['url'])


    def test_identical_key_resave_preserves_selection(self):
        self.catalog.return_value[0]['efforts'] = ['high']
        saved = self.save(self.viewer, name='Same', base_url='https://same.invalid/v1', api_key='same-key')
        chosen = self.select(self.viewer, saved, 'one', 'high', provider=saved['providers'][0])
        before = self.get(self.viewer)
        version = self._version()
        provider = before['providers'][0]
        self.assertEqual((before['model'], before['reasoning_effort']), ('one', 'high'))
        identical = self.edit(self.viewer, provider, api_key='same-key')
        self.assertEqual(identical, before)
        self.assertEqual((identical['model'], identical['reasoning_effort']), ('one', 'high'))
        self.assertEqual(identical['config_id'], chosen['config_id'])
        self.assertEqual(identical['providers'][0]['provider_rev'], provider['provider_rev'])
        self.assertEqual(self._version(), version)
        changed = self.edit(self.viewer, provider, api_key='different-key')
        self.assertEqual(changed['model'], '')
        self.assertIsNone(changed['reasoning_effort'])
        self.assertNotEqual(changed['config_id'], chosen['config_id'])
        self.assertNotEqual(changed['providers'][0]['provider_rev'], provider['provider_rev'])
        self.assertEqual(self._version(), version + 1)
        # Unreadable stored ciphertext may be replaced by a fresh credential.
        chosen = self.select(self.viewer, changed, 'one', 'high', provider=changed['providers'][0])
        with self.db() as c:
            c.execute('UPDATE user_agent_providers SET api_key=%s WHERE user_id=%s AND provider_id=%s',
                      ('enc:v1:broken', self.uid, provider['provider_id']))
        version = self._version()
        replaced = self.edit(self.viewer, chosen['providers'][0], api_key='replacement-key')
        self.assertEqual(replaced['model'], '')
        self.assertIsNone(replaced['reasoning_effort'])
        self.assertNotEqual(replaced['config_id'], chosen['config_id'])
        self.assertTrue(replaced['providers'][0]['has_api_key'])
        self.assertEqual(self._version(), version + 1)
        with self.db() as c:
            cfg = agent._read_user_settings(self.viewer, c)
        self.assertEqual(agent._auth_headers(cfg)['Authorization'], 'Bearer replacement-key')

    def test_selection_identical_noop_and_changes(self):
        self.catalog.return_value[0]['efforts'] = ['low', 'high']
        a = self.save(self.viewer, name='A', base_url='https://a.invalid/v1')
        b = self.save(self.viewer, name='B', base_url='https://b.invalid/v1')
        chosen = self.select(self.viewer, a, 'one', 'high', provider=a['providers'][0])
        version = self._version()
        identical = self.select(self.viewer, chosen, 'one', 'high', provider=a['providers'][0])
        self.assertEqual(identical['config_id'], chosen['config_id'])
        self.assertEqual((identical['model'], identical['reasoning_effort']), ('one', 'high'))
        self.assertEqual(self._version(), version)
        effort_changed = self.select(self.viewer, identical, 'one', 'low', provider=a['providers'][0])
        self.assertNotEqual(effort_changed['config_id'], chosen['config_id'])
        self.assertEqual((effort_changed['model'], effort_changed['reasoning_effort']), ('one', 'low'))
        self.assertEqual(self._version(), version + 1)
        version = self._version()
        model_changed = self.select(self.viewer, effort_changed, 'two', None, provider=a['providers'][0])
        self.assertNotEqual(model_changed['config_id'], effort_changed['config_id'])
        self.assertEqual((model_changed['model'], model_changed['reasoning_effort']), ('two', None))
        self.assertEqual(self._version(), version + 1)
        version = self._version()
        provider_changed = self.select(self.viewer, model_changed, 'one', None, provider=b['providers'][1])
        self.assertNotEqual(provider_changed['config_id'], model_changed['config_id'])
        self.assertEqual(provider_changed['provider_id'], b['providers'][1]['provider_id'])
        self.assertEqual((provider_changed['model'], provider_changed['reasoning_effort']), ('one', None))
        self.assertEqual(self._version(), version + 1)
        version = self._version()
        cleared = self.select(self.viewer, provider_changed, '')
        self.assertNotEqual(cleared['config_id'], provider_changed['config_id'])
        self.assertEqual(cleared['model'], '')
        self.assertEqual(self._version(), version + 1)
        version = self._version()
        cleared_again = self.select(self.viewer, cleared, '')
        self.assertEqual(cleared_again['config_id'], cleared['config_id'])
        self.assertEqual(self._version(), version)
    def test_catalog_selection_effort_and_run_route_flow(self):
        self.catalog.side_effect = self.real_discover
        models = [
            {'id': 'gpt-5.4'}, {'id': 'gpt-5.1'}, {'id': 'gpt-5-search-api'},
            {'id': 'gpt-5-chat-latest'},
        ] + [{'id': f'gpt-x-{i:03d}'} for i in range(70)]
        with patch.object(agent, '_list_models', AsyncMock(return_value=models)):
            saved = self.save(self.viewer, kind='openai', api_key='synthetic-key')
            provider = saved['providers'][0]
            grouped = asyncio.run(self.routes['agent_models']({'scope': self.viewer}))
            items = {i['id']: i for i in grouped['groups'][0]['items']}
            self.assertEqual(items['gpt-5.4']['efforts'], ['low', 'medium', 'high', 'xhigh'])
            self.assertIsNone(items['gpt-5.4']['default_effort'])
            self.assertEqual(items['gpt-5.1']['efforts'], ['low', 'medium', 'high'])
            self.assertNotIn('gpt-5-search-api', items)
            self.assertNotIn('gpt-5-chat-latest', items)
            chosen = self.select(self.viewer, saved, 'gpt-5.4', 'xhigh', provider=provider)
            self.assertEqual((chosen['model'], chosen['reasoning_effort']), ('gpt-5.4', 'xhigh'))
            settings = self.get(self.viewer)
            self.assertEqual((settings['model'], settings['reasoning_effort']), ('gpt-5.4', 'xhigh'))
            # Stale config/provider revisions and stale effort are rejected with 409.
            base_body = {
                'expected_config_id': chosen['config_id'],
                'provider_id': provider['provider_id'],
                'expected_provider_rev': provider['provider_rev'],
                'model': 'gpt-5.4',
                'reasoning_effort': 'xhigh',
            }
            for patch_body in (
                {'expected_config_id': '00000000-0000-0000-0000-000000000099'},
                {'expected_provider_rev': '00000000-0000-0000-0000-000000000098'},
                {'reasoning_effort': 'max'},
                {'model': 'gpt-unlisted'},
            ):
                with self.assertRaises(HTTPException) as exc:
                    asyncio.run(self.routes['update_agent_selection']({**base_body, **patch_body}, {'scope': self.viewer}))
                self.assertEqual(exc.exception.status_code, 409)
            # Direct path forwards Responses reasoning.effort and omits it when null.
            turn = AsyncMock(return_value={'text': 'fixed', 'output': []})
            with patch.object(agent, '_list_models', AsyncMock(return_value=models)), \
                    patch.object(agent, '_responses_turn', new=turn):
                result = asyncio.run(self.routes['run_agent']({
                    'action': 'summarize', 'draft_body': 'sample', 'lang': 'en',
                }, {'scope': self.viewer}))
            self.assertEqual(result['answer'], 'fixed')
            sent = turn.await_args.args[2]
            self.assertEqual(sent['reasoning'], {'effort': 'xhigh'})
            self.assertEqual(sent['store'], False)
            # Null reset clears effort and reasoning is omitted.
            reset = self.select(self.viewer, chosen, 'gpt-5.4', None, provider=provider)
            self.assertIsNone(reset['reasoning_effort'])
            turn = AsyncMock(return_value={'text': 'fixed', 'output': []})
            with patch.object(agent, '_list_models', AsyncMock(return_value=models)), \
                    patch.object(agent, '_responses_turn', new=turn):
                asyncio.run(self.routes['run_agent']({
                    'action': 'summarize', 'draft_body': 'sample', 'lang': 'en',
                }, {'scope': self.viewer}))
            self.assertNotIn('reasoning', turn.await_args.args[2])
            # Tool path sends effort on each request and no tools on forced final synthesis.
            chosen = self.select(self.viewer, reset, 'gpt-5.4', 'xhigh', provider=provider)
            tool_responses = []
            for i in range(5):
                call = {'call_id': f'c{i}', 'name': 'list_notes',
                        'arguments': json.dumps({'query': None, 'limit': i + 1})}
                tool_responses.append({
                    'tool_calls': [call],
                    'output': [{'type': 'function_call', **call}],
                })
            turn = AsyncMock(side_effect=tool_responses + [
                {'text': 'final answer', 'output': []},
            ])
            with patch.object(agent, '_list_models', AsyncMock(return_value=models)), \
                    patch.object(agent, '_responses_turn', new=turn), \
                    patch.object(agent.agent_tools, 'db', self.db):
                result = asyncio.run(self.routes['run_agent']({
                    'prompt': 'list notes', 'lang': 'en',
                }, {'scope': self.viewer}))
            self.assertEqual(result['answer'], 'final answer')
            payloads = [c.args[2] for c in turn.await_args_list]
            self.assertEqual(len(payloads), 6)
            for payload in payloads:
                self.assertEqual(payload['reasoning'], {'effort': 'xhigh'})
                self.assertEqual(payload['store'], False)
            self.assertIn('tools', payloads[0])
            self.assertEqual(payloads[0]['tool_choice'], 'auto')
            self.assertNotIn('tools', payloads[-1])
            self.assertNotIn('tool_choice', payloads[-1])
            # Explicit compatible provider metadata is honored; plain IDs get no options.
            compat_items = [
                {'id': 'compat', 'efforts': ['high', 'low'], 'default_effort': 'high'},
                {'id': 'plain'},
            ]
            with patch.object(agent, '_list_models', AsyncMock(return_value=compat_items)):
                compat_saved = self.save(
                    self.viewer, kind='custom', name='Compat', base_url='https://example.invalid',
                    api_key='', expected_config_id=chosen['config_id'])
                compat = next(p for p in compat_saved['providers'] if p['name'] == 'Compat')
                sel = self.select(self.viewer, compat_saved, 'compat', 'high', provider=compat)
                self.assertEqual((sel['model'], sel['reasoning_effort']), ('compat', 'high'))
                for model, effort in (('compat', 'medium'), ('plain', 'high'), ('missing', None)):
                    with self.assertRaises(HTTPException) as exc:
                        self.select(self.viewer, sel, model, effort, provider=compat)
                    self.assertEqual(exc.exception.status_code, 409)
        # >60 IDs retain the saved model first in listing and selection.
        custom_ids = [{'id': f'model-{i:03d}'} for i in range(70)]
        with patch.object(agent, '_list_models', AsyncMock(return_value=custom_ids)):
            saved = self.save(self.viewer, kind='custom', name='Many', base_url='https://many.invalid',
                              api_key='', expected_config_id=self.get(self.viewer)['config_id'])
            many = next(p for p in saved['providers'] if p['name'] == 'Many')
            grouped = asyncio.run(self.routes['agent_models']({'scope': self.viewer}))
            self.assertEqual(len(grouped['groups'][0]['items']), 60)
            chosen = self.select(self.viewer, saved, 'model-069', None, provider=many)
            self.assertEqual(chosen['model'], 'model-069')
            grouped = asyncio.run(self.routes['agent_models']({'scope': self.viewer}))
            self.assertEqual(grouped['groups'][0]['items'][0]['id'], 'model-069')
