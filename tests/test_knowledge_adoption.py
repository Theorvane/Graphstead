"""Isolated server-side adoption confirmation and persistent idempotency tests.

Uses only a private disposable Unix-socket PostgreSQL fixture. Zero Docker,
network, hosted service, or live deployment access. S3 is an in-memory fixture.
"""
from __future__ import annotations

import asyncio
import contextlib
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import secrets
import sys
import threading
import traceback
import unittest
import uuid
from unittest.mock import patch

import httpx
from fastapi import HTTPException
from fastapi.staticfiles import StaticFiles
from psycopg.errors import CheckViolation

from app import access
from app import artifact_service as artifacts
from app import knowledge_adoption as adoption
from app import owner_setup
from app import store
from app.access import AccessScope
from app.chunking import sections
from app.domain.access import Principal
from app.domain.knowledge import identity
from app.knowledge_artifacts import (
    AdoptionPolicyError,
    AdoptionUnavailableError,
    _compute_adoption_diff,
)
from app.adoption_audience import CONTINUING_POLICY_DETAIL
from app.migrations import migrate
from app.workspace_migration import DEFAULT, OWNER, POLICY_LOCK

try:
    import test_knowledge_sql as fixture
except ModuleNotFoundError:
    from tests import test_knowledge_sql as fixture


class _AdoptionFixture(fixture._KnowledgeDatabaseFixture):
    def setUp(self):
        super().setUp()
        self.patches.enter_context(patch.object(artifacts, 'db', self.db))
        self.patches.enter_context(patch.object(adoption, 'db', self.db))
        self._audience_by_confirmation = {}

    @contextlib.contextmanager
    def enabled(self):
        with patch.dict(os.environ, {
            adoption.ADOPTION_ENABLED_ENV: '1',
            adoption.DERIVED_ARTIFACTS_ENV: '1',
        }):
            yield

    def provenance(self, note_id=None):
        note_id = note_id or self.nid
        with self.db() as c:
            note = c.execute('SELECT * FROM notes WHERE id=%s', (note_id,)).fetchone()
        item = identity(note, 0)
        return {
            'note_id': note_id,
            'revision': note['rev'],
            'content_sha256': item['content_sha256'],
            'projection_sha256': item['projection_sha256'],
            'sections': [
                {key: section[key] for key in ('content_hash', 'anchor', 'start_line', 'end_line')}
                for section in sections(note['body'])
            ],
        }

    def publish_artifact(self, source_ids=None, deps=None):
        source_ids = [self.nid] if source_ids is None else source_ids
        body = {
            'request_id': str(uuid.uuid4()),
            'artifact_id': None,
            'expected_version': 0,
            'kind': 'summary',
            'sources': [self.provenance(note_id) for note_id in source_ids],
            'dependencies': deps or [],
        }
        return artifacts.publish(body, self.scope)

    def create_target(self, title='Synthetic Target', body='\ufeff# Canonical\r\nOriginal line\r\n'):
        return store.save(title, body, scope=self.scope)

    def add_editor(self):
        editor_id = str(uuid.uuid4())
        with self.db() as c:
            c.execute('INSERT INTO app_users(id,username) VALUES(%s,%s)', (editor_id, 'adoption-editor-' + editor_id[:8]))
            c.execute("INSERT INTO workspace_members VALUES(%s,%s,'editor')", (DEFAULT, editor_id))
        return editor_id, AccessScope(Principal(editor_id, DEFAULT))

    @contextlib.contextmanager
    def flags(self, knowledge, derived):
        env = {}
        if knowledge is not None:
            env[adoption.ADOPTION_ENABLED_ENV] = knowledge
        if derived is not None:
            env[adoption.DERIVED_ARTIFACTS_ENV] = derived
        with patch.dict(os.environ, env, clear=False):
            if knowledge is None:
                os.environ.pop(adoption.ADOPTION_ENABLED_ENV, None)
            if derived is None:
                os.environ.pop(adoption.DERIVED_ARTIFACTS_ENV, None)
            yield

    def add_user(self, role=None, username=None, display_name=''):
        uid = str(uuid.uuid4())
        username = username or ('adoption-user-' + uid[:8])
        with self.db() as c:
            c.execute(
                'INSERT INTO app_users(id,username,display_name) VALUES(%s,%s,%s)',
                (uid, username, display_name),
            )
            if role is not None:
                c.execute('INSERT INTO workspace_members VALUES(%s,%s,%s)', (DEFAULT, uid, role))
        return uid

    def add_group(self, user_ids, name='Adoption Group'):
        gid = str(uuid.uuid4())
        with self.db() as c:
            c.execute(
                'INSERT INTO workspace_groups VALUES(%s,%s,%s)',
                (gid, DEFAULT, name + '-' + gid[:8]),
            )
            for uid in user_ids:
                c.execute('INSERT INTO group_members VALUES(%s,%s,%s)', (DEFAULT, gid, uid))
        return gid

    def grant_note(self, note_id, kind, subject_id):
        with self.db() as c:
            c.execute(
                'INSERT INTO note_grants VALUES(%s,%s,%s) ON CONFLICT DO NOTHING',
                (note_id, kind, subject_id),
            )

    def share_note(self, note_id, user_id, role='viewer'):
        with self.db() as c:
            c.execute(
                '''INSERT INTO note_shares(note_id,user_id,role,created_by)
                   VALUES(%s,%s,%s,%s)
                   ON CONFLICT(note_id,user_id) DO UPDATE SET role=excluded.role''',
                (note_id, user_id, role, OWNER),
            )

    def restrict_note(self, note_id, restricted=True):
        with self.db() as c:
            c.execute('UPDATE notes SET restricted=%s WHERE id=%s', (restricted, note_id))

    def add_share_link(
        self,
        *,
        scope_type='note',
        note_id=None,
        access_mode='public_read',
        role='viewer',
        expires_days=None,
    ):
        lid = str(uuid.uuid4())
        token = secrets.token_urlsafe(24)
        with self.db() as c:
            if expires_days is None:
                c.execute(
                    '''INSERT INTO share_links(
                         id,token,scope_type,workspace_id,note_id,access_mode,role,expires,created_by)
                       VALUES(%s,%s,%s,%s,%s,%s,%s,NULL,%s)''',
                    (lid, token, scope_type, DEFAULT, note_id, access_mode, role, OWNER),
                )
            else:
                c.execute(
                    '''INSERT INTO share_links(
                         id,token,scope_type,workspace_id,note_id,access_mode,role,expires,created_by)
                       VALUES(%s,%s,%s,%s,%s,%s,%s,
                         clock_timestamp()+make_interval(days=>%s),%s)''',
                    (lid, token, scope_type, DEFAULT, note_id, access_mode, role, expires_days, OWNER),
                )
        return {'id': lid, 'token': token}

    def set_link_expiry(self, link_id, days):
        with self.db() as c:
            c.execute(
                'UPDATE share_links SET expires=clock_timestamp()+make_interval(days=>%s) WHERE id=%s',
                (days, link_id),
            )

    def add_mcp_token(
        self,
        issuer_id,
        *,
        note_ids=None,
        scopes=('read',),
        scope_type='notes',
        expires_hours=1,
        revoked=False,
        workspace_id=DEFAULT,
    ):
        tid = str(uuid.uuid4())
        raw = secrets.token_urlsafe(24)
        token_hash = hashlib.sha256(raw.encode()).hexdigest()
        with self.db() as c:
            c.execute(
                '''INSERT INTO mcp_tokens(
                     id,label,token_hash,note_ids,scopes,expires,revoked,
                     workspace_id,issuer_id,scope_type)
                   VALUES(%s,'fixture-token',%s,%s::uuid[],%s::text[],
                     clock_timestamp()+make_interval(hours=>%s),
                     %s,%s,%s,%s)''',
                (
                    tid, token_hash, [str(n) for n in (note_ids or [])], list(scopes),
                    expires_hours, revoked, workspace_id, issuer_id, scope_type,
                ),
            )
        return {'id': tid, 'token_hash': token_hash, 'token': raw}

    def http_fixture(self):
        name = 'app._knowledge_adoption_http_fixture'
        spec = importlib.util.spec_from_file_location(
            name, Path(store.__file__).parent / 'main.py'
        )
        module = importlib.util.module_from_spec(spec)

        class NoStaticDirectoryCheck(StaticFiles):
            def __init__(self, *args, **kwargs):
                kwargs['check_dir'] = False
                super().__init__(*args, **kwargs)

        with (
            patch.dict(os.environ, {'ORIGIN': 'https://fixture.invalid'}),
            patch.object(owner_setup, 'environment_hash', return_value=None),
            patch('fastapi.staticfiles.StaticFiles', NoStaticDirectoryCheck),
        ):
            sys.modules[name] = module
            try:
                spec.loader.exec_module(module)
            finally:
                sys.modules.pop(name, None)
        self.patches.enter_context(patch.object(module, 'db', self.db))
        self.patches.enter_context(patch.object(access, 'db', side_effect=lambda: self.db().connection))
        return module

    def create_session(self, user_id=OWNER, origin='https://fixture.invalid'):
        raw_cookie = 'synthetic-cookie-' + uuid.uuid4().hex
        csrf = 'synthetic-csrf-' + uuid.uuid4().hex
        token_hash = hashlib.sha256(raw_cookie.encode()).hexdigest()
        with self.db() as c:
            c.execute(
                "INSERT INTO sessions(token,csrf,expires,user_id) "
                "VALUES(%s,%s,clock_timestamp()+interval '1 hour',%s)",
                (token_hash, csrf, user_id),
            )
        return {
            'Origin': origin,
            'Cookie': '__Host-wiki=' + raw_cookie,
            'X-CSRF': csrf,
        }

    def preview_body(self, artifact_id, target_id, expected_revision=1, mode='append', version=1):
        return {
            'derived_artifact_id': artifact_id,
            'derived_artifact_version': version,
            'canonical_target_note_id': target_id,
            'expected_revision': expected_revision,
            'mode': mode,
        }

    def confirm_body(
        self,
        artifact_id,
        target_id,
        digest,
        expected_revision=1,
        mode='append',
        version=1,
        audience_diff_digest=None,
        declassification_confirmed=False,
    ):
        if audience_diff_digest is None:
            audience_diff_digest = self._audience_by_confirmation.get(digest, 'b' * 64)
        return {
            'derived_artifact_id': artifact_id,
            'derived_artifact_version': version,
            'canonical_target_note_id': target_id,
            'expected_revision': expected_revision,
            'confirmation_digest': digest,
            'audience_diff_digest': audience_diff_digest,
            'mode': mode,
            'human_confirmed': True,
            'auto_apply': False,
            'modify_manual_annotations': False,
            'declassification_confirmed': declassification_confirmed,
        }

    def preview_proposal(self, artifact_id, target_id, expected_revision=1, mode='append', version=1, scope=None):
        result = adoption.preview(
            self.preview_body(artifact_id, target_id, expected_revision, mode, version),
            scope or self.scope,
        )
        proposal = result['proposal']
        self._audience_by_confirmation[proposal['confirmation_digest']] = proposal['audience_diff_digest']
        return proposal

    def preview_digest(self, artifact_id, target_id, expected_revision=1, mode='append', version=1, scope=None):
        return self.preview_proposal(
            artifact_id, target_id, expected_revision, mode, version, scope,
        )['confirmation_digest']

    def snapshot(self):
        with self.db() as c:
            return {
                'notes': c.execute(
                    'SELECT id,title,body,rev,deleted FROM notes ORDER BY id'
                ).fetchall(),
                'versions': c.execute(
                    'SELECT note_id,rev,title,object_key,deleted FROM versions ORDER BY note_id,rev'
                ).fetchall(),
                'version_metadata': c.execute(
                    'SELECT note_id,rev,actor_id FROM version_metadata ORDER BY note_id,rev'
                ).fetchall(),
                'jobs': c.execute(
                    'SELECT note_id,wanted,attempts FROM jobs ORDER BY note_id'
                ).fetchall(),
                'manual_annotations': c.execute(
                    'SELECT * FROM manual_annotations ORDER BY note_id'
                ).fetchall(),
                'artifact_versions': c.execute(
                    'SELECT * FROM artifact_versions ORDER BY artifact_id,version'
                ).fetchall(),
                'artifact_heads': c.execute(
                    'SELECT * FROM artifact_heads ORDER BY artifact_id'
                ).fetchall(),
                'confirmations': c.execute(
                    'SELECT * FROM knowledge_adoption_confirmations ORDER BY target_note_id,derived_artifact_id'
                ).fetchall(),
            }

    def assert_detached(self, error):
        self.assertIsNone(error.__cause__)
        self.assertIsNone(error.__context__)
        self.assertTrue(error.__suppress_context__)


class KnowledgeAdoptionService(_AdoptionFixture):
    def test_migration_36_fresh_upgrade_from_35_and_idempotent_repeat(self):
        table = 'knowledge_adoption_confirmations'
        with self.db() as c:
            self.assertIsNotNone(c.execute('SELECT to_regclass(%s) AS present', (table,)).fetchone()['present'])
            self.assertEqual(
                c.execute('SELECT count(*) AS n FROM schema_migrations WHERE version=36').fetchone()['n'],
                1,
            )
            columns = {
                row['column_name']
                for row in c.execute(
                    """SELECT column_name FROM information_schema.columns
                       WHERE table_schema=%s AND table_name=%s""",
                    (self.schema, table),
                ).fetchall()
            }
            self.assertTrue({
                'workspace_id', 'user_id', 'target_note_id', 'derived_artifact_id',
                'derived_artifact_version', 'confirmation_digest', 'expected_revision',
                'mode', 'request_sha256', 'status', 'result', 'committed_revision',
                'created_at', 'committed_at',
            } <= columns)
            primary_key = [
                row['attname']
                for row in c.execute(
                    """SELECT a.attname FROM pg_index i
                       JOIN pg_attribute a ON a.attrelid=i.indrelid AND a.attnum=ANY(i.indkey)
                       WHERE i.indrelid=%s::regclass AND i.indisprimary
                       ORDER BY array_position(i.indkey,a.attnum)""",
                    (table,),
                ).fetchall()
            ]
            self.assertEqual(
                primary_key,
                [
                    'user_id', 'target_note_id', 'derived_artifact_id',
                    'confirmation_digest', 'expected_revision',
                ],
            )
            # Simulate an existing migration-35 database awaiting migration 36.
            c.execute('DROP TABLE ' + table)
            c.execute('DELETE FROM schema_migrations WHERE version=36')
        with self.db() as c:
            migrate(c)
            migrate(c)
        with self.db() as c:
            self.assertIsNotNone(c.execute('SELECT to_regclass(%s) AS present', (table,)).fetchone()['present'])
            self.assertEqual(
                c.execute('SELECT count(*) AS n FROM schema_migrations WHERE version=36').fetchone()['n'],
                1,
            )
            self.assertEqual(
                c.execute('SELECT count(*) AS n FROM schema_migrations WHERE version=35').fetchone()['n'],
                1,
            )
            # Repeat DDL while the marker is absent must remain idempotent.
            c.execute('DELETE FROM schema_migrations WHERE version=36')
        with self.db() as c:
            migrate(c)
            migrate(c)
        with self.db() as c:
            self.assertEqual(
                c.execute('SELECT count(*) AS n FROM schema_migrations WHERE version=36').fetchone()['n'],
                1,
            )

    def test_default_off_deployment_gate_returns_404_without_db_or_writes(self):
        artifact = self.publish_artifact()
        target = self.create_target()
        before = self.snapshot()
        objects_before = dict(self.objects)
        preview_body = self.preview_body(artifact['id'], target, 1)
        confirm_body = self.confirm_body(artifact['id'], target, 'a' * 64, 1)
        off_values = (None, '', '0', 'true', 'yes', ' 1 ', '2')
        combinations = [
            (knowledge, derived)
            for knowledge in off_values
            for derived in off_values
            if not (knowledge == '1' and derived == '1')
        ]
        combinations += [('1', value) for value in off_values]
        combinations += [(value, '1') for value in off_values]
        with patch.object(adoption, 'db', side_effect=AssertionError('database touched while disabled')):
            for knowledge, derived in combinations:
                with self.subTest(knowledge=knowledge, derived=derived):
                    env = {}
                    if knowledge is not None:
                        env[adoption.ADOPTION_ENABLED_ENV] = knowledge
                    if derived is not None:
                        env[adoption.DERIVED_ARTIFACTS_ENV] = derived
                    with patch.dict(os.environ, env, clear=False):
                        if knowledge is None:
                            os.environ.pop(adoption.ADOPTION_ENABLED_ENV, None)
                        if derived is None:
                            os.environ.pop(adoption.DERIVED_ARTIFACTS_ENV, None)
                        for fn, body in ((adoption.preview, preview_body), (adoption.confirm, confirm_body)):
                            with self.assertRaises(AdoptionUnavailableError) as caught:
                                fn(body, self.scope)
                            self.assertEqual(caught.exception.code, 'adoption_unavailable')
                            self.assertEqual(caught.exception.status_code, 404)
                            self.assertEqual(caught.exception.detail, 'Adoption unavailable')
                            self.assert_detached(caught.exception)
        self.assertEqual(self.snapshot(), before)
        self.assertEqual(self.objects, objects_before)

    def test_missing_confirmation_pair_and_unsafe_flags_rejected_without_database(self):
        artifact = self.publish_artifact()
        target = self.create_target()
        before = self.snapshot()
        objects_before = dict(self.objects)
        base = self.confirm_body(artifact['id'], target, 'a' * 64, 1)
        cases = []
        for field in ('confirmation_digest', 'expected_revision', 'audience_diff_digest', 'declassification_confirmed'):
            missing = dict(base)
            missing.pop(field)
            cases.append(missing)
        both_missing = dict(base)
        both_missing.pop('confirmation_digest')
        both_missing.pop('expected_revision')
        cases.append(both_missing)
        for field, value in (
            ('confirmation_digest', ''),
            ('confirmation_digest', '   '),
            ('confirmation_digest', 'A' * 64),
            ('confirmation_digest', 'a' * 63),
            ('expected_revision', None),
            ('expected_revision', 0),
            ('expected_revision', True),
            ('expected_revision', '1'),
            ('audience_diff_digest', ''),
            ('audience_diff_digest', 'A' * 64),
            ('audience_diff_digest', 'a' * 63),
            ('audience_diff_digest', None),
            ('declassification_confirmed', 'true'),
            ('declassification_confirmed', 1),
            ('declassification_confirmed', None),
        ):
            invalid = dict(base)
            invalid[field] = value
            cases.append(invalid)
        with self.enabled(), patch.object(
            adoption, 'db', side_effect=AssertionError('database touched for invalid input')
        ):
            for body in cases:
                with self.subTest(body=body):
                    with self.assertRaises(AdoptionPolicyError) as caught:
                        adoption.confirm(body, self.scope)
                    self.assertEqual(caught.exception.code, 'invalid_adoption_request')
                    self.assertEqual(caught.exception.status_code, 400)
                    self.assert_detached(caught.exception)
            unsafe_cases = (
                ('human_confirmed', False, 'human_confirmation_required', 409),
                ('auto_apply', True, 'automatic_write_forbidden', 409),
                ('modify_manual_annotations', True, 'manual_annotations_protected', 409),
            )
            for field, value, code, status in unsafe_cases:
                with self.subTest(field=field):
                    unsafe = dict(base)
                    unsafe[field] = value
                    with self.assertRaises(AdoptionPolicyError) as caught:
                        adoption.confirm(unsafe, self.scope)
                    self.assertEqual(caught.exception.code, code)
                    self.assertEqual(caught.exception.status_code, status)
                    self.assert_detached(caught.exception)
        self.assertEqual(self.snapshot(), before)
        self.assertEqual(self.objects, objects_before)

    def test_inaccessible_and_revoked_sources_denied_without_leak_or_mutation(self):
        editor_id = str(uuid.uuid4())
        secret_title = 'RESTRICTED SECRET SOURCE TITLE'
        secret_body = '# Secret\nTOP-SECRET-BODY-MARKER-9988\n'
        with self.db() as c:
            c.execute('INSERT INTO app_users(id,username) VALUES(%s,%s)', (editor_id, 'adoption-editor'))
            c.execute("INSERT INTO workspace_members VALUES(%s,%s,'editor')", (DEFAULT, editor_id))
        secret_source = store.save(secret_title, secret_body, scope=self.scope)
        with self.db() as c:
            c.execute('UPDATE notes SET restricted=true WHERE id=%s', (secret_source,))
        target = self.create_target()
        artifact = self.publish_artifact([secret_source])
        editor = AccessScope(Principal(editor_id, DEFAULT))
        forbidden = (secret_title, 'TOP-SECRET-BODY-MARKER-9988', secret_source)

        with self.enabled():
            owner_digest = self.preview_digest(artifact['id'], target, 1, scope=self.scope)
            body = self.confirm_body(artifact['id'], target, owner_digest, 1)
            before = self.snapshot()
            objects_before = dict(self.objects)

            with self.assertRaises(AdoptionPolicyError) as denied:
                adoption.confirm(body, editor)
            self.assertEqual(denied.exception.status_code, 403)
            self.assertEqual(denied.exception.code, 'write_denied')
            self.assert_detached(denied.exception)
            rendered = repr(denied.exception) + '\n' + ''.join(
                traceback.format_exception(type(denied.exception), denied.exception, denied.exception.__traceback__)
            )
            for marker in forbidden:
                self.assertNotIn(marker, str(denied.exception))
                self.assertNotIn(marker, rendered)
            with self.assertRaises(AdoptionPolicyError) as preview_denied:
                adoption.preview(self.preview_body(artifact['id'], target, 1), editor)
            self.assertEqual(preview_denied.exception.status_code, 403)
            self.assertEqual(preview_denied.exception.code, 'write_denied')
            self.assert_detached(preview_denied.exception)
            for marker in forbidden:
                self.assertNotIn(marker, repr(preview_denied.exception))
            self.assertEqual(self.snapshot(), before)
            self.assertEqual(self.objects, objects_before)

            # Grant live read access, issue a fresh preview/confirmation, then revoke it.
            with self.db() as c:
                c.execute("INSERT INTO note_grants VALUES(%s,'user',%s)", (secret_source, editor_id))
            fresh_body = self.confirm_body(
                artifact['id'], target, self.preview_digest(artifact['id'], target, 1, scope=editor), 1
            )
            with self.db() as c:
                c.execute('DELETE FROM note_grants WHERE note_id=%s AND subject_id=%s', (secret_source, editor_id))
            revoked_before = self.snapshot()
            revoked_objects = dict(self.objects)
            with self.assertRaises(AdoptionPolicyError) as revoked:
                adoption.confirm(fresh_body, editor)
            self.assertEqual(revoked.exception.status_code, 403)
            self.assertEqual(revoked.exception.code, 'write_denied')
            self.assert_detached(revoked.exception)
            rendered = repr(revoked.exception) + '\n' + ''.join(
                traceback.format_exception(type(revoked.exception), revoked.exception, revoked.exception.__traceback__)
            )
            for marker in forbidden:
                self.assertNotIn(marker, str(revoked.exception))
                self.assertNotIn(marker, rendered)
            self.assertEqual(self.snapshot(), revoked_before)
            self.assertEqual(self.objects, revoked_objects)

    def test_stale_expected_revision_conflict_requires_renewed_preview(self):
        artifact = self.publish_artifact()
        target = self.create_target()
        with self.enabled():
            stale_digest = self.preview_digest(artifact['id'], target, 1)
            store.save('Synthetic Target', '\ufeff# Canonical\r\nUpdated elsewhere\r\n', target, 1, scope=self.scope)
            before = self.snapshot()
            objects_before = dict(self.objects)
            with self.assertRaises(AdoptionPolicyError) as stale:
                adoption.confirm(
                    self.confirm_body(artifact['id'], target, stale_digest, 1),
                    self.scope,
                )
            self.assertEqual(stale.exception.status_code, 409)
            self.assertEqual(stale.exception.code, 'precondition_stale')
            self.assert_detached(stale.exception)
            self.assertEqual(self.snapshot(), before)
            self.assertEqual(self.objects, objects_before)
            with self.db() as c:
                self.assertEqual(c.execute('SELECT rev FROM notes WHERE id=%s', (target,)).fetchone()['rev'], 2)

            renewed = self.preview_digest(artifact['id'], target, 2)
            self.assertNotEqual(renewed, stale_digest)
            result = adoption.confirm(
                self.confirm_body(artifact['id'], target, renewed, 2),
                self.scope,
            )
            self.assertEqual(result['revision'], 3)
            self.assertEqual(result['confirmation_digest'], renewed)

    def test_successful_confirmation_persists_receipt_and_commits_canonical_outcome(self):
        artifact = self.publish_artifact()
        target_body = '\ufeff# Canonical\r\nOriginal\r\n'
        target = self.create_target(body=target_body)
        with self.db() as c:
            c.execute(
                "INSERT INTO manual_annotations(note_id,tags,categories,rev) VALUES(%s,%s,%s,7)",
                (target, ['manual-tag'], ['manual-category']),
            )
            source_before = c.execute(
                'SELECT title,body,rev FROM notes WHERE id=%s', (self.nid,)
            ).fetchone()
        with self.enabled():
            preview = adoption.preview(self.preview_body(artifact['id'], target, 1), self.scope)
            proposal = preview['proposal']
            self._audience_by_confirmation[proposal['confirmation_digest']] = proposal['audience_diff_digest']
            digest = proposal['confirmation_digest']
            self.assertNotEqual(digest, proposal['proposal_digest'])
            self.assertEqual(len(digest), 64)
            self.assertEqual(len(proposal['proposal_digest']), 64)
            self.assertEqual(len(proposal['audience_diff_digest']), 64)
            self.assertFalse(proposal['sharing_policy_gate_pending'])
            self.assertFalse(proposal['declassification_required'])
            self.assertEqual(proposal['audience_diff'], {
                'source_common_readers': 1,
                'target_readers': 1,
                'added_readers': 0,
                'added_editors': 0,
                'added_link_scopes': [],
                'public_read': False,
            })
            self.assertEqual(proposal['expected_revision'], 1)
            self.assertEqual(proposal['expected_target_revision'], 1)
            self.assertEqual(proposal['expected_manual_annotations_rev'], 7)
            self.assertTrue(proposal['requires_human_confirmation'])
            self.assertFalse(proposal['automatic_write_allowed'])
            self.assertTrue(proposal['manual_annotations_untouched'])
            self.assertEqual(
                proposal['source_preconditions'],
                [{
                    'note_id': self.nid,
                    'revision': 1,
                    'body_sha256': identity(
                        {
                            'id': self.nid,
                            'workspace_id': DEFAULT,
                            'title': source_before['title'],
                            'body': source_before['body'],
                            'rev': source_before['rev'],
                            'deleted': False,
                        },
                        0,
                    )['content_sha256'],
                }],
            )
            result = adoption.confirm(
                self.confirm_body(artifact['id'], target, digest, 1),
                self.scope,
            )
            expected_body = _compute_adoption_diff(
                target_body,
                artifact['payload']['markdown'],
                mode='append',
                target_note_id=target,
                target_revision=1,
            )[0]
            self.assertEqual(result, {
                'status': 'committed',
                'execution_status': 'committed',
                'proposal_digest': proposal['proposal_digest'],
                'confirmation_digest': digest,
                'audience_diff_digest': proposal['audience_diff_digest'],
                'declassification_required': False,
                'declassification_confirmed': False,
                'target_note_id': target,
                'derived_artifact_id': artifact['id'],
                'derived_artifact_version': 1,
                'mode': 'append',
                'expected_revision': 1,
                'revision': 2,
            })
        with self.db() as c:
            note = c.execute('SELECT id,title,body,rev FROM notes WHERE id=%s', (target,)).fetchone()
            self.assertEqual(note['title'], 'Synthetic Target')
            self.assertEqual(note['rev'], 2)
            self.assertEqual(note['body'], expected_body)
            self.assertTrue(note['body'].startswith('\ufeff'))
            self.assertIn('\r\n', note['body'])
            self.assertIn('# Canonical\r\nOriginal\r\n', note['body'])
            version = c.execute(
                'SELECT title,object_key,deleted FROM versions WHERE note_id=%s AND rev=2',
                (target,),
            ).fetchone()
            self.assertIsNotNone(version)
            self.assertEqual(version['title'], 'Synthetic Target')
            self.assertFalse(version['deleted'])
            self.assertEqual(
                c.execute('SELECT wanted FROM jobs WHERE note_id=%s', (target,)).fetchone()['wanted'],
                2,
            )
            actor = c.execute(
                'SELECT actor_id FROM version_metadata WHERE note_id=%s AND rev=2',
                (target,),
            ).fetchone()['actor_id']
            self.assertEqual(str(actor), OWNER)
            rows = c.execute('SELECT * FROM knowledge_adoption_confirmations').fetchall()
            self.assertEqual(len(rows), 1)
            receipt = rows[0]
            self.assertEqual(str(receipt['workspace_id']), DEFAULT)
            self.assertEqual(str(receipt['user_id']), OWNER)
            self.assertEqual(str(receipt['target_note_id']), target)
            self.assertEqual(str(receipt['derived_artifact_id']), artifact['id'])
            self.assertEqual(receipt['derived_artifact_version'], 1)
            self.assertEqual(receipt['confirmation_digest'], digest)
            self.assertEqual(receipt['expected_revision'], 1)
            self.assertEqual(receipt['mode'], 'append')
            self.assertEqual(receipt['status'], 'committed')
            self.assertEqual(receipt['committed_revision'], 2)
            self.assertEqual(receipt['result'], result)
            self.assertEqual(receipt['declassification_confirmed'], False)
            self.assertEqual(receipt['audience_diff_digest'], proposal['audience_diff_digest'])
            self.assertIsInstance(receipt['audience_snapshot'], dict)
            self.assertEqual(receipt['audience_snapshot']['schema_version'], 'adoption-audience-v1')
            self.assertEqual(receipt['audience_snapshot']['source_note_ids'], [self.nid])
            self.assertEqual(len(receipt['request_sha256']), 64)
            self.assertIsNotNone(receipt['created_at'])
            self.assertIsNotNone(receipt['committed_at'])
            manual = c.execute('SELECT tags,categories,rev FROM manual_annotations WHERE note_id=%s', (target,)).fetchone()
            self.assertEqual(manual, {'tags': ['manual-tag'], 'categories': ['manual-category'], 'rev': 7})
            source_after = c.execute(
                'SELECT title,body,rev FROM notes WHERE id=%s', (self.nid,)
            ).fetchone()
            self.assertEqual(source_after, source_before)
        self.assertEqual(self.objects[version['object_key']], expected_body.encode('utf-8'))

    def test_duplicate_confirmation_returns_prior_result_without_remutation(self):
        artifact = self.publish_artifact()
        target = self.create_target()
        with self.enabled():
            digest = self.preview_digest(artifact['id'], target, 1)
            body = self.confirm_body(artifact['id'], target, digest, 1)
            first = adoption.confirm(body, self.scope)
            snapshot_after_first = self.snapshot()
            objects_after_first = dict(self.objects)
            # Fresh scope simulates a remount/new session over the same durable DB.
            second = adoption.confirm(dict(body), AccessScope(Principal(OWNER, DEFAULT)))
            third = adoption.confirm(dict(body), self.scope)
        self.assertEqual(second, first)
        self.assertEqual(third, first)
        self.assertEqual(self.snapshot(), snapshot_after_first)
        self.assertEqual(self.objects, objects_after_first)
        with self.db() as c:
            self.assertEqual(c.execute('SELECT count(*) AS n FROM knowledge_adoption_confirmations').fetchone()['n'], 1)
            self.assertEqual(
                c.execute('SELECT count(*) AS n FROM versions WHERE note_id=%s', (target,)).fetchone()['n'],
                2,
            )
            self.assertEqual(c.execute('SELECT rev FROM notes WHERE id=%s', (target,)).fetchone()['rev'], 2)

    def test_conflicting_replay_under_same_idempotency_key_fails_closed(self):
        artifact = self.publish_artifact()
        target = self.create_target()
        with self.enabled():
            digest = self.preview_digest(artifact['id'], target, 1)
            body = self.confirm_body(artifact['id'], target, digest, 1)
            first = adoption.confirm(body, self.scope)
            snapshot = self.snapshot()
            objects = dict(self.objects)
            for field, value in (
                ('mode', 'replace_body'),
                ('derived_artifact_version', 2),
                ('audience_diff_digest', 'c' * 64),
                ('declassification_confirmed', True),
            ):
                with self.subTest(field=field):
                    conflicting = dict(body)
                    conflicting[field] = value
                    with self.assertRaises(AdoptionPolicyError) as caught:
                        adoption.confirm(conflicting, self.scope)
                    self.assertEqual(caught.exception.status_code, 409)
                    self.assertEqual(caught.exception.code, 'confirmation_digest_mismatch')
                    self.assert_detached(caught.exception)
            self.assertEqual(self.snapshot(), snapshot)
            self.assertEqual(self.objects, objects)
            rows = self.snapshot()['confirmations']
            self.assertEqual(len(rows), 1)
            self.assertEqual(rows[0]['result'], first)

    def test_concurrent_duplicate_submissions_serialize_to_single_mutation(self):
        artifact = self.publish_artifact()
        target = self.create_target()
        with self.enabled():
            digest = self.preview_digest(artifact['id'], target, 1)
            body = self.confirm_body(artifact['id'], target, digest, 1)
            baseline = self.snapshot()
            baseline_objects = set(self.objects)
            barrier = threading.Barrier(6)
            results = []
            errors = []
            lock = threading.Lock()

            def submit():
                scope = AccessScope(Principal(OWNER, DEFAULT))
                try:
                    barrier.wait(5)
                    value = adoption.confirm(dict(body), scope)
                except BaseException as error:
                    with lock:
                        errors.append(error)
                    return
                with lock:
                    results.append(value)

            threads = [threading.Thread(target=submit) for _ in range(6)]
            for thread in threads:
                thread.start()
            for thread in threads:
                thread.join(15)
            self.assertFalse(any(thread.is_alive() for thread in threads))
        self.assertEqual(errors, [])
        self.assertEqual(len(results), 6)
        self.assertTrue(all(result == results[0] for result in results))
        self.assertEqual(results[0]['revision'], 2)
        after = self.snapshot()
        self.assertEqual(len(after['confirmations']), 1)
        self.assertEqual(after['confirmations'][0]['result'], results[0])
        self.assertEqual(
            [row for row in after['notes'] if str(row['id']) == target][0]['rev'],
            2,
        )
        self.assertEqual(
            len([row for row in after['versions'] if str(row['note_id']) == target]),
            2,
        )
        self.assertEqual(len(baseline['versions']), len(after['versions']) - 1)
        new_keys = set(self.objects) - baseline_objects
        self.assertEqual(len(new_keys), 1)
        with self.db() as c:
            expected_key = c.execute(
                'SELECT object_key FROM versions WHERE note_id=%s AND rev=2',
                (target,),
            ).fetchone()['object_key']
        self.assertEqual(new_keys, {expected_key})

    def test_replay_preupload_denies_lost_transitive_source_access_without_leak(self):
        editor_id, editor = self.add_editor()
        secret_title = 'RESTRICTED TRANSITIVE REPLAY SOURCE'
        secret_body = '# Secret\nREPLAY-TRANSITIVE-MARKER-7744\n'
        secret_source = store.save(secret_title, secret_body, scope=self.scope)
        with self.db() as c:
            c.execute('UPDATE notes SET restricted=true WHERE id=%s', (secret_source,))
            c.execute("INSERT INTO note_grants VALUES(%s,'user',%s)", (secret_source, editor_id))
        base = self.publish_artifact([secret_source])
        artifact = artifacts.publish(
            {
                'request_id': str(uuid.uuid4()),
                'artifact_id': None,
                'expected_version': 0,
                'kind': 'summary',
                'sources': [],
                'dependencies': [{'artifact_id': base['id'], 'version': 1}],
            },
            self.scope,
        )
        target = self.create_target()
        forbidden = (secret_title, 'REPLAY-TRANSITIVE-MARKER-7744', secret_source, base['id'])
        with self.enabled():
            digest = self.preview_digest(artifact['id'], target, 1, scope=editor)
            body = self.confirm_body(artifact['id'], target, digest, 1)
            first = adoption.confirm(body, editor)
            self.assertEqual(first['revision'], 2)
            # Authorized retry on the pre-upload replay branch still returns the prior result.
            self.assertEqual(adoption.confirm(dict(body), editor), first)
            with self.db() as c:
                c.execute(
                    "DELETE FROM note_grants WHERE note_id=%s AND subject_kind='user' AND subject_id=%s",
                    (secret_source, editor_id),
                )
            before = self.snapshot()
            objects_before = dict(self.objects)
            with self.assertRaises(AdoptionPolicyError) as denied:
                adoption.confirm(dict(body), AccessScope(Principal(editor_id, DEFAULT)))
            self.assertEqual(denied.exception.status_code, 403)
            self.assertEqual(denied.exception.code, 'write_denied')
            self.assert_detached(denied.exception)
            rendered = repr(denied.exception) + '\n' + ''.join(
                traceback.format_exception(type(denied.exception), denied.exception, denied.exception.__traceback__)
            )
            for marker in forbidden:
                self.assertNotIn(marker, str(denied.exception))
                self.assertNotIn(marker, rendered)
            self.assertEqual(self.snapshot(), before)
            self.assertEqual(self.objects, objects_before)
            self.assertEqual(len(before['confirmations']), 1)
            target_note = [row for row in before['notes'] if str(row['id']) == target][0]
            self.assertEqual(target_note['rev'], 2)

    def test_replay_preupload_denies_lost_target_write_access_without_leak(self):
        editor_id, editor = self.add_editor()
        artifact = self.publish_artifact()
        target = self.create_target()
        forbidden = ('Synthetic Target', 'Original line')
        with self.enabled():
            digest = self.preview_digest(artifact['id'], target, 1, scope=editor)
            body = self.confirm_body(artifact['id'], target, digest, 1)
            first = adoption.confirm(body, editor)
            self.assertEqual(first['revision'], 2)
            self.assertEqual(adoption.confirm(dict(body), editor), first)
            with self.db() as c:
                c.execute(
                    "UPDATE workspace_members SET role='viewer' WHERE workspace_id=%s AND user_id=%s",
                    (DEFAULT, editor_id),
                )
            before = self.snapshot()
            objects_before = dict(self.objects)
            with self.assertRaises(AdoptionPolicyError) as denied:
                adoption.confirm(dict(body), AccessScope(Principal(editor_id, DEFAULT)))
            self.assertEqual(denied.exception.status_code, 403)
            self.assertEqual(denied.exception.code, 'write_denied')
            self.assert_detached(denied.exception)
            rendered = repr(denied.exception) + '\n' + ''.join(
                traceback.format_exception(type(denied.exception), denied.exception, denied.exception.__traceback__)
            )
            for marker in forbidden:
                self.assertNotIn(marker, str(denied.exception))
                self.assertNotIn(marker, rendered)
            self.assertEqual(self.snapshot(), before)
            self.assertEqual(self.objects, objects_before)
            self.assertEqual(len(before['confirmations']), 1)
            target_note = [row for row in before['notes'] if str(row['id']) == target][0]
            self.assertEqual(target_note['rev'], 2)

    def _run_postupload_replay_race(self, deny_kind):
        editor_id, editor = self.add_editor()
        secret_title = 'RESTRICTED POST-UPLOAD RACE SOURCE'
        secret_marker = 'POST-UPLOAD-RACE-SECRET-9911'
        secret_source = None
        forbidden = []
        if deny_kind == 'source':
            secret_source = store.save(secret_title, '# Secret\n' + secret_marker + '\n', scope=self.scope)
            with self.db() as c:
                c.execute('UPDATE notes SET restricted=true WHERE id=%s', (secret_source,))
                c.execute("INSERT INTO note_grants VALUES(%s,'user',%s)", (secret_source, editor_id))
            forbidden = [secret_title, secret_marker, secret_source]
        artifact = self.publish_artifact([secret_source] if secret_source else [self.nid])
        target = self.create_target()
        forbidden.append('Synthetic Target')
        with self.enabled():
            digest = self.preview_digest(artifact['id'], target, 1, scope=editor)
            body = self.confirm_body(artifact['id'], target, digest, 1)
            baseline_objects = set(self.objects)
            baseline_versions = len(self.snapshot()['versions'])
            first_uploaded = threading.Event()
            release_first = threading.Event()
            lock = threading.Lock()
            calls = {'count': 0}
            original_upload = adoption.upload_note_object

            def racing_upload(*args, **kwargs):
                with lock:
                    calls['count'] += 1
                    index = calls['count']
                uploaded = original_upload(*args, **kwargs)
                if index == 1:
                    first_uploaded.set()
                    if not release_first.wait(10):
                        raise AssertionError('post-upload race release timed out')
                return uploaded

            first_result = []
            first_errors = []
            second_result = []
            second_errors = []

            def submit(result_list, error_list):
                try:
                    result_list.append(adoption.confirm(dict(body), AccessScope(Principal(editor_id, DEFAULT))))
                except BaseException as error:
                    error_list.append(error)

            with patch.object(adoption, 'upload_note_object', side_effect=racing_upload):
                first_thread = threading.Thread(target=submit, args=(first_result, first_errors))
                first_thread.start()
                self.assertTrue(first_uploaded.wait(10), 'first confirmation never reached upload')
                second_thread = threading.Thread(target=submit, args=(second_result, second_errors))
                second_thread.start()
                second_thread.join(15)
                self.assertFalse(second_thread.is_alive())
                self.assertEqual(second_errors, [])
                self.assertEqual(len(second_result), 1)
                self.assertEqual(second_result[0]['revision'], 2)
                with self.db() as c:
                    if deny_kind == 'source':
                        c.execute(
                            "DELETE FROM note_grants WHERE note_id=%s AND subject_kind='user' AND subject_id=%s",
                            (secret_source, editor_id),
                        )
                    else:
                        c.execute(
                            "UPDATE workspace_members SET role='viewer' WHERE workspace_id=%s AND user_id=%s",
                            (DEFAULT, editor_id),
                        )
                release_first.set()
                first_thread.join(15)
                self.assertFalse(first_thread.is_alive())
        self.assertEqual(first_result, [])
        self.assertEqual(len(first_errors), 1)
        error = first_errors[0]
        self.assertIsInstance(error, AdoptionPolicyError)
        self.assertEqual(error.status_code, 403)
        self.assertEqual(error.code, 'write_denied')
        self.assert_detached(error)
        rendered = repr(error) + '\n' + ''.join(
            traceback.format_exception(type(error), error, error.__traceback__)
        )
        for marker in forbidden:
            self.assertNotIn(marker, str(error))
            self.assertNotIn(marker, rendered)
        after = self.snapshot()
        self.assertEqual(len(after['confirmations']), 1)
        self.assertEqual(after['confirmations'][0]['result'], second_result[0])
        target_note = [row for row in after['notes'] if str(row['id']) == target][0]
        self.assertEqual(target_note['rev'], 2)
        target_versions = [row for row in after['versions'] if str(row['note_id']) == target]
        self.assertEqual(len(target_versions), 2)
        self.assertEqual(len(after['versions']), baseline_versions + 1)
        self.assertEqual(
            set(self.objects) - baseline_objects,
            {target_versions[-1]['object_key']},
        )

    def test_replay_postupload_race_denies_lost_source_access_single_mutation(self):
        self._run_postupload_replay_race('source')

    def test_replay_postupload_race_denies_lost_target_write_single_mutation(self):
        self._run_postupload_replay_race('target')

    def test_upload_runs_outside_policy_lock(self):
        artifact = self.publish_artifact()
        target = self.create_target()
        original_upload = adoption.upload_note_object
        with self.enabled():
            digest = self.preview_digest(artifact['id'], target, 1)
            body = self.confirm_body(artifact['id'], target, digest, 1)

            def checked_upload(*args, **kwargs):
                with self.db() as c:
                    c.execute("SET LOCAL lock_timeout='250ms'")
                    c.execute('SELECT pg_advisory_xact_lock(%s)', (POLICY_LOCK,))
                return original_upload(*args, **kwargs)

            with patch.object(adoption, 'upload_note_object', side_effect=checked_upload):
                result = adoption.confirm(body, self.scope)
        self.assertEqual(result['revision'], 2)



class KnowledgeAdoptionMigration38(_AdoptionFixture):
    def _insert_legacy(self, c, target, artifact_id, digest='d' * 64):
        c.execute(
            '''INSERT INTO knowledge_adoption_confirmations(
                 workspace_id,user_id,target_note_id,derived_artifact_id,
                 derived_artifact_version,confirmation_digest,expected_revision,
                 mode,request_sha256,status,result,committed_revision)
               VALUES(%s,%s,%s,%s,1,%s,1,'append',%s,'committed',%s::jsonb,2)''',
            (DEFAULT, OWNER, target, artifact_id, digest, 'e' * 64, '{"status":"committed"}'),
        )

    def test_migration_38_fresh_upgrade_from_37_legacy_pair_and_idempotent_repeat(self):
        artifact = self.publish_artifact()
        target = self.create_target()
        legacy_digest = 'd' * 64
        with self.db() as c:
            self.assertEqual(
                c.execute(
                    'SELECT count(*) AS n FROM schema_migrations WHERE version=38'
                ).fetchone()['n'],
                1,
            )
            columns = {
                row['column_name']
                for row in c.execute(
                    '''SELECT column_name FROM information_schema.columns
                       WHERE table_schema=%s AND table_name='knowledge_adoption_confirmations' ''',
                    (self.schema,),
                ).fetchall()
            }
            self.assertTrue({
                'declassification_confirmed',
                'audience_diff_digest',
                'audience_snapshot',
            } <= columns)
        # Simulate a migration-37 database retaining a legacy receipt.
        with self.db() as c:
            c.execute('DELETE FROM schema_migrations WHERE version=38')
            c.execute(
                'ALTER TABLE knowledge_adoption_confirmations '
                'DROP CONSTRAINT IF EXISTS knowledge_adoption_confirmations_audience_pair_check'
            )
            c.execute(
                'ALTER TABLE knowledge_adoption_confirmations '
                'DROP CONSTRAINT IF EXISTS knowledge_adoption_confirmations_declassification_check'
            )
            c.execute(
                'ALTER TABLE knowledge_adoption_confirmations '
                'DROP COLUMN IF EXISTS declassification_confirmed, '
                'DROP COLUMN IF EXISTS audience_diff_digest, '
                'DROP COLUMN IF EXISTS audience_snapshot'
            )
            self._insert_legacy(c, target, artifact['id'], legacy_digest)
        with self.db() as c:
            migrate(c)
            migrate(c)
        with self.db() as c:
            self.assertEqual(
                c.execute(
                    'SELECT count(*) AS n FROM schema_migrations WHERE version=38'
                ).fetchone()['n'],
                1,
            )
            row = c.execute(
                'SELECT * FROM knowledge_adoption_confirmations WHERE target_note_id=%s',
                (target,),
            ).fetchone()
            self.assertIsNotNone(row)
            self.assertFalse(row['declassification_confirmed'])
            self.assertIsNone(row['audience_diff_digest'])
            self.assertIsNone(row['audience_snapshot'])
        # Repeat DDL while the marker is absent remains idempotent.
        with self.db() as c:
            c.execute('DELETE FROM schema_migrations WHERE version=38')
        with self.db() as c:
            migrate(c)
            migrate(c)
        with self.db() as c:
            self.assertEqual(
                c.execute(
                    'SELECT count(*) AS n FROM schema_migrations WHERE version=38'
                ).fetchone()['n'],
                1,
            )
            row = c.execute(
                'SELECT * FROM knowledge_adoption_confirmations WHERE target_note_id=%s',
                (target,),
            ).fetchone()
            self.assertFalse(row['declassification_confirmed'])
            self.assertIsNone(row['audience_diff_digest'])
            self.assertIsNone(row['audience_snapshot'])
        # Database constraints reject unpaired new receipts or mismatched bits.
        base_columns = (
            'workspace_id,user_id,target_note_id,derived_artifact_id,'
            'derived_artifact_version,confirmation_digest,expected_revision,'
            'mode,request_sha256,status,result,committed_revision,'
            'declassification_confirmed,audience_diff_digest,audience_snapshot'
        )
        bad_pair = (
            f'''INSERT INTO knowledge_adoption_confirmations({base_columns})
                VALUES(%s,%s,%s,%s,1,%s,1,'append',%s,'committed','{{}}'::jsonb,2,
                  false,%s,NULL)''',
            (DEFAULT, OWNER, target, artifact['id'], '1' * 64, 'e' * 64, 'a' * 64),
        )
        with self.assertRaises(CheckViolation):
            with self.db() as c:
                c.execute(*bad_pair)
        bad_bits_false = (
            f'''INSERT INTO knowledge_adoption_confirmations({base_columns})
                VALUES(%s,%s,%s,%s,1,%s,1,'append',%s,'committed','{{}}'::jsonb,2,
                  false,%s,%s::jsonb)''',
            (
                DEFAULT, OWNER, target, artifact['id'], '2' * 64, 'e' * 64,
                'b' * 64, '{"declassification_required":true}',
            ),
        )
        with self.assertRaises(CheckViolation):
            with self.db() as c:
                c.execute(*bad_bits_false)
        bad_bits_true = (
            f'''INSERT INTO knowledge_adoption_confirmations({base_columns})
                VALUES(%s,%s,%s,%s,1,%s,1,'append',%s,'committed','{{}}'::jsonb,2,
                  true,%s,%s::jsonb)''',
            (
                DEFAULT, OWNER, target, artifact['id'], '3' * 64, 'e' * 64,
                'c' * 64, '{"declassification_required":false}',
            ),
        )
        with self.assertRaises(CheckViolation):
            with self.db() as c:
                c.execute(*bad_bits_true)
        # Legacy NULL-pair receipts fail closed on replay and never mutate.
        with self.enabled():
            before = self.snapshot()
            objects_before = dict(self.objects)
            body = self.confirm_body(
                artifact['id'], target, legacy_digest, 1,
                audience_diff_digest='f' * 64,
                declassification_confirmed=False,
            )
            with self.assertRaises(AdoptionPolicyError) as caught:
                adoption.confirm(body, self.scope)
            self.assertEqual(caught.exception.status_code, 409)
            self.assertEqual(caught.exception.code, 'precondition_stale')
            self.assert_detached(caught.exception)
            self.assertEqual(self.snapshot(), before)
            self.assertEqual(self.objects, objects_before)
            rows = self.snapshot()['confirmations']
            self.assertEqual(len(rows), 1)
            self.assertIsNone(rows[0]['audience_diff_digest'])
            self.assertIsNone(rows[0]['audience_snapshot'])


class KnowledgeAdoptionAudience(_AdoptionFixture):
    def test_same_unrestricted_target_is_not_declassification(self):
        artifact = self.publish_artifact()
        target = self.create_target()
        with self.enabled():
            proposal = self.preview_proposal(artifact['id'], target, 1)
            self.assertFalse(proposal['sharing_policy_gate_pending'])
            self.assertFalse(proposal['declassification_required'])
            self.assertEqual(proposal['audience_diff'], {
                'source_common_readers': 1,
                'target_readers': 1,
                'added_readers': 0,
                'added_editors': 0,
                'added_link_scopes': [],
                'public_read': False,
            })
            result = adoption.confirm(
                self.confirm_body(artifact['id'], target, proposal['confirmation_digest'], 1),
                self.scope,
            )
            self.assertEqual(result['revision'], 2)
            self.assertFalse(result['declassification_required'])

    def test_direct_share_broader_unchecked_409_then_checked_persists_audit(self):
        outsider = self.add_user(
            role=None,
            username='outsider-direct@example.invalid',
            display_name='Outsider Direct',
        )
        artifact = self.publish_artifact()
        target = self.create_target()
        self.share_note(target, outsider, 'viewer')
        with self.enabled():
            proposal = self.preview_proposal(artifact['id'], target, 1)
            self.assertTrue(proposal['declassification_required'])
            self.assertEqual(proposal['audience_diff'], {
                'source_common_readers': 1,
                'target_readers': 2,
                'added_readers': 1,
                'added_editors': 0,
                'added_link_scopes': [],
                'public_read': False,
            })
            before = self.snapshot()
            objects_before = dict(self.objects)
            denied = self.confirm_body(
                artifact['id'], target, proposal['confirmation_digest'], 1,
                audience_diff_digest=proposal['audience_diff_digest'],
                declassification_confirmed=False,
            )
            with self.assertRaises(AdoptionPolicyError) as caught:
                adoption.confirm(denied, self.scope)
            self.assertEqual(caught.exception.status_code, 409)
            self.assertEqual(caught.exception.code, 'human_confirmation_required')
            self.assert_detached(caught.exception)
            self.assertEqual(self.snapshot(), before)
            self.assertEqual(self.objects, objects_before)
            accepted = dict(denied, declassification_confirmed=True)
            result = adoption.confirm(accepted, self.scope)
            self.assertEqual(result['revision'], 2)
            self.assertTrue(result['declassification_required'])
            self.assertTrue(result['declassification_confirmed'])
            self.assertEqual(result['audience_diff_digest'], proposal['audience_diff_digest'])
        with self.db() as c:
            rows = c.execute('SELECT * FROM knowledge_adoption_confirmations').fetchall()
            self.assertEqual(len(rows), 1)
            receipt = rows[0]
            self.assertTrue(receipt['declassification_confirmed'])
            self.assertEqual(receipt['audience_diff_digest'], proposal['audience_diff_digest'])
            snapshot = receipt['audience_snapshot']
            self.assertEqual(snapshot['added_reader_ids'], [outsider])
            self.assertEqual(snapshot['added_channels'], [])
            self.assertEqual(snapshot['source_note_ids'], [self.nid])
            self.assertTrue(snapshot['declassification_required'])

    def test_role_widening_without_new_readers_requires_confirmation(self):
        viewer = self.add_user(role='viewer', username='role-viewer@example.invalid')
        artifact = self.publish_artifact()
        target = self.create_target()
        self.share_note(target, viewer, 'editor')
        with self.enabled():
            proposal = self.preview_proposal(artifact['id'], target, 1)
            self.assertTrue(proposal['declassification_required'])
            self.assertEqual(proposal['audience_diff'], {
                'source_common_readers': 2,
                'target_readers': 2,
                'added_readers': 0,
                'added_editors': 1,
                'added_link_scopes': [],
                'public_read': False,
            })
            body = self.confirm_body(
                artifact['id'], target, proposal['confirmation_digest'], 1,
                audience_diff_digest=proposal['audience_diff_digest'],
                declassification_confirmed=False,
            )
            with self.assertRaises(AdoptionPolicyError) as caught:
                adoption.confirm(body, self.scope)
            self.assertEqual(caught.exception.status_code, 409)
            result = adoption.confirm(dict(body, declassification_confirmed=True), self.scope)
            self.assertEqual(result['revision'], 2)
            self.assertTrue(result['declassification_required'])

    def test_parent_restriction_and_group_narrower_target_do_not_widen(self):
        editor = self.add_user(role='editor', username='narrow-editor@example.invalid')
        self.add_user(role='viewer', username='narrow-viewer@example.invalid')
        artifact = self.publish_artifact()
        parent = store.save('Restricted Parent', '# Parent', scope=self.scope)
        self.restrict_note(parent)
        group = self.add_group([editor], name='Parent access')
        self.grant_note(parent, 'group', group)
        target = store.save(
            'Narrow Target', '# Narrow target', scope=self.scope, parent_id=parent,
        )
        with self.enabled():
            proposal = self.preview_proposal(artifact['id'], target, 1)
            self.assertFalse(proposal['declassification_required'])
            self.assertEqual(proposal['audience_diff'], {
                'source_common_readers': 3,
                'target_readers': 2,
                'added_readers': 0,
                'added_editors': 0,
                'added_link_scopes': [],
                'public_read': False,
            })
            result = adoption.confirm(
                self.confirm_body(
                    artifact['id'], target, proposal['confirmation_digest'], 1,
                    audience_diff_digest=proposal['audience_diff_digest'],
                    declassification_confirmed=False,
                ),
                self.scope,
            )
            self.assertEqual(result['revision'], 2)
            self.assertFalse(result['declassification_required'])

    def test_group_broader_target_adds_reader(self):
        editor = self.add_user(role='editor', username='group-editor@example.invalid')
        self.add_user(role='viewer', username='group-viewer@example.invalid')
        group = self.add_group([editor], name='Source group')
        self.restrict_note(self.nid)
        self.grant_note(self.nid, 'group', group)
        artifact = self.publish_artifact()
        target = self.create_target()
        with self.enabled():
            proposal = self.preview_proposal(artifact['id'], target, 1)
            self.assertTrue(proposal['declassification_required'])
            self.assertEqual(proposal['audience_diff'], {
                'source_common_readers': 2,
                'target_readers': 3,
                'added_readers': 1,
                'added_editors': 0,
                'added_link_scopes': [],
                'public_read': False,
            })
            body = self.confirm_body(
                artifact['id'], target, proposal['confirmation_digest'], 1,
                audience_diff_digest=proposal['audience_diff_digest'],
                declassification_confirmed=False,
            )
            with self.assertRaises(AdoptionPolicyError) as caught:
                adoption.confirm(body, self.scope)
            self.assertEqual(caught.exception.status_code, 409)
            result = adoption.confirm(dict(body, declassification_confirmed=True), self.scope)
            self.assertEqual(result['revision'], 2)

    def test_workspace_public_link_common_and_restricted_source_added_channel(self):
        self.add_share_link(
            scope_type='workspace', access_mode='public_read', role='viewer', expires_days=30,
        )
        artifact = self.publish_artifact()
        target = self.create_target()
        with self.enabled():
            proposal = self.preview_proposal(artifact['id'], target, 1)
            self.assertFalse(proposal['declassification_required'])
            self.assertEqual(proposal['audience_diff'], {
                'source_common_readers': 1,
                'target_readers': 1,
                'added_readers': 0,
                'added_editors': 0,
                'added_link_scopes': [],
                'public_read': True,
            })
            adoption.confirm(
                self.confirm_body(
                    artifact['id'], target, proposal['confirmation_digest'], 1,
                    audience_diff_digest=proposal['audience_diff_digest'],
                    declassification_confirmed=False,
                ),
                self.scope,
            )

    def test_restricted_source_workspace_public_link_exposes_target_channel_only(self):
        self.restrict_note(self.nid)
        self.add_share_link(
            scope_type='workspace', access_mode='public_read', role='viewer', expires_days=30,
        )
        artifact = self.publish_artifact()
        target = self.create_target()
        with self.enabled():
            proposal = self.preview_proposal(artifact['id'], target, 1)
            self.assertTrue(proposal['declassification_required'])
            self.assertEqual(proposal['audience_diff']['added_readers'], 0)
            self.assertEqual(proposal['audience_diff']['added_editors'], 0)
            self.assertTrue(proposal['audience_diff']['public_read'])
            self.assertEqual(len(proposal['audience_diff']['added_link_scopes']), 1)
            label = proposal['audience_diff']['added_link_scopes'][0]
            self.assertEqual(label['kind'], 'share_link')
            self.assertEqual(label['scope_type'], 'workspace')
            self.assertEqual(label['access_mode'], 'public_read')
            self.assertEqual(label['role'], 'viewer')
            body = self.confirm_body(
                artifact['id'], target, proposal['confirmation_digest'], 1,
                audience_diff_digest=proposal['audience_diff_digest'],
                declassification_confirmed=False,
            )
            with self.assertRaises(AdoptionPolicyError) as caught:
                adoption.confirm(body, self.scope)
            self.assertEqual(caught.exception.status_code, 409)
            result = adoption.confirm(dict(body, declassification_confirmed=True), self.scope)
            self.assertEqual(result['revision'], 2)

    def test_different_bearer_links_and_expiry_boundary_are_added_channels(self):
        artifact = self.publish_artifact()
        target = self.create_target()
        source_link = self.add_share_link(
            scope_type='note', note_id=self.nid, access_mode='public_read',
            role='viewer', expires_days=5,
        )
        target_link = self.add_share_link(
            scope_type='note', note_id=target, access_mode='public_read',
            role='viewer', expires_days=10,
        )
        with self.enabled():
            first = self.preview_proposal(artifact['id'], target, 1)
            self.assertTrue(first['declassification_required'])
            self.assertEqual(first['audience_diff']['added_readers'], 0)
            self.assertEqual(first['audience_diff']['added_editors'], 0)
            self.assertEqual(len(first['audience_diff']['added_link_scopes']), 1)
            first_label = first['audience_diff']['added_link_scopes'][0]
            self.assertEqual(first_label['scope_type'], 'note')
            self.assertEqual(first_label['access_mode'], 'public_read')
            self.assertIsNotNone(first_label['expires'])
            rendered = json.dumps(first['audience_diff'], sort_keys=True)
            self.assertNotIn(source_link['token'], rendered)
            self.assertNotIn(target_link['token'], rendered)
            self.assertNotIn(target_link['id'], rendered)
            self.set_link_expiry(target_link['id'], 60)
            second = self.preview_proposal(artifact['id'], target, 1)
            self.assertNotEqual(first['audience_diff_digest'], second['audience_diff_digest'])
            second_label = second['audience_diff']['added_link_scopes'][0]
            self.assertNotEqual(first_label['expires'], second_label['expires'])
            # Old preview cannot confirm after expiry boundary moves.
            stale_body = self.confirm_body(
                artifact['id'], target, first['confirmation_digest'], 1,
                audience_diff_digest=first['audience_diff_digest'],
                declassification_confirmed=True,
            )
            with self.assertRaises(AdoptionPolicyError) as caught:
                adoption.confirm(stale_body, self.scope)
            self.assertEqual(caught.exception.status_code, 409)

    def test_note_invite_exposes_channel_until_redeemed(self):
        artifact = self.publish_artifact()
        target = self.create_target()
        self.add_share_link(
            scope_type='note', note_id=target, access_mode='invite', role='editor',
            expires_days=14,
        )
        with self.enabled():
            proposal = self.preview_proposal(artifact['id'], target, 1)
            self.assertTrue(proposal['declassification_required'])
            self.assertFalse(proposal['audience_diff']['public_read'])
            self.assertEqual(len(proposal['audience_diff']['added_link_scopes']), 1)
            label = proposal['audience_diff']['added_link_scopes'][0]
            self.assertEqual(label['kind'], 'share_link')
            self.assertEqual(label['scope_type'], 'note')
            self.assertEqual(label['access_mode'], 'invite')
            self.assertEqual(label['role'], 'editor')
            self.assertIsNotNone(label['expires'])
            body = self.confirm_body(
                artifact['id'], target, proposal['confirmation_digest'], 1,
                audience_diff_digest=proposal['audience_diff_digest'],
                declassification_confirmed=False,
            )
            with self.assertRaises(AdoptionPolicyError) as caught:
                adoption.confirm(body, self.scope)
            self.assertEqual(caught.exception.status_code, 409)
            adoption.confirm(dict(body, declassification_confirmed=True), self.scope)
            # Redemption turns the invite into a direct human share on recompute.
            redeemed = self.add_user(role='viewer', username='redeemed-invite@example.invalid')
            self.share_note(target, redeemed, 'editor')
            renewed = self.preview_proposal(artifact['id'], target, 2)
            self.assertTrue(renewed['declassification_required'])
            self.assertEqual(renewed['audience_diff']['added_readers'], 0)
            self.assertEqual(renewed['audience_diff']['added_editors'], 1)

    def test_mcp_delegation_channel_and_issuer_bound(self):
        viewer = self.add_user(role='viewer', username='mcp-issuer-viewer@example.invalid')
        artifact = self.publish_artifact()
        target = self.create_target()
        token = self.add_mcp_token(
            viewer, note_ids=[target], scopes=('read',), scope_type='notes', expires_hours=2,
        )
        with self.enabled():
            proposal = self.preview_proposal(artifact['id'], target, 1)
            self.assertTrue(proposal['declassification_required'])
            self.assertEqual(proposal['audience_diff']['added_readers'], 0)
            self.assertEqual(proposal['audience_diff']['added_editors'], 0)
            self.assertEqual(len(proposal['audience_diff']['added_link_scopes']), 1)
            label = proposal['audience_diff']['added_link_scopes'][0]
            self.assertEqual(label['kind'], 'mcp_delegation')
            self.assertEqual(label['scope_type'], 'notes')
            self.assertEqual(label['role'], 'viewer')
            self.assertIsNotNone(label['expires'])
            rendered = json.dumps(proposal, sort_keys=True)
            self.assertNotIn(token['token'], rendered)
            self.assertNotIn(token['token_hash'], rendered)
            self.assertNotIn(token['id'], rendered)
            body = self.confirm_body(
                artifact['id'], target, proposal['confirmation_digest'], 1,
                audience_diff_digest=proposal['audience_diff_digest'],
                declassification_confirmed=False,
            )
            with self.assertRaises(AdoptionPolicyError) as caught:
                adoption.confirm(body, self.scope)
            self.assertEqual(caught.exception.status_code, 409)
            adoption.confirm(dict(body, declassification_confirmed=True), self.scope)

    def test_mcp_delegation_bounded_by_live_issuer_access(self):
        editor = self.add_user(role='editor', username='bounded-editor@example.invalid')
        viewer = self.add_user(role='viewer', username='bounded-viewer@example.invalid')
        self.restrict_note(self.nid)
        self.grant_note(self.nid, 'user', editor)
        artifact = self.publish_artifact()
        target = store.save('Bounded Target', '# Bounded', scope=self.scope)
        self.restrict_note(target)
        self.grant_note(target, 'user', editor)
        # Viewer issuer cannot read either restricted note, so its tokens cover none.
        self.add_mcp_token(
            viewer, note_ids=[target], scopes=('read',), scope_type='notes', expires_hours=2,
        )
        self.add_mcp_token(
            viewer, scopes=('read',), scope_type='workspace', expires_hours=2,
        )
        with self.enabled():
            proposal = self.preview_proposal(artifact['id'], target, 1)
            self.assertFalse(proposal['declassification_required'])
            self.assertEqual(proposal['audience_diff']['added_link_scopes'], [])
            # Editor issuer can read both restricted notes; a workspace token covers both.
            self.add_mcp_token(
                editor, scopes=('read',), scope_type='workspace', expires_hours=2,
            )
            common = self.preview_proposal(artifact['id'], target, 1)
            self.assertFalse(common['declassification_required'])
            self.assertEqual(common['audience_diff']['added_link_scopes'], [])

    def test_mixed_indirect_transitive_sources_intersection(self):
        editor_id = self.add_user(role='editor', username='mixed-editor@example.invalid')
        viewer_id = self.add_user(role='viewer', username='mixed-viewer@example.invalid')
        editor = AccessScope(Principal(editor_id, DEFAULT))
        leaf_a = store.save('Mixed Leaf A', '# Leaf A\nA', scope=self.scope)
        leaf_b = store.save('Mixed Leaf B', '# Leaf B\nB', scope=self.scope)
        self.restrict_note(leaf_a)
        self.grant_note(leaf_a, 'user', editor_id)
        self.restrict_note(leaf_b)
        group = self.add_group([editor_id, viewer_id], name='Mixed Group')
        self.grant_note(leaf_b, 'group', group)
        base = self.publish_artifact([leaf_a, leaf_b])
        middle = artifacts.publish(
            {
                'request_id': str(uuid.uuid4()),
                'artifact_id': None,
                'expected_version': 0,
                'kind': 'summary',
                'sources': [],
                'dependencies': [{'artifact_id': base['id'], 'version': 1}],
            },
            self.scope,
        )
        root = artifacts.publish(
            {
                'request_id': str(uuid.uuid4()),
                'artifact_id': None,
                'expected_version': 0,
                'kind': 'summary',
                'sources': [],
                'dependencies': [{'artifact_id': middle['id'], 'version': 1}],
            },
            self.scope,
        )
        target = self.create_target()
        with self.enabled():
            proposal = self.preview_proposal(root['id'], target, 1, scope=editor)
            self.assertTrue(proposal['declassification_required'])
            self.assertEqual(proposal['audience_diff'], {
                'source_common_readers': 2,
                'target_readers': 3,
                'added_readers': 1,
                'added_editors': 0,
                'added_link_scopes': [],
                'public_read': False,
            })
            body = self.confirm_body(
                root['id'], target, proposal['confirmation_digest'], 1,
                audience_diff_digest=proposal['audience_diff_digest'],
                declassification_confirmed=False,
            )
            with self.assertRaises(AdoptionPolicyError) as caught:
                adoption.confirm(body, editor)
            self.assertEqual(caught.exception.status_code, 409)
            result = adoption.confirm(dict(body, declassification_confirmed=True), editor)
            self.assertEqual(result['revision'], 2)
        with self.db() as c:
            snapshot = c.execute(
                'SELECT audience_snapshot FROM knowledge_adoption_confirmations'
            ).fetchone()['audience_snapshot']
            self.assertEqual(snapshot['source_note_ids'], sorted([leaf_a, leaf_b]))
            self.assertEqual(snapshot['added_reader_ids'], [viewer_id])
            self.assertEqual([entry['note_id'] for entry in snapshot['sources']],
                             sorted([leaf_a, leaf_b]))

    def test_audience_diff_and_errors_never_leak_identities_or_tokens(self):
        outsider = self.add_user(
            role=None,
            username='leak-outsider@example.invalid',
            display_name='LEAK DISPLAY MARKER',
        )
        editor = self.add_user(
            role='editor', username='leak-editor@example.invalid',
            display_name='LEAK EDITOR DISPLAY',
        )
        group = self.add_group([editor], name='LEAK GROUP NAME')
        artifact = self.publish_artifact()
        target = self.create_target()
        self.restrict_note(target)
        self.grant_note(target, 'group', group)
        self.share_note(target, outsider, 'editor')
        link = self.add_share_link(
            scope_type='note', note_id=target, access_mode='public_read',
            role='viewer', expires_days=5,
        )
        token = self.add_mcp_token(
            OWNER, note_ids=[target], scopes=('read',), scope_type='notes', expires_hours=2,
        )
        identity_markers = [
            outsider, editor, group,
            'leak-outsider@example.invalid', 'LEAK DISPLAY MARKER',
            'leak-editor@example.invalid', 'LEAK EDITOR DISPLAY', 'LEAK GROUP NAME',
            link['token'], link['id'],
            token['token'], token['token_hash'], token['id'],
        ]
        secret_markers = [
            'leak-outsider@example.invalid', 'LEAK DISPLAY MARKER',
            'leak-editor@example.invalid', 'LEAK EDITOR DISPLAY', 'LEAK GROUP NAME',
            link['token'], token['token'], token['token_hash'],
        ]
        with self.enabled():
            proposal = self.preview_proposal(artifact['id'], target, 1)
            rendered_summary = json.dumps(proposal['audience_diff'], sort_keys=True)
            rendered_proposal = json.dumps(proposal, sort_keys=True)
            for marker in identity_markers:
                self.assertNotIn(marker, rendered_summary)
                self.assertNotIn(marker, rendered_proposal)
            body = self.confirm_body(
                artifact['id'], target, proposal['confirmation_digest'], 1,
                audience_diff_digest=proposal['audience_diff_digest'],
                declassification_confirmed=False,
            )
            with self.assertRaises(AdoptionPolicyError) as caught:
                adoption.confirm(body, self.scope)
            rendered_error = repr(caught.exception) + '\n' + ''.join(
                traceback.format_exception(
                    type(caught.exception), caught.exception, caught.exception.__traceback__,
                )
            )
            for marker in identity_markers:
                self.assertNotIn(marker, rendered_error)
            result = adoption.confirm(dict(body, declassification_confirmed=True), self.scope)
            rendered_result = json.dumps(result, sort_keys=True)
            for marker in identity_markers:
                self.assertNotIn(marker, rendered_result)
        with self.db() as c:
            snapshot = c.execute(
                'SELECT audience_snapshot FROM knowledge_adoption_confirmations'
            ).fetchone()['audience_snapshot']
            rendered_snapshot = json.dumps(snapshot, sort_keys=True)
            for marker in secret_markers:
                self.assertNotIn(marker, rendered_snapshot)


class KnowledgeAdoptionSafety(_AdoptionFixture):
    def test_post_preview_audience_widening_returns_409_zero_write(self):
        outsider = self.add_user(role=None, username='late-share@example.invalid')
        artifact = self.publish_artifact()
        target = self.create_target()
        with self.enabled():
            proposal = self.preview_proposal(artifact['id'], target, 1)
            self.assertFalse(proposal['declassification_required'])
            body = self.confirm_body(
                artifact['id'], target, proposal['confirmation_digest'], 1,
                audience_diff_digest=proposal['audience_diff_digest'],
                declassification_confirmed=False,
            )
            self.share_note(target, outsider, 'viewer')
            before = self.snapshot()
            objects_before = dict(self.objects)
            with self.assertRaises(AdoptionPolicyError) as caught:
                adoption.confirm(body, self.scope)
            self.assertEqual(caught.exception.status_code, 409)
            self.assertEqual(caught.exception.code, 'confirmation_digest_mismatch')
            self.assert_detached(caught.exception)
            self.assertEqual(self.snapshot(), before)
            self.assertEqual(self.objects, objects_before)

    def test_mid_upload_audience_widening_409_cleans_staged_object(self):
        outsider = self.add_user(role=None, username='mid-share@example.invalid')
        artifact = self.publish_artifact()
        target = self.create_target()
        with self.enabled():
            proposal = self.preview_proposal(artifact['id'], target, 1)
            self.assertFalse(proposal['declassification_required'])
            body = self.confirm_body(
                artifact['id'], target, proposal['confirmation_digest'], 1,
                audience_diff_digest=proposal['audience_diff_digest'],
                declassification_confirmed=False,
            )
            baseline_snapshot = self.snapshot()
            baseline_objects = dict(self.objects)
            uploaded = threading.Event()
            release = threading.Event()
            lock = threading.Lock()
            calls = {'count': 0}
            original_upload = adoption.upload_note_object
            results = []
            errors = []

            def racing_upload(*args, **kwargs):
                with lock:
                    calls['count'] += 1
                    index = calls['count']
                uploaded_value = original_upload(*args, **kwargs)
                if index == 1:
                    uploaded.set()
                    if not release.wait(10):
                        raise AssertionError('mid-upload wide release timed out')
                return uploaded_value

            def submit():
                try:
                    results.append(
                        adoption.confirm(dict(body), AccessScope(Principal(OWNER, DEFAULT)))
                    )
                except BaseException as error:
                    errors.append(error)

            with patch.object(adoption, 'upload_note_object', side_effect=racing_upload):
                thread = threading.Thread(target=submit)
                thread.start()
                self.assertTrue(uploaded.wait(10), 'confirmation never staged upload')
                self.share_note(target, outsider, 'viewer')
                release.set()
                thread.join(15)
            self.assertFalse(thread.is_alive())
            self.assertEqual(results, [])
            self.assertEqual(len(errors), 1)
            error = errors[0]
            self.assertIsInstance(error, AdoptionPolicyError)
            self.assertEqual(error.status_code, 409)
            self.assertEqual(error.code, 'confirmation_digest_mismatch')
            self.assert_detached(error)
            self.assertEqual(self.snapshot(), baseline_snapshot)
            self.assertEqual(self.objects, baseline_objects)

    def test_mid_upload_declassification_narrowing_409_cleans_staged_object(self):
        outsider = self.add_user(role=None, username='mid-narrow@example.invalid')
        artifact = self.publish_artifact()
        target = self.create_target()
        self.share_note(target, outsider, 'viewer')
        with self.enabled():
            proposal = self.preview_proposal(artifact['id'], target, 1)
            self.assertTrue(proposal['declassification_required'])
            body = self.confirm_body(
                artifact['id'], target, proposal['confirmation_digest'], 1,
                audience_diff_digest=proposal['audience_diff_digest'],
                declassification_confirmed=True,
            )
            baseline_snapshot = self.snapshot()
            baseline_objects = dict(self.objects)
            uploaded = threading.Event()
            release = threading.Event()
            lock = threading.Lock()
            calls = {'count': 0}
            original_upload = adoption.upload_note_object
            results = []
            errors = []

            def racing_upload(*args, **kwargs):
                with lock:
                    calls['count'] += 1
                    index = calls['count']
                uploaded_value = original_upload(*args, **kwargs)
                if index == 1:
                    uploaded.set()
                    if not release.wait(10):
                        raise AssertionError('mid-upload narrow release timed out')
                return uploaded_value

            def submit():
                try:
                    results.append(
                        adoption.confirm(dict(body), AccessScope(Principal(OWNER, DEFAULT)))
                    )
                except BaseException as error:
                    errors.append(error)

            with patch.object(adoption, 'upload_note_object', side_effect=racing_upload):
                thread = threading.Thread(target=submit)
                thread.start()
                self.assertTrue(uploaded.wait(10), 'confirmation never staged upload')
                with self.db() as c:
                    c.execute('DELETE FROM note_shares WHERE note_id=%s AND user_id=%s', (target, outsider))
                release.set()
                thread.join(15)
            self.assertFalse(thread.is_alive())
            self.assertEqual(results, [])
            self.assertEqual(len(errors), 1)
            error = errors[0]
            self.assertIsInstance(error, AdoptionPolicyError)
            self.assertEqual(error.status_code, 409)
            self.assertEqual(error.code, 'confirmation_digest_mismatch')
            self.assert_detached(error)
            self.assertEqual(self.snapshot(), baseline_snapshot)
            self.assertEqual(self.objects, baseline_objects)


class KnowledgeAdoptionHttp(_AdoptionFixture):
    def test_http_dual_flag_gate_404_before_body_or_db_and_active_routes(self):
        module = self.http_fixture()
        headers = self.create_session()
        artifact = self.publish_artifact()
        target = self.create_target()
        outsider = self.add_user(role=None, username='http-outsider@example.invalid')
        preview_body = self.preview_body(artifact['id'], target, 1)
        before = self.snapshot()
        objects_before = dict(self.objects)

        async def requests():
            transport = httpx.ASGITransport(app=module.app)
            async with httpx.AsyncClient(
                transport=transport, base_url='https://fixture.invalid', headers=headers,
            ) as client:
                for knowledge, derived in (
                    (None, None), ('1', None), (None, '1'), ('0', '1'),
                    ('1', '0'), ('true', '1'), ('1', ' true'), (' 1 ', '1'),
                    ('2', '1'), ('1', ''),
                ):
                    with self.flags(knowledge, derived):
                        with (
                            patch.object(module, 'db', side_effect=AssertionError('auth db touched')),
                            patch.object(access, 'db', side_effect=AssertionError('access db touched')),
                            patch.object(adoption, 'db', side_effect=AssertionError('adoption db touched')),
                        ):
                            for path in (
                                '/api/knowledge/adoptions/preview',
                                '/api/knowledge/adoptions/confirm',
                            ):
                                response = await client.post(
                                    path,
                                    content=b'{"broken json',
                                    headers={'Content-Type': 'application/json'},
                                )
                                self.assertEqual(response.status_code, 404)
                                self.assertEqual(response.json(), {'detail': 'Adoption unavailable'})
                                self.assertEqual(response.headers['cache-control'], 'no-store')
                                self.assertEqual(response.headers['x-content-type-options'], 'nosniff')
                                self.assertEqual(response.headers['referrer-policy'], 'no-referrer')
                                self.assertEqual(
                                    response.headers['strict-transport-security'],
                                    'max-age=31536000',
                                )
                                self.assertIn(
                                    "default-src 'self'",
                                    response.headers['content-security-policy'],
                                )
                                self.assertIn(
                                    'microphone=()',
                                    response.headers['permissions-policy'],
                                )
                with self.flags('1', '1'):
                    invalid = await client.post(
                        '/api/knowledge/adoptions/preview',
                        content=b'{"broken json',
                        headers={'Content-Type': 'application/json'},
                    )
                    self.assertEqual(invalid.status_code, 400)
                    self.assertEqual(invalid.json()['code'], 'invalid_adoption_request')
                    self.assertNotIn('broken', invalid.text)
                    duplicate = await client.post(
                        '/api/knowledge/adoptions/preview',
                        content=b'{"a":1,"a":2}',
                        headers={'Content-Type': 'application/json'},
                    )
                    self.assertEqual(duplicate.status_code, 400)
                    self.assertEqual(duplicate.json()['code'], 'invalid_adoption_request')
                    oversized = await client.post(
                        '/api/knowledge/adoptions/preview',
                        content=b'{"a":"' + b'x' * 70000 + b'"}',
                        headers={'Content-Type': 'application/json'},
                    )
                    self.assertEqual(oversized.status_code, 400)
                    self.assertEqual(oversized.json()['code'], 'invalid_adoption_request')
                    previewed = await client.post(
                        '/api/knowledge/adoptions/preview', json=preview_body,
                    )
                    self.assertEqual(previewed.status_code, 200)
                    proposal = previewed.json()['proposal']
                    self.assertFalse(proposal['sharing_policy_gate_pending'])
                    self.assertIn('audience_diff_digest', proposal)
                    self.assertIn('declassification_required', proposal)
                    self.assertIn('audience_diff', proposal)
                    self.share_note(target, outsider, 'viewer')
                    broad_preview = await client.post(
                        '/api/knowledge/adoptions/preview', json=preview_body,
                    )
                    self.assertEqual(broad_preview.status_code, 200)
                    broad = broad_preview.json()['proposal']
                    self.assertTrue(broad['declassification_required'])
                    confirm_body = {
                        **preview_body,
                        'confirmation_digest': broad['confirmation_digest'],
                        'audience_diff_digest': broad['audience_diff_digest'],
                        'human_confirmed': True,
                        'auto_apply': False,
                        'modify_manual_annotations': False,
                        'declassification_confirmed': False,
                    }
                    denied = await client.post(
                        '/api/knowledge/adoptions/confirm', json=confirm_body,
                    )
                    self.assertEqual(denied.status_code, 409)
                    self.assertEqual(denied.json()['code'], 'human_confirmation_required')
                    confirm_body['declassification_confirmed'] = True
                    accepted = await client.post(
                        '/api/knowledge/adoptions/confirm', json=confirm_body,
                    )
                    self.assertEqual(accepted.status_code, 200)
                    self.assertEqual(accepted.json()['revision'], 2)
                    replay = await client.post(
                        '/api/knowledge/adoptions/confirm', json=confirm_body,
                    )
                    self.assertEqual(replay.status_code, 200)
                    self.assertEqual(replay.json(), accepted.json())
                    forbidden = await client.post(
                        '/api/knowledge/adoptions/preview',
                        json=preview_body,
                        headers={'Origin': 'https://wrong.invalid'},
                    )
                    self.assertEqual(forbidden.status_code, 403)

        asyncio.run(requests())
        with self.db() as c:
            self.assertEqual(c.execute('SELECT count(*) AS n FROM knowledge_adoption_confirmations').fetchone()['n'], 1)
            self.assertEqual(c.execute('SELECT rev FROM notes WHERE id=%s', (target,)).fetchone()['rev'], 2)
        self.assertNotEqual(self.snapshot(), before)
        self.assertNotEqual(self.objects, objects_before)



class KnowledgeAdoptionReviewRound1(_AdoptionFixture):
    def test_content_bearing_search_and_backlinks_mcp_tokens_are_channels(self):
        artifact = self.publish_artifact()
        target = self.create_target()
        search_token = self.add_mcp_token(
            OWNER, note_ids=[target], scopes=('search',), scope_type='notes', expires_hours=2,
        )
        links_token = self.add_mcp_token(
            OWNER, note_ids=[target], scopes=('links',), scope_type='notes', expires_hours=2,
        )
        with self.enabled():
            proposal = self.preview_proposal(artifact['id'], target, 1)
            self.assertTrue(proposal['declassification_required'])
            self.assertEqual(proposal['audience_diff']['added_readers'], 0)
            self.assertEqual(proposal['audience_diff']['added_editors'], 0)
            labels = proposal['audience_diff']['added_link_scopes']
            self.assertEqual(len(labels), 2)
            self.assertTrue(all(label['kind'] == 'mcp_delegation' for label in labels))
            self.assertEqual(
                {tuple(label['scopes']) for label in labels},
                {('search',), ('links',)},
            )
            body = self.confirm_body(
                artifact['id'], target, proposal['confirmation_digest'], 1,
                audience_diff_digest=proposal['audience_diff_digest'],
                declassification_confirmed=False,
            )
            with self.assertRaises(AdoptionPolicyError) as caught:
                adoption.confirm(body, self.scope)
            self.assertEqual(caught.exception.status_code, 409)
            adoption.confirm(dict(body, declassification_confirmed=True), self.scope)
        with self.db() as c:
            snapshot = c.execute(
                'SELECT audience_snapshot FROM knowledge_adoption_confirmations'
            ).fetchone()['audience_snapshot']
            target_tokens = [
                channel for channel in snapshot['target']['channels']
                if channel['kind'] == 'mcp_delegation'
            ]
            self.assertEqual(
                {tuple(channel['scopes']) for channel in target_tokens},
                {('search',), ('links',)},
            )
            self.assertEqual(
                {channel['token_id'] for channel in target_tokens},
                {search_token['id'], links_token['id']},
            )
            self.assertEqual(snapshot['sources'][0]['channels'], [])
            self.assertEqual(len(snapshot['added_channels']), 2)

    def test_unknown_mcp_scope_on_covering_token_fails_closed(self):
        artifact = self.publish_artifact()
        target = self.create_target()
        self.add_mcp_token(
            OWNER, note_ids=[target], scopes=('future_content',),
            scope_type='notes', expires_hours=2,
        )
        with self.enabled():
            with self.assertRaises(AdoptionPolicyError) as caught:
                adoption.preview(self.preview_body(artifact['id'], target, 1), self.scope)
            self.assertEqual(caught.exception.status_code, 409)
            self.assertEqual(caught.exception.code, 'precondition_stale')
            self.assert_detached(caught.exception)

    def test_cross_workspace_note_allowlist_token_boundary(self):
        issuer = self.add_user(role=None, username='cross-workspace-issuer@example.invalid')
        other_workspace = str(uuid.uuid4())
        with self.db() as c:
            c.execute(
                'INSERT INTO workspaces(id,name) VALUES(%s,%s)',
                (other_workspace, 'Other workspace'),
            )
            c.execute(
                "INSERT INTO workspace_members VALUES(%s,%s,'owner')",
                (other_workspace, issuer),
            )
        artifact = self.publish_artifact()
        target = self.create_target()
        self.share_note(self.nid, issuer, 'viewer')
        self.share_note(target, issuer, 'viewer')
        common_token = self.add_mcp_token(
            issuer, note_ids=[self.nid, target], scopes=('search',),
            scope_type='notes', expires_hours=2, workspace_id=other_workspace,
        )
        target_token = self.add_mcp_token(
            issuer, note_ids=[target], scopes=('links',),
            scope_type='notes', expires_hours=2, workspace_id=other_workspace,
        )
        workspace_token = self.add_mcp_token(
            issuer, scopes=('read',), scope_type='workspace',
            expires_hours=2, workspace_id=other_workspace,
        )
        with self.enabled():
            proposal = self.preview_proposal(artifact['id'], target, 1)
            self.assertTrue(proposal['declassification_required'])
            diff = proposal['audience_diff']
            self.assertEqual(diff['source_common_readers'], 2)
            self.assertEqual(diff['target_readers'], 2)
            self.assertEqual(diff['added_readers'], 0)
            self.assertEqual(diff['added_editors'], 0)
            self.assertEqual(len(diff['added_link_scopes']), 1)
            self.assertEqual(diff['added_link_scopes'][0]['kind'], 'mcp_delegation')
            self.assertEqual(diff['added_link_scopes'][0]['scopes'], ['links'])
            body = self.confirm_body(
                artifact['id'], target, proposal['confirmation_digest'], 1,
                audience_diff_digest=proposal['audience_diff_digest'],
                declassification_confirmed=False,
            )
            with self.assertRaises(AdoptionPolicyError) as caught:
                adoption.confirm(body, self.scope)
            self.assertEqual(caught.exception.status_code, 409)
            adoption.confirm(dict(body, declassification_confirmed=True), self.scope)
        with self.db() as c:
            snapshot = c.execute(
                'SELECT audience_snapshot FROM knowledge_adoption_confirmations'
            ).fetchone()['audience_snapshot']
            source_channels = snapshot['sources'][0]['channels']
            target_channels = snapshot['target']['channels']
            source_ids = {
                channel['token_id'] for channel in source_channels
                if channel['kind'] == 'mcp_delegation'
            }
            target_ids = {
                channel['token_id'] for channel in target_channels
                if channel['kind'] == 'mcp_delegation'
            }
            self.assertEqual(source_ids, {common_token['id']})
            self.assertEqual(target_ids, {common_token['id'], target_token['id']})
            self.assertNotIn(workspace_token['id'], target_ids)
            added_ids = {
                channel['token_id'] for channel in snapshot['added_channels']
                if channel['kind'] == 'mcp_delegation'
            }
            self.assertEqual(added_ids, {target_token['id']})
            token_workspaces = {
                channel['token_workspace_id'] for channel in target_channels
                if channel['kind'] == 'mcp_delegation'
            }
            self.assertEqual(token_workspaces, {other_workspace})

    def test_owner_reach_preserved_with_deleted_ancestor(self):
        editor_id = self.add_user(
            role='editor', username='deleted-ancestor-editor@example.invalid',
        )
        parent = store.save('Deleted Ancestor', '# Deleted parent', scope=self.scope)
        target = store.save(
            'Child Under Deleted Ancestor', '# Child', scope=self.scope, parent_id=parent,
        )
        with self.db() as c:
            c.execute('UPDATE notes SET deleted=true WHERE id=%s', (parent,))
        artifact = self.publish_artifact()
        editor = AccessScope(Principal(editor_id, DEFAULT))
        self.assertIn(target, self.scope.ids())
        self.assertNotIn(target, editor.ids())
        with self.enabled():
            proposal = self.preview_proposal(artifact['id'], target, 1)
            self.assertFalse(proposal['declassification_required'])
            self.assertEqual(proposal['audience_diff'], {
                'source_common_readers': 2,
                'target_readers': 1,
                'added_readers': 0,
                'added_editors': 0,
                'added_link_scopes': [],
                'public_read': False,
            })
            result = adoption.confirm(
                self.confirm_body(
                    artifact['id'], target, proposal['confirmation_digest'], 1,
                    audience_diff_digest=proposal['audience_diff_digest'],
                    declassification_confirmed=False,
                ),
                self.scope,
            )
            self.assertEqual(result['revision'], 2)
        with self.db() as c:
            snapshot = c.execute(
                'SELECT audience_snapshot FROM knowledge_adoption_confirmations'
            ).fetchone()['audience_snapshot']
            self.assertEqual(
                [reader['user_id'] for reader in snapshot['target']['readers']],
                [OWNER],
            )

    def test_service_source_permission_loss_precedes_head_drift(self):
        editor_id = self.add_user(
            role='editor', username='precedence-source-editor@example.invalid',
        )
        editor = AccessScope(Principal(editor_id, DEFAULT))
        self.restrict_note(self.nid)
        self.grant_note(self.nid, 'user', editor_id)
        artifact = self.publish_artifact()
        target = self.create_target()
        with self.enabled():
            proposal = self.preview_proposal(artifact['id'], target, 1, scope=editor)
            self.assertFalse(proposal['declassification_required'])
            body = self.confirm_body(
                artifact['id'], target, proposal['confirmation_digest'], 1,
                audience_diff_digest=proposal['audience_diff_digest'],
                declassification_confirmed=False,
            )
            with self.db() as c:
                c.execute(
                    "DELETE FROM note_grants WHERE note_id=%s AND subject_kind='user' "
                    'AND subject_id=%s',
                    (self.nid, editor_id),
                )
            artifacts.publish(
                {
                    'request_id': str(uuid.uuid4()),
                    'artifact_id': artifact['id'],
                    'expected_version': 1,
                    'kind': 'summary',
                    'sources': [self.provenance()],
                    'dependencies': [],
                },
                self.scope,
            )
            before = self.snapshot()
            objects_before = dict(self.objects)
            with self.assertRaises(AdoptionPolicyError) as caught:
                adoption.confirm(body, editor)
            self.assertEqual(caught.exception.status_code, 403)
            self.assertEqual(caught.exception.code, 'write_denied')
            self.assertEqual(
                caught.exception.detail,
                'Live access to every supporting source is required',
            )
            self.assert_detached(caught.exception)
            self.assertEqual(self.snapshot(), before)
            self.assertEqual(self.objects, objects_before)

    def test_service_target_write_loss_precedes_source_freshness_drift(self):
        editor_id = self.add_user(
            role='editor', username='precedence-target-editor@example.invalid',
        )
        editor = AccessScope(Principal(editor_id, DEFAULT))
        artifact = self.publish_artifact()
        target = self.create_target()
        with self.enabled():
            proposal = self.preview_proposal(artifact['id'], target, 1, scope=editor)
            self.assertFalse(proposal['declassification_required'])
            body = self.confirm_body(
                artifact['id'], target, proposal['confirmation_digest'], 1,
                audience_diff_digest=proposal['audience_diff_digest'],
                declassification_confirmed=False,
            )
            with self.db() as c:
                c.execute('UPDATE notes SET restricted=true WHERE id=%s', (target,))
                c.execute(
                    "UPDATE notes SET body=body||' drift', rev=rev+1 WHERE id=%s",
                    (self.nid,),
                )
            before = self.snapshot()
            objects_before = dict(self.objects)
            with self.assertRaises(AdoptionPolicyError) as caught:
                adoption.confirm(body, editor)
            self.assertEqual(caught.exception.status_code, 403)
            self.assertEqual(caught.exception.code, 'write_denied')
            self.assertEqual(
                caught.exception.detail,
                'Live write permission on target note is required',
            )
            self.assert_detached(caught.exception)
            self.assertEqual(self.snapshot(), before)
            self.assertEqual(self.objects, objects_before)

    def _http_mid_staging_permission_loss(self, kind):
        module = self.http_fixture()
        editor_id = self.add_user(
            role='editor', username=f'http-{kind}-editor@example.invalid',
        )
        headers = self.create_session(user_id=editor_id)
        target = self.create_target()
        source_ids = None
        forbidden = []
        if kind == 'source':
            source_title = 'HTTP Restricted Source Title'
            source_marker = 'HTTP-RESTRICTED-SOURCE-MARKER-8822'
            source_note = store.save(
                source_title, '# Secret\n' + source_marker + '\n', scope=self.scope,
            )
            self.restrict_note(source_note)
            self.grant_note(source_note, 'user', editor_id)
            source_ids = [source_note]
            forbidden = [source_title, source_marker, source_note]
        artifact = self.publish_artifact(source_ids or [self.nid])
        editor = AccessScope(Principal(editor_id, DEFAULT))
        with self.enabled():
            proposal = self.preview_proposal(artifact['id'], target, 1, scope=editor)
            self.assertFalse(proposal['declassification_required'])
            body = self.confirm_body(
                artifact['id'], target, proposal['confirmation_digest'], 1,
                audience_diff_digest=proposal['audience_diff_digest'],
                declassification_confirmed=False,
            )
            baseline_snapshot = self.snapshot()
            baseline_objects = dict(self.objects)
            uploaded = threading.Event()
            release = threading.Event()
            original_upload = adoption.upload_note_object

            def racing_upload(*args, **kwargs):
                value = original_upload(*args, **kwargs)
                uploaded.set()
                if not release.wait(10):
                    raise AssertionError('mid-staging permission loss timed out')
                return value

            def mutate():
                try:
                    if not uploaded.wait(10):
                        return
                    with self.db() as c:
                        if kind == 'source':
                            c.execute(
                                "DELETE FROM note_grants WHERE note_id=%s "
                                "AND subject_kind='user' AND subject_id=%s",
                                (source_ids[0], editor_id),
                            )
                        else:
                            c.execute(
                                'UPDATE notes SET restricted=true WHERE id=%s',
                                (target,),
                            )
                finally:
                    release.set()

            async def send_confirm():
                transport = httpx.ASGITransport(app=module.app)
                async with httpx.AsyncClient(
                    transport=transport,
                    base_url='https://fixture.invalid',
                    headers=headers,
                ) as client:
                    return await client.post(
                        '/api/knowledge/adoptions/confirm', json=body,
                    )

            mutator = threading.Thread(target=mutate)
            mutator.start()
            with patch.object(
                adoption, 'upload_note_object', side_effect=racing_upload,
            ):
                response = asyncio.run(send_confirm())
            mutator.join(15)
            self.assertFalse(mutator.is_alive())
            self.assertEqual(response.status_code, 403)
            payload = response.json()
            self.assertEqual(
                payload.get('detail'),
                (
                    'Live access to every supporting source is required'
                    if kind == 'source'
                    else 'Live write permission on target note is required'
                ),
            )
            self.assertNotIn('Access changed; retry request', response.text)
            self.assertEqual(response.headers['cache-control'], 'no-store')
            for marker in forbidden:
                self.assertNotIn(marker, response.text)
            self.assertEqual(self.snapshot(), baseline_snapshot)
            self.assertEqual(self.objects, baseline_objects)

    def test_http_mid_staging_source_revocation_returns_sanitized_403(self):
        self._http_mid_staging_permission_loss('source')

    def test_http_mid_staging_target_write_loss_returns_sanitized_403(self):
        self._http_mid_staging_permission_loss('target')



class KnowledgeAdoptionReviewRound2(_AdoptionFixture):
    def _post_preview(self, module, headers, body):
        async def send():
            transport = httpx.ASGITransport(app=module.app)
            async with httpx.AsyncClient(
                transport=transport,
                base_url='https://fixture.invalid',
                headers=headers,
            ) as client:
                return await client.post(
                    '/api/knowledge/adoptions/preview', json=body,
                )

        return asyncio.run(send())

    def test_http_preview_version_drift_with_retained_rights_returns_409(self):
        module = self.http_fixture()
        headers = self.create_session()
        artifact = self.publish_artifact()
        target = self.create_target()
        body = self.preview_body(artifact['id'], target, 1)
        original_preview = adoption.preview

        def preview_then_change_audience(preview_body, scope):
            result = original_preview(preview_body, scope)
            self.add_share_link(
                scope_type='note', note_id=target, access_mode='public_read',
                role='viewer', expires_days=5,
            )
            return result

        with self.enabled():
            with patch.object(
                adoption, 'preview', side_effect=preview_then_change_audience,
            ):
                response = self._post_preview(module, headers, body)
        self.assertEqual(response.status_code, 409)
        self.assertEqual(response.json(), {'detail': 'Access changed; retry request'})
        self.assertNotIn('proposal', response.json())
        self.assertEqual(response.headers['cache-control'], 'no-store')

    def test_http_preview_lost_rights_returns_sanitized_403_not_409(self):
        module = self.http_fixture()
        editor_id = self.add_user(
            role='editor', username='http-preview-loss-editor@example.invalid',
        )
        headers = self.create_session(user_id=editor_id)
        self.restrict_note(self.nid)
        self.grant_note(self.nid, 'user', editor_id)
        artifact = self.publish_artifact()
        target = self.create_target()
        body = self.preview_body(artifact['id'], target, 1)
        original_preview = adoption.preview

        def preview_then_revoke(preview_body, scope):
            result = original_preview(preview_body, scope)
            with self.db() as c:
                c.execute(
                    "DELETE FROM note_grants WHERE note_id=%s AND subject_kind='user' "
                    'AND subject_id=%s',
                    (self.nid, editor_id),
                )
            return result

        with self.enabled():
            with patch.object(adoption, 'preview', side_effect=preview_then_revoke):
                response = self._post_preview(module, headers, body)
        self.assertEqual(response.status_code, 403)
        self.assertEqual(
            response.json()['detail'],
            'Live access to every supporting source is required',
        )
        self.assertNotIn('Access changed; retry request', response.text)
        self.assertEqual(response.headers['cache-control'], 'no-store')


class KnowledgeAdoptionContinuingPolicy(_AdoptionFixture):
    def http_module(self):
        module = self.http_fixture()
        from app import share_links, version_api, workspace_api

        self.patches.enter_context(patch.object(share_links, 'db', self.db))
        self.patches.enter_context(patch.object(version_api, 'db', self.db))
        self.patches.enter_context(patch.object(workspace_api, 'db', self.db))
        return module

    def call(self, module, headers, method, path, body=None):
        async def send():
            transport = httpx.ASGITransport(app=module.app)
            async with httpx.AsyncClient(
                transport=transport,
                base_url='https://fixture.invalid',
                headers=headers,
            ) as client:
                return await client.request(method, path, json=body)

        return asyncio.run(send())

    def confirm_adoption(self, source_ids, target, *, declassification=False):
        artifact = self.publish_artifact(source_ids)
        with self.enabled():
            proposal = self.preview_proposal(artifact['id'], target, 1)
            self.assertEqual(
                proposal['declassification_required'],
                declassification,
            )
            result = adoption.confirm(
                self.confirm_body(
                    artifact['id'],
                    target,
                    proposal['confirmation_digest'],
                    1,
                    audience_diff_digest=proposal['audience_diff_digest'],
                    declassification_confirmed=declassification,
                ),
                self.scope,
            )
        self.assertEqual(result['revision'], 2)
        return artifact, result

    def test_normal_note_acl_mutations_unchanged_without_receipt(self):
        module = self.http_module()
        headers = self.create_session()
        viewer = self.add_user(role='viewer', username='normal-viewer@example.invalid')
        note = store.save('Normal Note', '# Normal\nBody', scope=self.scope)
        viewer_scope = AccessScope(Principal(viewer, DEFAULT))
        self.assertIn(note, viewer_scope.ids())
        response = self.call(
            module, headers, 'PUT', f'/api/notes/{note}/permissions',
            {'restricted': True, 'parent_id': None, 'grants': []},
        )
        self.assertEqual(response.status_code, 200)
        self.assertNotIn(note, viewer_scope.ids())
        response = self.call(
            module, headers, 'PUT', f'/api/notes/{note}/permissions',
            {
                'restricted': True,
                'parent_id': None,
                'grants': [{'subject_kind': 'user', 'subject_id': viewer}],
            },
        )
        self.assertEqual(response.status_code, 200)
        self.assertIn(note, viewer_scope.ids())
        response = self.call(
            module, headers, 'POST', f'/api/notes/{note}/share-links',
            {'access_mode': 'public_read'},
        )
        self.assertEqual(response.status_code, 200)
        link = response.json()
        response = self.call(
            module, headers, 'DELETE', f'/api/notes/{note}/share-links/{link["id"]}',
        )
        self.assertEqual(response.status_code, 200)
        response = self.call(
            module, headers, 'PUT', f'/api/notes/{note}/parent', {'parent_id': None},
        )
        self.assertEqual(response.status_code, 200)
        with self.db() as c:
            self.assertEqual(
                c.execute(
                    'SELECT count(*) AS n FROM knowledge_adoption_confirmations'
                ).fetchone()['n'],
                0,
            )

    def test_source_narrowing_quarantines_unauthorized_reader_without_blocking(self):
        from app import read_service

        module = self.http_module()
        headers = self.create_session()
        editor_id, editor = self.add_editor()
        source = self.nid
        target = self.create_target()
        self.restrict_note(source)
        self.grant_note(source, 'user', editor_id)
        self.confirm_adoption([source], target)
        self.assertIn(target, editor.ids())
        response = self.call(
            module, headers, 'PUT', f'/api/notes/{source}/permissions',
            {'restricted': True, 'parent_id': None, 'grants': []},
        )
        self.assertEqual(response.status_code, 200)
        self.assertNotIn(target, editor.ids())
        self.assertIn(target, self.scope.ids())
        with self.assertRaises(HTTPException) as caught:
            read_service.read_note(target, editor)
        self.assertEqual(caught.exception.status_code, 404)
        self.assertEqual(str(read_service.read_note(target, self.scope)['id']), target)

    def test_source_deletion_quarantines_unauthorized_reader_without_blocking(self):
        module = self.http_module()
        headers = self.create_session()
        editor_id, editor = self.add_editor()
        source = self.nid
        target = self.create_target()
        self.restrict_note(source)
        self.grant_note(source, 'user', editor_id)
        self.confirm_adoption([source], target)
        self.assertIn(target, editor.ids())
        response = self.call(
            module, headers, 'DELETE', f'/api/notes/{source}', {'rev': 1},
        )
        self.assertEqual(response.status_code, 200)
        self.assertNotIn(target, editor.ids())
        self.assertIn(target, self.scope.ids())

    def test_source_narrowing_keeps_confirmed_added_reader_unaffected(self):
        viewer = self.add_user(role='viewer', username='confirmed-viewer@example.invalid')
        source = self.nid
        target = self.create_target()
        self.restrict_note(source)
        self.restrict_note(target)
        self.grant_note(target, 'user', viewer)
        self.confirm_adoption([source], target, declassification=True)
        viewer_scope = AccessScope(Principal(viewer, DEFAULT))
        self.assertIn(target, viewer_scope.ids())
        with self.db() as c:
            c.execute('UPDATE notes SET deleted=true WHERE id=%s', (source,))
        self.assertIn(target, viewer_scope.ids())
        self.assertIn(target, self.scope.ids())

    def test_new_workspace_member_widening_rejected_409_sanitized(self):
        module = self.http_module()
        headers = self.create_session()
        editor_id, _editor = self.add_editor()
        newbie = self.add_user(role=None, username='hidden-newbie@example.invalid', display_name='Hidden Newbie')
        source = self.nid
        target = self.create_target()
        self.restrict_note(source)
        self.grant_note(source, 'user', editor_id)
        self.confirm_adoption([source], target)
        before = self.snapshot()
        response = self.call(
            module, headers, 'PUT', f'/api/workspace/members/{newbie}',
            {'role': 'viewer'},
        )
        self.assertEqual(response.status_code, 409)
        self.assertEqual(response.json(), {'detail': CONTINUING_POLICY_DETAIL})
        for marker in (
            newbie, 'hidden-newbie@example.invalid', 'Hidden Newbie',
            'Synthetic Target', source, target,
        ):
            self.assertNotIn(marker, response.text)
        self.assertEqual(self.snapshot(), before)
        with self.db() as c:
            self.assertIsNone(c.execute(
                'SELECT 1 FROM workspace_members WHERE workspace_id=%s AND user_id=%s',
                (DEFAULT, newbie),
            ).fetchone())

    def test_group_membership_widening_rejected_409(self):
        module = self.http_module()
        headers = self.create_session()
        editor_id, _editor = self.add_editor()
        newbie = self.add_user(role='viewer', username='group-newbie@example.invalid')
        group = self.add_group([editor_id])
        source = self.nid
        target = self.create_target()
        self.restrict_note(source)
        self.grant_note(source, 'user', editor_id)
        self.restrict_note(target)
        self.grant_note(target, 'group', group)
        self.confirm_adoption([source], target)
        response = self.call(
            module, headers, 'PUT', f'/api/workspace/groups/{group}',
            {'user_ids': [editor_id, newbie]},
        )
        self.assertEqual(response.status_code, 409)
        self.assertEqual(response.json(), {'detail': CONTINUING_POLICY_DETAIL})
        with self.db() as c:
            members = {
                str(row['user_id']) for row in c.execute(
                    'SELECT user_id FROM group_members WHERE group_id=%s', (group,),
                ).fetchall()
            }
        self.assertEqual(members, {editor_id})

    def test_target_grant_widening_rejected_409(self):
        module = self.http_module()
        headers = self.create_session()
        editor_id, _editor = self.add_editor()
        newbie = self.add_user(role='viewer', username='grant-newbie@example.invalid')
        source = self.nid
        target = self.create_target()
        self.restrict_note(source)
        self.grant_note(source, 'user', editor_id)
        self.restrict_note(target)
        self.grant_note(target, 'user', editor_id)
        self.confirm_adoption([source], target)
        response = self.call(
            module, headers, 'PUT', f'/api/notes/{target}/permissions',
            {
                'restricted': True,
                'parent_id': None,
                'grants': [
                    {'subject_kind': 'user', 'subject_id': editor_id},
                    {'subject_kind': 'user', 'subject_id': newbie},
                ],
            },
        )
        self.assertEqual(response.status_code, 409)
        self.assertEqual(response.json(), {'detail': CONTINUING_POLICY_DETAIL})
        with self.db() as c:
            grants = {
                str(row['subject_id']) for row in c.execute(
                    'SELECT subject_id FROM note_grants WHERE note_id=%s', (target,),
                ).fetchall()
            }
        self.assertEqual(grants, {editor_id})

    def test_share_link_creation_widening_rejected_409(self):
        module = self.http_module()
        headers = self.create_session()
        editor_id, _editor = self.add_editor()
        source = self.nid
        target = self.create_target()
        self.restrict_note(source)
        self.grant_note(source, 'user', editor_id)
        self.confirm_adoption([source], target)
        for path, body in (
            (f'/api/notes/{target}/share-links', {'access_mode': 'public_read'}),
            (f'/api/notes/{target}/share-links', {'access_mode': 'invite', 'role': 'viewer'}),
            ('/api/workspace/share-links', {'access_mode': 'public_read'}),
        ):
            response = self.call(module, headers, 'POST', path, body)
            self.assertEqual(response.status_code, 409)
            self.assertEqual(response.json(), {'detail': CONTINUING_POLICY_DETAIL})
            self.assertNotIn(target, response.text)
            self.assertNotIn('Synthetic Target', response.text)
        with self.db() as c:
            self.assertEqual(
                c.execute('SELECT count(*) AS n FROM share_links').fetchone()['n'],
                0,
            )

    def test_tree_move_into_broader_parent_rejected_and_narrowing_allowed(self):
        module = self.http_module()
        headers = self.create_session()
        editor_id, editor = self.add_editor()
        newbie = self.add_user(role='viewer', username='move-newbie@example.invalid')
        source = self.nid
        parent = store.save('Restricted Parent', '# Parent', scope=self.scope)
        target = store.save('Move Target', '# Move', scope=self.scope, parent_id=parent)
        self.restrict_note(parent)
        self.grant_note(parent, 'user', editor_id)
        self.restrict_note(source)
        self.grant_note(source, 'user', editor_id)
        self.confirm_adoption([source], target)
        self.assertIn(target, editor.ids())
        broader = store.save('Broader Parent', '# Broader', scope=self.scope)
        self.restrict_note(broader)
        self.grant_note(broader, 'user', editor_id)
        self.grant_note(broader, 'user', newbie)
        response = self.call(
            module, headers, 'PUT', f'/api/notes/{target}/parent',
            {'parent_id': broader},
        )
        self.assertEqual(response.status_code, 409)
        self.assertEqual(response.json(), {'detail': CONTINUING_POLICY_DETAIL})
        response = self.call(
            module, headers, 'PUT', f'/api/notes/{target}/parent',
            {'parent_id': None},
        )
        self.assertEqual(response.status_code, 409)
        with self.db() as c:
            self.assertEqual(
                str(c.execute('SELECT parent_id FROM notes WHERE id=%s', (target,)).fetchone()['parent_id']),
                parent,
            )
        narrower = store.save('Owner Parent', '# Narrow', scope=self.scope)
        self.restrict_note(narrower)
        response = self.call(
            module, headers, 'PUT', f'/api/notes/{target}/parent',
            {'parent_id': narrower},
        )
        self.assertEqual(response.status_code, 200)
        self.assertNotIn(target, editor.ids())
        self.assertIn(target, self.scope.ids())

    def test_public_link_quarantined_after_source_narrowing_and_expiry(self):
        module = self.http_module()
        headers = self.create_session()
        source = self.nid
        marker = 'ADOPTED-TARGET-PUBLIC-MARKER-7741'
        target = self.create_target(
            title='Adopted Public Target',
            body='# Target\n' + marker + '\n',
        )
        workspace_link = self.add_share_link(
            scope_type='workspace', access_mode='public_read',
        )
        self.confirm_adoption([source], target)
        response = self.call(
            module, headers, 'GET', f'/api/public/share/{workspace_link["token"]}',
        )
        self.assertEqual(response.status_code, 200)
        self.assertIn(target, [note['id'] for note in response.json()['notes']])
        response = self.call(
            module, headers, 'PUT', f'/api/notes/{source}/permissions',
            {'restricted': True, 'parent_id': None, 'grants': []},
        )
        self.assertEqual(response.status_code, 200)
        response = self.call(
            module, headers, 'GET',
            f'/api/public/share/{workspace_link["token"]}?note={target}',
        )
        self.assertEqual(response.status_code, 200)
        self.assertNotIn(target, [note['id'] for note in response.json()['notes']])
        self.assertNotIn(marker, response.text)
        self.assertNotIn('Adopted Public Target', response.text)

        note_target = self.create_target(
            title='Expiring Adopted Target',
            body='# Expiring\nEXPIRING-TARGET-MARKER-5521\n',
        )
        note_link = self.add_share_link(
            scope_type='note', note_id=note_target, access_mode='public_read',
        )
        artifact = self.publish_artifact([source])
        with self.enabled():
            proposal = self.preview_proposal(artifact['id'], note_target, 1)
            self.assertTrue(proposal['declassification_required'])
            adoption.confirm(
                self.confirm_body(
                    artifact['id'], note_target, proposal['confirmation_digest'], 1,
                    audience_diff_digest=proposal['audience_diff_digest'],
                    declassification_confirmed=True,
                ),
                self.scope,
            )
        response = self.call(
            module, headers, 'GET', f'/api/public/share/{note_link["token"]}',
        )
        self.assertEqual(response.status_code, 200)
        self.assertIn('EXPIRING-TARGET-MARKER-5521', response.text)
        with self.db() as c:
            c.execute(
                "UPDATE share_links SET expires=clock_timestamp()-interval '1 minute' WHERE id=%s",
                (note_link['id'],),
            )
        response = self.call(
            module, headers, 'GET', f'/api/public/share/{note_link["token"]}',
        )
        self.assertEqual(response.status_code, 404)
        self.assertNotIn('EXPIRING-TARGET-MARKER-5521', response.text)
        self.assertNotIn('Expiring Adopted Target', response.text)

    def test_regrant_confirmed_addition_allowed_while_source_valid(self):
        module = self.http_module()
        headers = self.create_session()
        viewer = self.add_user(role='viewer', username='regrant-viewer@example.invalid')
        source = self.nid
        target = self.create_target()
        self.restrict_note(source)
        self.restrict_note(target)
        self.grant_note(target, 'user', viewer)
        self.confirm_adoption([source], target, declassification=True)
        viewer_scope = AccessScope(Principal(viewer, DEFAULT))
        self.assertIn(target, viewer_scope.ids())
        response = self.call(
            module, headers, 'PUT', f'/api/notes/{target}/permissions',
            {'restricted': True, 'parent_id': None, 'grants': []},
        )
        self.assertEqual(response.status_code, 200)
        self.assertNotIn(target, viewer_scope.ids())
        response = self.call(
            module, headers, 'PUT', f'/api/notes/{target}/permissions',
            {
                'restricted': True,
                'parent_id': None,
                'grants': [{'subject_kind': 'user', 'subject_id': viewer}],
            },
        )
        self.assertEqual(response.status_code, 200)
        self.assertIn(target, viewer_scope.ids())

    def test_confirmed_invite_redemption_allowed_and_revocation_quarantines(self):
        module = self.http_module()
        owner_headers = self.create_session()
        outsider = self.add_user(role=None, username='invite-redemption@example.invalid')
        source = self.nid
        target = self.create_target(title='Invite Redemption Target')
        self.restrict_note(source)
        invite = self.add_share_link(
            scope_type='note', note_id=target, access_mode='invite',
            role='viewer', expires_days=14,
        )
        self.confirm_adoption([source], target, declassification=True)
        ordinary = store.save('Ordinary Shared Note', 'ordinary body', scope=self.scope)
        self.share_note(ordinary, outsider, 'viewer')
        outsider_headers = self.create_session(user_id=outsider)
        response = self.call(
            module, outsider_headers, 'POST',
            f'/api/share/{invite["token"]}/accept',
        )
        self.assertEqual(response.status_code, 200)
        outsider_scope = AccessScope(Principal(outsider, DEFAULT))
        self.assertIn(target, outsider_scope.ids())
        shared = self.call(module, outsider_headers, 'GET', '/api/shared-notes')
        self.assertEqual(shared.status_code, 200)
        self.assertIn(target, [str(item['id']) for item in shared.json()])
        self.assertIn(ordinary, [str(item['id']) for item in shared.json()])
        response = self.call(
            module, owner_headers, 'DELETE',
            f'/api/notes/{target}/share-links/{invite["id"]}',
        )
        self.assertEqual(response.status_code, 200)
        self.assertNotIn(target, outsider_scope.ids())
        shared = self.call(module, outsider_headers, 'GET', '/api/shared-notes')
        self.assertEqual(shared.status_code, 200)
        self.assertNotIn(target, [str(item['id']) for item in shared.json()])
        self.assertIn(ordinary, [str(item['id']) for item in shared.json()])
        self.assertNotIn('Invite Redemption Target', shared.text)
        quarantined_versions = self.call(
            module, outsider_headers, 'GET', f'/api/notes/{target}/versions',
        )
        self.assertIn(quarantined_versions.status_code, (403, 404))
        self.assertNotIn('Invite Redemption Target', quarantined_versions.text)
        owner_versions = self.call(
            module, owner_headers, 'GET', f'/api/notes/{target}/versions',
        )
        self.assertEqual(owner_versions.status_code, 200)
        self.assertIn(2, [item['rev'] for item in owner_versions.json()['items']])

    def test_ordinary_save_skips_adopted_audience_evaluation(self):
        from app import adoption_audience

        ordinary = store.save('Ordinary Save Note', 'v1', scope=self.scope)
        with patch.object(
            adoption_audience, 'live_audience',
            side_effect=AssertionError('ordinary save scanned workspace audience'),
        ):
            store.save('Ordinary Save Note', 'v2', ordinary, 1, scope=self.scope)
        source = self.nid
        target = self.create_target()
        self.confirm_adoption([source], target)
        with patch.object(
            adoption_audience, 'live_audience',
            side_effect=AssertionError('ordinary save scanned workspace audience'),
        ):
            store.save('Synthetic Target', '# Updated\r\nBody\r\n', target, 2, scope=self.scope)
        with self.db() as c:
            self.assertEqual(
                c.execute('SELECT body FROM notes WHERE id=%s', (target,)).fetchone()['body'],
                '# Updated\r\nBody\r\n',
            )
            self.assertEqual(
                c.execute('SELECT body FROM notes WHERE id=%s', (ordinary,)).fetchone()['body'],
                'v2',
            )

    def test_non_owner_ordinary_save_scans_audience_once_and_rechecks_revocation(self):
        from app import adoption_audience

        editor_id, _editor = self.add_editor()
        ordinary = store.save('Editor Ordinary Note', 'v1', scope=self.scope)
        source = self.nid
        target = self.create_target()
        self.restrict_note(source)
        self.grant_note(source, 'user', editor_id)
        self.confirm_adoption([source], target)
        self.assertIn(target, AccessScope(Principal(editor_id, DEFAULT)).ids())
        original = adoption_audience.live_audience
        calls = []

        def counting(c, workspace_id, focus_ids):
            calls.append((str(workspace_id), tuple(focus_ids)))
            return original(c, workspace_id, focus_ids)

        editor_scope = AccessScope(Principal(editor_id, DEFAULT))
        with patch.object(adoption_audience, 'live_audience', side_effect=counting):
            store.save(
                'Editor Ordinary Note', 'v2', ordinary, 1, scope=editor_scope,
            )
        self.assertEqual(len(calls), 1)
        self.assertEqual(calls[0][0], DEFAULT)
        self.assertEqual(set(calls[0][1]), {source, target})

        with self.db() as c:
            c.execute(
                'DELETE FROM note_grants WHERE note_id=%s AND subject_kind=%s AND subject_id=%s',
                (source, 'user', editor_id),
            )
        with self.assertRaises(HTTPException) as denied:
            store.save(
                'Synthetic Target', '# Blocked\r\n',
                target, 2, scope=editor_scope,
            )
        self.assertEqual(denied.exception.status_code, 404)

    def test_rolled_back_grant_does_not_poison_retry_on_same_owner_scope(self):
        from app import workspace_api

        viewer = self.add_user(
            role='viewer', username='rollback-grant-viewer@example.invalid',
        )
        source = self.nid
        target = self.create_target(title='Rollback Grant Target')
        self.restrict_note(source)
        self.restrict_note(target)
        self.confirm_adoption([source], target)

        def grant(note_id):
            with workspace_api.mutation(self.scope) as c:
                c.execute(
                    'UPDATE notes SET parent_id=%s,restricted=%s WHERE id=%s',
                    (None, True, note_id),
                )
                c.execute('DELETE FROM note_grants WHERE note_id=%s', (note_id,))
                c.execute(
                    'INSERT INTO note_grants VALUES(%s,%s,%s)',
                    (note_id, 'user', viewer),
                )

        with patch.object(workspace_api, 'db', self.db):
            with self.assertRaises(HTTPException) as denied:
                grant(target)
            self.assertEqual(denied.exception.status_code, 409)
            with self.db() as c:
                self.assertIsNone(c.execute(
                    'SELECT 1 FROM note_grants WHERE note_id=%s AND subject_id=%s',
                    (target, viewer),
                ).fetchone())
            grant(source)
            with self.db() as c:
                self.assertIsNotNone(c.execute(
                    'SELECT 1 FROM note_grants WHERE note_id=%s AND subject_kind=%s AND subject_id=%s',
                    (source, 'user', viewer),
                ).fetchone())
                self.assertIsNone(c.execute(
                    'SELECT 1 FROM note_grants WHERE note_id=%s AND subject_id=%s',
                    (target, viewer),
                ).fetchone())

    def test_direct_mutation_capture_fallback_removed(self):
        from app import adoption_audience

        _editor_id, editor = self.add_editor()
        source = self.nid
        target = self.create_target()
        self.confirm_adoption([source], target)
        with patch.object(
            adoption_audience, 'live_audience',
            side_effect=AssertionError('direct fallback scanned workspace audience'),
        ):
            with self.db() as c:
                self.assertFalse(adoption_audience.capture_direct_mutation_state(editor, c))
                self.assertFalse(hasattr(c, '_graphstead_adoption_policy_pre'))

    def test_post_adoption_mcp_issue_rejected_and_revocation_quarantines(self):
        module = self.http_module()
        headers = self.create_session()
        editor_id, _editor = self.add_editor()
        source = self.nid
        target = self.create_target()
        self.restrict_note(source)
        self.grant_note(source, 'user', editor_id)
        token = self.add_mcp_token(
            editor_id, note_ids=[target], scopes=('read',),
            scope_type='notes', expires_hours=2,
        )
        self.confirm_adoption([source], target, declassification=True)
        token_scope = AccessScope(Principal(editor_id, DEFAULT, token['id']))
        self.assertIn(target, token_scope.ids())
        response = self.call(
            module, headers, 'DELETE', f'/api/mcp-tokens/{token["id"]}',
        )
        self.assertEqual(response.status_code, 200)
        self.assertNotIn(target, token_scope.ids())
        response = self.call(
            module, headers, 'POST', '/api/mcp-tokens',
            {
                'label': 'new-token',
                'scope_type': 'notes',
                'note_ids': [target],
                'scopes': ['read'],
                'days': 1,
            },
        )
        self.assertEqual(response.status_code, 409)
        self.assertEqual(response.json(), {'detail': CONTINUING_POLICY_DETAIL})

    def test_policy_errors_never_leak_hidden_identities_or_content(self):
        module = self.http_module()
        headers = self.create_session()
        editor_id, _editor = self.add_editor()
        outsider = self.add_user(
            role=None,
            username='policy-hidden-outsider@example.invalid',
            display_name='Policy Hidden Outsider',
        )
        secret_source_title = 'HIDDEN SOURCE TITLE 8831'
        secret_source_marker = 'HIDDEN-SOURCE-MARKER-8831'
        secret_target_title = 'Hidden Target Title 9912'
        secret_target_marker = 'HIDDEN-TARGET-MARKER-9912'
        source = store.save(
            secret_source_title,
            '# Secret\n' + secret_source_marker + '\n',
            scope=self.scope,
        )
        target = self.create_target(
            title=secret_target_title,
            body='# Target\n' + secret_target_marker + '\n',
        )
        self.restrict_note(source)
        self.grant_note(source, 'user', editor_id)
        artifact = self.publish_artifact([source])
        with self.enabled():
            proposal = self.preview_proposal(artifact['id'], target, 1)
            adoption.confirm(
                self.confirm_body(
                    artifact['id'], target, proposal['confirmation_digest'], 1,
                    audience_diff_digest=proposal['audience_diff_digest'],
                    declassification_confirmed=proposal['declassification_required'],
                ),
                self.scope,
            )
        responses = [
            self.call(
                module, headers, 'PUT', f'/api/workspace/members/{outsider}',
                {'role': 'viewer'},
            ),
            self.call(
                module, headers, 'POST', '/api/workspace/share-links',
                {'access_mode': 'public_read'},
            ),
        ]
        forbidden = (
            outsider, 'policy-hidden-outsider@example.invalid',
            'Policy Hidden Outsider', secret_source_title, secret_source_marker,
            secret_target_title, secret_target_marker, source, target,
        )
        for response in responses:
            self.assertEqual(response.status_code, 409)
            self.assertEqual(response.json(), {'detail': CONTINUING_POLICY_DETAIL})
            for marker in forbidden:
                self.assertNotIn(marker, response.text)


if __name__ == '__main__':
    unittest.main()
