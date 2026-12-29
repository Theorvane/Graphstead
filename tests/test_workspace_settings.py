"""Route-level checks for workspace settings using a mocked connection only."""
import unittest
from contextlib import nullcontext
from unittest.mock import MagicMock, patch

from fastapi import FastAPI, HTTPException
from fastapi.testclient import TestClient

from app import workspace_api

WID = '00000000-0000-0000-0000-0000000000aa'
OTHER = '00000000-0000-0000-0000-0000000000bb'


class WorkspaceRenameRoute(unittest.TestCase):
    def setUp(self):
        app = FastAPI()
        self.scope = MagicMock()
        self.scope.principal.workspace_id = WID
        self.guarded = []

        def current():
            return {'scope': self.scope, 'user_id': 'user'}

        def write_guard():
            self.guarded.append(True)
            return current()

        workspace_api.register_workspace_api(app, current, write_guard, MagicMock())
        self.client = TestClient(app)
        self.addCleanup(self.client.close)
        self.conn = MagicMock()
        self.conn.execute.return_value.fetchone.return_value = {'id': WID}
        mocked = patch.object(workspace_api, 'db', return_value=nullcontext(self.conn))
        mocked.start()
        self.addCleanup(mocked.stop)

    def update_calls(self):
        return [c for c in self.conn.execute.call_args_list if 'UPDATE workspaces' in c.args[0]]

    def test_owner_renames_active_workspace_under_policy_lock(self):
        res = self.client.put(f'/api/workspaces/{WID}', json={'name': '  Team  '})
        self.assertEqual(res.json(), {'id': WID, 'name': 'Team'})
        self.assertEqual(self.guarded, [True])
        sql = [c.args[0] for c in self.conn.execute.call_args_list]
        self.assertIn('pg_advisory_xact_lock', sql[0])
        self.scope.authenticate.assert_called_once()
        self.scope.admin.assert_called_once()
        self.scope.stamp.assert_called_once()
        self.assertEqual(self.update_calls()[0].args[1], ('Team', WID))

    def test_cross_workspace_and_non_owner_are_rejected(self):
        self.assertEqual(self.client.put(f'/api/workspaces/{OTHER}', json={'name': 'X'}).status_code, 404)
        self.scope.admin.side_effect = HTTPException(403, 'Workspace owner required')
        self.assertEqual(self.client.put(f'/api/workspaces/{WID}', json={'name': 'X'}).status_code, 403)
        self.assertEqual(self.update_calls(), [])

    def test_name_validation(self):
        for body in ({}, {'name': ''}, {'name': ' '}, {'name': 'a\0b'}, {'name': 'x' * 101}, {'name': 5}):
            with self.assertRaises(ValueError):
                self.client.put(f'/api/workspaces/{WID}', json=body)
        with self.assertRaises(ValueError):
            self.client.put('/api/workspaces/not-a-uuid', json={'name': 'X'})
        self.assertEqual(self.update_calls(), [])


if __name__ == '__main__':
    unittest.main()
