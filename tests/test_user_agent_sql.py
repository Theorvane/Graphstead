"""Personal connection isolation using the disposable PostgreSQL fixture."""
import asyncio
import os
from unittest.mock import patch
from uuid import uuid4

from cryptography.fernet import Fernet
from fastapi import FastAPI, HTTPException

from app import agent_api as agent, workspace_api
from app.access import AccessScope
from app.domain.access import Principal
from app.migrations import migrate
from app.workspace_migration import DEFAULT, OWNER
from test_knowledge_sql import _KnowledgeDatabaseFixture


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
        self.catalog = self.patches.enter_context(patch.object(agent, '_discover_catalog',
            return_value=[dict(id=i,label=i,default_effort=None,efforts=[]) for i in ('one','two')]))

    def save(self, scope, url='https://example.invalid', **fields):
        return asyncio.run(self.routes['update_agent_settings'](
            dict(base_url=url,**fields), {'scope':scope}))

    def get(self, scope):
        return self.routes['get_agent_settings']({'scope':scope})

    def test_upgrade(self):
        with self.db() as c:
            c.execute("DROP TABLE user_agent_settings")
            c.execute("DELETE FROM schema_migrations WHERE version IN (25,26)")
            c.execute("""INSERT INTO workspace_agent_settings(workspace_id,enabled,base_url,model)
                VALUES(%s,false,'codex://desktop','Codex (ChatGPT)'),(%s,true,'https://example.invalid','two')""",
                      (DEFAULT,self.wid))
            migrate(c)
            migrate(c)
            self.assertEqual(c.execute('SELECT count(*) n FROM schema_migrations WHERE version=25').fetchone()['n'],1)
            self.assertEqual(c.execute('SELECT count(*) n FROM user_agent_settings').fetchone()['n'],0)
            self.assertEqual(c.execute('SELECT count(*) n FROM workspace_agent_settings').fetchone()['n'],2)
        for scope in (self.editor,self.scope):
            self.assertFalse(self.get(scope)['enabled'])

    def test_isolation_and_cascade(self):
        self.assertTrue(self.save(self.viewer,api_key='viewer-key')['enabled'])
        self.assertFalse(self.get(self.scope)['enabled'])
        owner = self.save(self.scope,api_key='owner-key')
        self.select(self.scope,owner,'two')
        self.assertEqual(self.get(self.editor), self.get(self.viewer))
        for who, key in [(self.scope,'owner-key'),(self.editor,'viewer-key')]:
            with self.db() as c:
                cfg = agent._read_user_settings(who,c)
                self.assertEqual(agent._auth_headers(cfg)['Authorization'],'Bearer '+key)
                self.assertNotIn(key,cfg['api_key'])
                self.assertNotIn('api_key',self.get(who))
        self.assertFalse(self.save(self.editor,'',api_key='')['enabled'])
        self.assertEqual(self.get(self.scope)['model'],'two')
        self.save(self.viewer)
        with self.db() as c:
            c.execute('DELETE FROM workspace_members WHERE user_id=%s',(self.uid,))
            c.execute('DELETE FROM app_users WHERE id=%s',(self.uid,))
            self.assertIsNone(c.execute('SELECT 1 FROM user_agent_settings WHERE user_id=%s',(self.uid,)).fetchone())

    def test_restricted_endpoints_and_sources(self):
        for url in ['codex://desktop','http://localhost:11434','http://127.0.0.1:1234']:
            with self.assertRaises(HTTPException) as exc:
                self.save(self.viewer,url=url)
            self.assertEqual(exc.exception.status_code,403)
            self.assertTrue(self.save(self.scope,url=url)['enabled'])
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
            self.save(self.editor)
        self.assertEqual(exc.exception.status_code,409)
        self.assertEqual(self.get(self.viewer)['model'],'')

    def test_remove_during_probe_discovery(self):
        self.save(self.viewer, api_key='synthetic')
        def remove(cfg):
            with self.db() as c:
                c.execute('DELETE FROM user_agent_settings WHERE user_id=%s',(self.uid,))
            return self.catalog.return_value
        self.catalog.side_effect = remove
        with patch.object(agent, '_probe',return_value={'ok':True}) as probe:
            with self.assertRaises(HTTPException) as exc:
                asyncio.run(self.routes['test_agent'](
                    dict(base_url='https://example.invalid'), {'scope':self.viewer}))
            self.assertEqual(exc.exception.status_code,409)
            self.assertFalse(probe.called, 'Probe used stale credential after removal')

    def select(self, scope, saved, model, effort=None):
        return asyncio.run(self.routes['update_agent_selection'](
            dict(expected_config_id=saved['config_id'],model=model,reasoning_effort=effort),{'scope':scope}))

    def test_upgrade_preserves_choices(self):
        from psycopg.errors import CheckViolation
        with self.db() as c:
            c.execute("ALTER TABLE user_agent_settings DROP CONSTRAINT user_agent_effort_requires_model")
            c.execute("ALTER TABLE user_agent_settings ALTER COLUMN model SET NOT NULL")
            c.execute("DELETE FROM schema_migrations WHERE version=26")
            c.execute("INSERT INTO user_agent_settings(user_id,base_url,model) VALUES(%s,'https://example.invalid','one')",(self.uid,))
            before = c.execute('SELECT * FROM user_agent_settings').fetchall()
            migrate(c)
            migrate(c)
            self.assertEqual(before,c.execute('SELECT * FROM user_agent_settings').fetchall())
            self.assertEqual(c.execute('SELECT count(*) n FROM schema_migrations WHERE version=26').fetchone()['n'],1)
            c.execute('UPDATE user_agent_settings SET model=NULL')
            with self.assertRaises(CheckViolation):
                with c.transaction():
                    c.execute("UPDATE user_agent_settings SET reasoning_effort='high'")

    def test_provider_only(self):
        with patch.object(agent,'_call_external_llm') as infer:
            result = asyncio.run(self.routes['test_agent'](dict(base_url='https://example.invalid'),{'scope':self.viewer}))
            self.assertTrue(result['ok'])
            self.assertEqual(result['model_count'],2)
            self.assertFalse(self.get(self.viewer)['enabled'])
            saved = self.save(self.viewer)
            self.assertTrue(saved['enabled'])
            self.assertEqual(saved['model'],'')
            self.assertIsNone(saved['reasoning_effort'])
            self.assertEqual(self.get(self.viewer),saved)
            self.assertEqual(asyncio.run(self.routes['agent_models']({'scope':self.viewer}))['models'],['one','two'])
            self.select(self.viewer,saved,'two')
            self.assertEqual(self.save(self.viewer)['model'],'two')
            self.assertEqual(self.save(self.viewer,api_key='changed')['model'],'')
            infer.assert_not_called()

    def test_selection_and_clear(self):
        a = self.save(self.viewer)
        b = self.save(self.scope)
        for scope,item,model,effort in [(self.scope,a,'one',None),(self.viewer,b,'',None),
                                       (self.viewer,a,'other',None),(self.viewer,a,'one','high')]:
            with self.assertRaises(HTTPException) as exc:
                self.select(scope,item,model,effort)
            self.assertEqual(exc.exception.status_code,409)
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

    def test_desktop_resave(self):
        self.catalog.return_value[0]['efforts'] = ['high']
        registered = self.save(self.scope,url='codex://desktop')
        self.select(self.scope,registered,'one','high')
        saved = self.save(self.scope,url='codex://desktop')
        self.assertEqual((saved['model'],saved['reasoning_effort']),('one','high'))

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
