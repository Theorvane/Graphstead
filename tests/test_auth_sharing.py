import unittest
from fastapi import HTTPException
from app.auth_settings import validate_signup
from app.share_links import (
    filter_public_workspace_notes,
    is_valid_share_token,
    merge_role,
    validate_share_link_request,
)


class SignupValidationTests(unittest.TestCase):
    def test_valid_signup_defaults_display_name(self):
        username, password, display_name = validate_signup(
            {
                "username": "alice.dev",
                "password": "a" * 12,
                "confirmation": "a" * 12,
            }
        )
        self.assertEqual(username, "alice.dev")
        self.assertEqual(password, "a" * 12)
        self.assertEqual(display_name, "alice.dev")

    def test_valid_signup_trims_display_name(self):
        username, _, display_name = validate_signup(
            {
                "username": "bob_1",
                "display_name": "  Bob Kim  ",
                "password": "b" * 16,
                "confirmation": "b" * 16,
            }
        )
        self.assertEqual(username, "bob_1")
        self.assertEqual(display_name, "Bob Kim")

    def test_rejects_short_password_and_mismatch(self):
        with self.assertRaises(HTTPException) as ctx1:
            validate_signup({"username": "alice", "password": "x" * 11, "confirmation": "x" * 11})
        self.assertEqual(ctx1.exception.status_code, 400)

        with self.assertRaises(HTTPException) as ctx2:
            validate_signup({"username": "alice", "password": "x" * 12, "confirmation": "y" * 12})
        self.assertEqual(ctx2.exception.status_code, 400)

    def test_rejects_unknown_fields_and_bad_username(self):
        with self.assertRaises(HTTPException):
            validate_signup(
                {
                    "username": "alice",
                    "password": "x" * 12,
                    "confirmation": "x" * 12,
                    "is_admin": True,
                }
            )
        with self.assertRaises(HTTPException):
            validate_signup({"username": "-bad", "password": "x" * 12, "confirmation": "x" * 12})


class ShareLinkValidationTests(unittest.TestCase):
    def test_public_read_is_strictly_read_only(self):
        mode, role, exp, reset = validate_share_link_request({"access_mode": "public_read"})
        self.assertEqual((mode, role, exp, reset), ("public_read", "viewer", None, False))
        with self.assertRaises(ValueError):
            validate_share_link_request({"access_mode": "public_read", "role": "editor"})

    def test_invite_supports_viewer_and_editor_and_bounded_expiry(self):
        self.assertEqual(
            validate_share_link_request(
                {"access_mode": "invite", "role": "editor", "expires_days": 14, "reset": True}
            ),
            ("invite", "editor", 14, True),
        )
        with self.assertRaises(ValueError):
            validate_share_link_request({"access_mode": "invite", "expires_days": 0})
        with self.assertRaises(ValueError):
            validate_share_link_request({"access_mode": "invite", "expires_days": 999})
        with self.assertRaises(ValueError):
            validate_share_link_request({"access_mode": "invite", "extra": 1})

    def test_merge_role_never_downgrades(self):
        self.assertEqual(merge_role("owner", "viewer"), "owner")
        self.assertEqual(merge_role("editor", "viewer"), "editor")
        self.assertEqual(merge_role("viewer", "editor"), "editor")
        self.assertEqual(merge_role(None, "viewer"), "viewer")

    def test_filter_public_workspace_notes_excludes_restricted_subtrees(self):
        rows = [
            {"id": "1", "parent_id": None, "restricted": False},
            {"id": "2", "parent_id": "1", "restricted": True},
            {"id": "3", "parent_id": "2", "restricted": False},
            {"id": "4", "parent_id": "1", "restricted": False},
        ]
        visible = [r["id"] for r in filter_public_workspace_notes(rows)]
        self.assertEqual(visible, ["1", "4"])

    def test_public_tree_requires_a_live_path_to_a_root(self):
        rows = [
            {"id": "leaf", "parent_id": "root"},
            {"id": "orphan", "parent_id": "missing"},
            {"id": "descendant", "parent_id": "orphan"},
            {"id": "left", "parent_id": "right"},
            {"id": "right", "parent_id": "left"},
            {"id": "deleted", "parent_id": None, "deleted": True},
            {"id": "child", "parent_id": "deleted"},
            {"id": "root", "parent_id": None},
        ]
        self.assertEqual([r["id"] for r in filter_public_workspace_notes(rows)], ["leaf", "root"])

    def test_token_validation(self):
        self.assertTrue(is_valid_share_token("AbCdEfGhIjKlMnOpQrStUvWx"))
        self.assertFalse(is_valid_share_token("short"))
        self.assertFalse(is_valid_share_token("../etc/passwd12345678"))


if __name__ == "__main__":
    unittest.main()
