"""Trash route contract with a mocked connection; real SQL lives in review regressions."""
import unittest
from contextlib import nullcontext
from unittest.mock import MagicMock, patch

from fastapi import FastAPI, HTTPException
from fastapi.testclient import TestClient

from app import trash_api, workspace_api

WID = '00000000-0000-0000-0000-0000000000aa'
NID = '00000000-0000-0000-0000-0000000000cc'


class TrashRoutes(unittest.TestCase):
    def setUp(self):
        app = FastAPI()
        self.scope = MagicMock()
        self.scope.principal.workspace_id = WID
        trash_api.register_trash_api(app, lambda: {'scope': self.scope}, lambda: {'scope': self.scope})
        self.client = TestClient(app)
        self.addCleanup(self.client.close)
        self.conn = MagicMock()
        self.conn.execute.return_value.fetchall.return_value = []
        for module in (trash_api, workspace_api):
            mocked = patch.object(module, 'db', return_value=nullcontext(self.conn))
            mocked.start()
            self.addCleanup(mocked.stop)

    def test_listing_is_owner_only_and_scoped_to_active_workspace(self):
        self.assertEqual(self.client.get('/api/trash?q=50%25_off').json(), {'items': [], 'has_more': False})
        sql, params = self.conn.execute.call_args.args
        self.assertIn('n.workspace_id=%s AND n.deleted', sql)
        self.assertNotIn('object_key', sql)
        self.assertEqual(params, (WID, '%50\\%\\_off%', 51, 0))
        self.scope.admin.side_effect = HTTPException(403, 'Workspace owner required')
        self.assertEqual(self.client.get('/api/trash').status_code, 403)

    def test_listing_and_restore_validation(self):
        for query in ('limit=0', 'limit=101', 'offset=-1', 'q=' + 'x' * 201):
            with self.assertRaises(ValueError):
                self.client.get('/api/trash?' + query)
        for body in ({}, {'expected_rev': 1.0}, {'expected_rev': True}, {'expected_rev': 1, 'restore_to_root': 1}):
            with self.assertRaises(ValueError):
                self.client.post(f'/api/trash/{NID}/restore', json=body)
        self.conn.execute.assert_not_called()

    def test_restore_requires_owner_and_existing_workspace_row(self):
        self.scope.admin.side_effect = HTTPException(403, 'Workspace owner required')
        self.assertEqual(self.client.post(f'/api/trash/{NID}/restore', json={'expected_rev': 2}).status_code, 403)
        self.scope.admin.side_effect = None
        self.conn.execute.return_value.fetchone.return_value = None
        self.assertEqual(self.client.post(f'/api/trash/{NID}/restore', json={'expected_rev': 2}).status_code, 404)
        locked = [c.args for c in self.conn.execute.call_args_list if 'FOR UPDATE' in c.args[0]]
        self.assertEqual(locked[-1][1], (NID, WID))


if __name__ == '__main__':
    unittest.main()
