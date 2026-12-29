import unittest
from unittest.mock import patch
from uuid import uuid4
from fastapi import FastAPI
from fastapi.testclient import TestClient
from app import workspace_api


class NavigationValidation(unittest.TestCase):
    def test_reject_before_db(self):
        app = FastAPI()
        workspace_api.register_workspace_api(app, lambda: {}, lambda: {}, None)
        nid = str(uuid4())
        with TestClient(app) as client, patch.object(workspace_api, 'db') as db:
            for fields in [
                {}, {'user_id': nid}, {'workspace_id': nid}, {'recent_note_ids': []},
                {'section_order': ['pages']}, {'section_hidden': ['x']},
                {'section_collapsed': ['pages', 'pages']}, {'recent_enabled': 1},
                {'pinned_note_ids': [nid, nid.upper()]}, {'pinned_note_ids': [None]},
                {'pinned_note_ids': [str(uuid4()) for _ in range(101)]},
                {'visit_note_id': nid, 'clear_recent': True}, {'clear_recent': False},
                {'visit_note_id': nid, 'recent_enabled': False}, {'landing_note_id': 'bad'},
                *[{'expected_rev': x, 'clear_recent': True} for x in (-1, True, 1.0, 2**53)],
            ]:
                with self.subTest(fields=fields):
                    res = client.put('/api/workspace/me/navigation', json={'expected_rev': 0, **fields})
                    self.assertEqual(res.status_code, 400)
            db.assert_not_called()
