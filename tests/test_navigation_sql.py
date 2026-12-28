import json
import os
from concurrent.futures import ThreadPoolExecutor
from unittest.mock import patch
from uuid import uuid4
from fastapi import HTTPException
from fastapi.testclient import TestClient
from app import access, workspace_api
from app.access import AccessScope
from app.domain.access import Principal
from app.workspace_migration import DEFAULT, OWNER
from app.migrations import migrate
from test_knowledge_sql import _KnowledgeDatabaseFixture


class NavigationSQL(_KnowledgeDatabaseFixture):
    def setUp(self):
        super().setUp()
        with patch.dict(os.environ, ORIGIN='https://example.invalid'):
            from app import main
        self.main = main
        for mod in (main, workspace_api):
            self.patches.enter_context(patch.object(mod, 'db', self.db))
        self.routes = {r.name: r.endpoint for r in main.app.routes if hasattr(r, 'endpoint')}
        self.uid = str(uuid4())
        self.viewer = AccessScope(Principal(self.uid, DEFAULT))
        with self.db() as c:
            c.execute("INSERT INTO app_users(id,username) VALUES(%s,'reader')", (self.uid,))
            c.execute("INSERT INTO workspace_members VALUES(%s,%s,'viewer')", (DEFAULT,self.uid))

    def get(self, scope=None):
        return json.loads(self.routes['get_navigation']({'scope':scope or self.viewer}).body)

    def put(self, rev=0, **fields):
        return json.loads(self.routes['put_navigation']({'expected_rev':rev, **fields}, {'scope':self.viewer}).body)

    def test_migration_defaults_and_cascade(self):
        with self.db() as c:
            c.execute('DROP TABLE workspace_navigation')
            c.execute('DELETE FROM schema_migrations WHERE version=24')
            migrate(c)
            migrate(c)
            self.assertEqual(c.execute('SELECT count(*) AS v FROM schema_migrations WHERE version=24').fetchone()['v'],1)
        original = self.get()
        self.assertEqual(original['rev'],0)
        self.assertTrue(original['recent_enabled'])
        self.assertEqual(self.put(pinned_note_ids=[self.nid])['rev'],1)
        self.assertEqual(self.get(self.scope), original)
        with self.db() as c:
            c.execute('DELETE FROM workspace_members WHERE user_id=%s',(self.uid,))
        with self.assertRaises(HTTPException) as err:
            self.get()
        self.assertEqual(err.exception.status_code,403)
        with self.db() as c:
            c.execute("INSERT INTO workspace_members VALUES(%s,%s,'viewer')",(DEFAULT,self.uid))
        self.assertEqual(self.get(),original)

    def test_foreign_direct_share(self):
        wid = str(uuid4())
        with self.db() as c:
            c.execute("INSERT INTO workspaces VALUES(%s,'other')",(wid,))
            c.execute("INSERT INTO workspace_members VALUES(%s,%s,'owner')",(wid,self.uid))
            self.viewer = AccessScope(Principal(self.uid, wid))
            c.execute("INSERT INTO note_shares(note_id,user_id,role,created_by) VALUES(%s,%s,'viewer',%s)",(self.nid,self.uid,OWNER))
            self.assertIn(self.nid,self.viewer.ids(c))
        with self.assertRaises(HTTPException) as e:
            self.put(landing_note_id=self.nid)
        self.assertEqual(e.exception.status_code,404)
        self.assertEqual(self.get()['rev'],0)

    def test_private_history(self):
        r = self.put(visit_note_id=self.nid, pinned_note_ids=[self.nid], landing_note_id=self.nid)
        self.assertEqual(r['recent_note_ids'],[self.nid])
        self.assertEqual(self.put(1,visit_note_id=self.nid),r)
        for change in ('restricted=true','restricted=false,deleted=true'):
            with self.db() as c:
                c.execute('UPDATE notes SET '+change+' WHERE id=%s',(self.nid,))
            self.assertNotIn(self.nid,json.dumps(self.get()))
            self.assertIsNone(self.get()['landing_note_id'])
        self.put(1,clear_recent=True)
        with self.db() as c:
            self.assertEqual(c.execute('SELECT recent_note_ids FROM workspace_navigation').fetchone()['recent_note_ids'],[])

    def test_disabled(self):
        r = self.put(recent_enabled=False)
        self.assertEqual(self.put(1,visit_note_id=self.nid),r)
        self.assertEqual(self.put(1,recent_enabled=True)['recent_note_ids'],[])

    def test_race(self):
        def run(flag):
            try:
                return self.put(section_hidden=[flag])['rev']
            except HTTPException as e:
                self.assertEqual(e.detail,'navigation_stale')
                return e.status_code
        with ThreadPoolExecutor(2) as pool:
            self.assertEqual(sorted(pool.map(run,['pages','recent'])),[1,409])

    def test_boundary(self):
        url='/api/workspace/me/navigation'
        with self.db() as c:
            c.execute("INSERT INTO sessions(token,csrf,expires,user_id) VALUES(%s,'csrf',now()+interval '1 hour',%s)",(self.main.digest('nav'),self.uid))
        with patch.object(access,'db',lambda:self.db().connection):
            client=TestClient(self.main.app,base_url=self.main.ORIGIN)
            self.addCleanup(client.close)
            self.assertEqual(client.get(url).status_code,401)
            client.cookies.set('__Host-wiki','nav')
            body={'expected_rev':0,'visit_note_id':self.nid}
            for h in ({},{'Origin':self.main.ORIGIN},{'Origin':'https://bad.invalid','X-CSRF':'csrf'}):
                self.assertEqual(client.put(url,json=body,headers=h).status_code,403)
            response=client.put(url,json=body,headers={'Origin':self.main.ORIGIN,'X-CSRF':'csrf'})
            self.assertEqual(response.status_code,200)
            self.assertIn('no-store',response.headers['cache-control'])
            original=workspace_api.JSONResponse
            def revoke(*args,**kw):
                with self.db() as c:
                    c.execute('UPDATE notes SET restricted=true WHERE id=%s',(self.nid,))
                return original(*args,**kw)
            with patch.object(workspace_api,'JSONResponse',revoke):
                rejected=client.get(url)
            self.assertEqual(rejected.status_code,409)
            self.assertNotIn(self.nid,rejected.text)
