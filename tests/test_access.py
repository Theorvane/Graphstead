import unittest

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
