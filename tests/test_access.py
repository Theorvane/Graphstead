import asyncio
import json
import time
import unittest
from unittest.mock import patch

from app.domain.access import permits


class AccessMatrix(unittest.TestCase):
    def test_scoped_title_resolution_and_explicit_ids(self):
        from app.read_service import resolve_target
        notes={'00000000-0000-0000-0000-000000000001':{'title':'Same'},
               '00000000-0000-0000-0000-000000000002':{'title':'Same'}}
        self.assertIsNone(resolve_target('Same',notes))
        self.assertEqual(resolve_target('id:00000000-0000-0000-0000-000000000001',notes),'00000000-0000-0000-0000-000000000001')
        self.assertIsNone(resolve_target('id:00000000-0000-0000-0000-000000000003',notes))
        self.assertIsNone(resolve_target('id:invalid',notes))
        notes.pop('00000000-0000-0000-0000-000000000002')
        self.assertEqual(resolve_target('Same',notes),'00000000-0000-0000-0000-000000000001')

    def test_id_and_title_references_preserve_code_exclusion(self):
        from app.markdown import targets
        self.assertEqual(targets('[[Same]] [[id:00000000-0000-0000-0000-000000000001|ID]] [Direct](/?note=00000000-0000-0000-0000-000000000002) `[[Hidden]]`'),['Same','id:00000000-0000-0000-0000-000000000001','id:00000000-0000-0000-0000-000000000002'])

    def test_preview_links_resolved_missing_and_inert_ids(self):
        from app.domain.preview import render_preview
        nid='00000000-0000-0000-0000-000000000001'
        render=lambda body:render_preview({'body':body},{'Known':nid}.get)['html']
        self.assertIn('href="/?note='+nid+'&amp;anchor=part"',render('[[Known#Part]]'))
        self.assertIn('href="/?title=New%20note"',render('[[New note]]'))
        self.assertIn('href="#"',render('[[id:'+nid+'|Gone]]'))

    def test_membership_and_known_actions_required(self):
        self.assertFalse(permits(None, "alice", [], []))
        self.assertFalse(permits("owner", "alice", [], [], "unknown"))
        self.assertFalse(permits("viewer", "alice", [], [], "write"))

    def test_restrictions_intersect_and_cannot_reopen_parent(self):
        parent = {"restricted": True, "subjects": {("group", "team")}}
        child = {"restricted": True, "subjects": {("user", "alice")}}
        self.assertFalse(permits("editor", "alice", [], [parent, child]))
        self.assertTrue(permits("editor", "alice", ["team"], [parent, child]))
        self.assertFalse(permits("editor", "bob", ["team"], [parent, child]))
        self.assertTrue(permits("owner", "owner", [], [parent, child]))

    def test_unrestricted_child_still_obeys_parent(self):
        parent = {"restricted": True, "subjects": set()}
        self.assertFalse(permits("viewer", "alice", [], [parent, {"restricted": False}]))

    def test_policy_boundary_expired_deadline_fails_closed_no_store(self):
        from app import access

        class Conn:
            def __init__(self):
                self.closed = False
                self.statements = []

            def execute(self, sql, args=None):
                self.statements.append(sql)
                return self

            def fetchone(self):
                return {'version': 1}

            def close(self):
                self.closed = True

            def __enter__(self):
                return self

            def __exit__(self, *args):
                self.close()
                return False

        conns = []

        def fake_db():
            c = Conn()
            conns.append(c)
            return c

        async def app_ok(scope, receive, send):
            await send({'type': 'http.response.start', 'status': 200, 'headers': []})
            await send({'type': 'http.response.body', 'body': b'private-answer'})

        sent = []

        async def receive():
            return {'type': 'http.request'}

        async def send(message):
            sent.append(message)

        state = {'policy_lock_deadline': time.monotonic() - 0.01}
        boundary = access.PolicyBoundary(app_ok)
        with patch.object(access, 'db', side_effect=fake_db):
            asyncio.run(
                boundary(
                    {'type': 'http', 'path': '/api/notes', 'state': state},
                    receive,
                    send,
                )
            )
        self.assertEqual(sent[0]['status'], 503)
        headers = dict(sent[0]['headers'])
        self.assertEqual(headers[b'cache-control'], b'no-store')
        body = json.loads(sent[1]['body'])
        self.assertEqual(body, {'detail': 'Service temporarily unavailable'})
        self.assertNotIn(b'private-answer', sent[1]['body'])
        self.assertTrue(conns[-1].closed)
        self.assertEqual(state['policy_lock_deadline'], 0.0)
