"""Authorization regressions using only the isolated PostgreSQL fixture."""
from unittest.mock import patch
import uuid

from fastapi import FastAPI, HTTPException

from app import plugins_api, share_links
from app.access import AccessScope
from app.domain.access import Principal
from app.workspace_migration import DEFAULT, OWNER
from test_knowledge_sql import _KnowledgeDatabaseFixture


class WorkspaceVisibility(_KnowledgeDatabaseFixture):
    def setUp(self):
        super().setUp()
        app = FastAPI()

        def guard():
            return None

        plugins_api.register_plugins_api(app, guard, guard)
        share_links.register_share_links(app, 'https://example.invalid', guard, guard)
        self.routes = {route.name: route.endpoint for route in app.routes}
        for module in (plugins_api, share_links):
            self.patches.enter_context(patch.object(module, 'db', self.db))

    def test_plugins_require_membership_before_initialization(self):
        user = str(uuid.uuid4())
        row = {'scope': AccessScope(Principal(user, DEFAULT))}
        with self.db() as c:
            c.execute("INSERT INTO app_users(id,username) VALUES(%s,'reader')", (user,))
        endpoints = ('get_installed_plugins', 'get_marketplace')
        for name in endpoints:
            with self.assertRaises(HTTPException) as denied:
                self.routes[name](row)
            self.assertEqual(denied.exception.status_code, 403)
        with self.db() as c:
            self.assertIsNone(c.execute('SELECT 1 FROM workspace_plugins').fetchone())
            c.execute("INSERT INTO workspace_members VALUES(%s,%s,'viewer')", (DEFAULT, user))
        for name in endpoints:
            self.assertTrue(self.routes[name](row))
        with self.db() as c:
            c.execute('DELETE FROM workspace_members WHERE workspace_id=%s AND user_id=%s', (DEFAULT, user))
        for name in endpoints:
            with self.assertRaises(HTTPException) as denied:
                self.routes[name](row)
            self.assertEqual(denied.exception.status_code, 403)

    def check_visibility(self, deleted=False, large=False):
        token = uuid.uuid4().hex
        child = str(uuid.uuid4())
        with self.db() as c:
            c.execute("""INSERT INTO share_links(id,token,scope_type,workspace_id,access_mode,role,created_by)
                         VALUES(%s,%s,'workspace',%s,'public_read','viewer',%s)""",
                      (uuid.uuid4(), token, DEFAULT, OWNER))
            c.execute("UPDATE notes SET title='Z parent', restricted=true WHERE id=%s", (self.nid,))
            c.execute("INSERT INTO notes(id,title,body,parent_id) VALUES(%s,'A child','Private sample',%s)",
                      (child, self.nid))
            if deleted:
                c.execute('UPDATE notes SET deleted=true WHERE id=%s', (self.nid,))
            if large:
                c.execute("""INSERT INTO notes(id,title,body)
                             SELECT gen_random_uuid(), 'B ' || i, 'Public sample'
                             FROM generate_series(1,1000) i""")
        result = self.routes['inspect_public_share'](token, child)
        self.assertEqual(len(result['notes']), 1000 if large else 0)
        self.assertNotIn(child, [note['id'] for note in result['notes']])
        if large:
            self.assertIn('Public sample', result['active_note']['html'])
            # A permitted parent beyond the page limit still authorizes its child.
            with self.db() as c:
                c.execute('UPDATE notes SET restricted=false WHERE id=%s', (self.nid,))
            visible = self.routes['inspect_public_share'](token, child)
            self.assertEqual(visible['active_note']['id'], child)
            self.assertEqual(len(visible['notes']), 1000)
        else:
            self.assertIsNone(result['active_note'])

    def test_public_limit_follows_permissions(self):
        self.check_visibility(large=True)

    def test_deleted_parent_is_not_a_public_root(self):
        self.check_visibility(deleted=True)
