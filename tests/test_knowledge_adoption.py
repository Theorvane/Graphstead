"""Isolated server-side adoption confirmation and persistent idempotency tests.

Uses only a private disposable Unix-socket PostgreSQL fixture. Zero Docker,
network, hosted service, or live deployment access. S3 is an in-memory fixture.
"""
from __future__ import annotations

import contextlib
import os
import threading
import traceback
import unittest
import uuid
from unittest.mock import patch

from app import artifact_service as artifacts
from app import knowledge_adoption as adoption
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

    @contextlib.contextmanager
    def enabled(self):
        with patch.dict(os.environ, {adoption.ADOPTION_ENABLED_ENV: '1'}):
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

    def preview_body(self, artifact_id, target_id, expected_revision=1, mode='append', version=1):
        return {
            'derived_artifact_id': artifact_id,
            'derived_artifact_version': version,
            'canonical_target_note_id': target_id,
            'expected_revision': expected_revision,
            'mode': mode,
        }

    def confirm_body(self, artifact_id, target_id, digest, expected_revision=1, mode='append', version=1):
        return {
            'derived_artifact_id': artifact_id,
            'derived_artifact_version': version,
            'canonical_target_note_id': target_id,
            'expected_revision': expected_revision,
            'confirmation_digest': digest,
            'mode': mode,
            'human_confirmed': True,
            'auto_apply': False,
            'modify_manual_annotations': False,
        }

    def preview_digest(self, artifact_id, target_id, expected_revision=1, mode='append', version=1, scope=None):
        result = adoption.preview(
            self.preview_body(artifact_id, target_id, expected_revision, mode, version),
            scope or self.scope,
        )
        return result['proposal']['confirmation_digest']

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
        off_values = (None, '', '0', 'true', 'yes', ' 1 ')
        with patch.object(adoption, 'db', side_effect=AssertionError('database touched while disabled')):
            for value in off_values:
                with self.subTest(value=value):
                    env = {} if value is None else {adoption.ADOPTION_ENABLED_ENV: value}
                    with patch.dict(os.environ, env, clear=False):
                        if value is None:
                            os.environ.pop(adoption.ADOPTION_ENABLED_ENV, None)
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
        for field in ('confirmation_digest', 'expected_revision'):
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
            digest = proposal['confirmation_digest']
            self.assertEqual(digest, proposal['proposal_digest'])
            self.assertEqual(len(digest), 64)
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
                'proposal_digest': digest,
                'confirmation_digest': digest,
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


if __name__ == '__main__':
    unittest.main()
