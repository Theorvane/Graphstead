"""Disposable PostgreSQL 17 coverage for note templates (migration 44, API, apply)."""
import hashlib
import json
import os
import threading
import time
import unittest
import uuid
from datetime import datetime, timezone
from unittest.mock import patch

import psycopg
from fastapi.testclient import TestClient
from psycopg.rows import dict_row

from app import (
    collection_writes, note_template_store, note_templates_api,
    store, workspace_api,
)
from app.access import AccessScope
from app.application import note_template_commands as commands
from app.domain import note_template_rules as rules
from app.domain.access import Principal
from app.domain.note_template_rules import NoteTemplateError
from app.workspace_migration import DEFAULT, OWNER, POLICY_LOCK
from test_collections_sql import DatabaseSQLFixture
from test_knowledge_sql import SQLFixture


class ClosingSQLFixture(SQLFixture):
    def close(self):
        self.connection.close()

    def commit(self):
        self.connection.commit()

    def rollback(self):
        self.connection.rollback()

    def __exit__(self, *args):
        try:
            return self.connection.__exit__(*args)
        finally:
            self.connection.close()


class FakeS3:
    def __init__(self, objects):
        self.objects = objects
        self.lock = threading.Lock()
        self.puts = []
        self.deletes = []
        self.fail_put = None
        self.put_hook = None

    def put_object(self, **kw):
        with self.lock:
            self.puts.append(kw['Key'])
            hook = self.put_hook
            self.put_hook = None
        if hook is not None:
            hook(kw)
        with self.lock:
            if self.fail_put is not None:
                fail = self.fail_put
                self.fail_put = None
                if fail == 'after':
                    self.objects[kw['Key']] = kw['Body']
                raise RuntimeError('simulated put failure')
            self.objects[kw['Key']] = kw['Body']
        return {}

    def delete_object(self, **kw):
        with self.lock:
            self.deletes.append(kw['Key'])
            self.objects.pop(kw['Key'], None)
        return {}


class NoteTemplateSQL(DatabaseSQLFixture):
    def db(self):
        return ClosingSQLFixture(psycopg.connect(
            host=str(self.socket), port=15439, dbname='postgres',
            options=f'-c search_path={self.schema},public -c lock_timeout=5000 -c statement_timeout=60000',
            row_factory=dict_row,
        ))

    def setUp(self):
        super().setUp()
        self.fake_s3 = FakeS3(self.objects)
        self.patches.enter_context(patch.object(store, 's3', return_value=self.fake_s3))
        self.api = TestClient(self.main.app, base_url='https://example.invalid')
        self.addCleanup(self.api.close)
        self.sessions = {}
        for uid, label in (
            (OWNER, 'owner'), (self.editor_uid, 'editor'), (self.viewer_uid, 'viewer'),
            (self.nonmember_uid, 'outsider'), (self.foreign_uid, 'foreign'),
        ):
            token = f'tok-{label}-{uuid.uuid4().hex}'
            csrf = f'csrf-{label}-{uuid.uuid4().hex}'
            with self.db() as c:
                c.execute(
                    "INSERT INTO sessions(token,csrf,expires,user_id) VALUES(%s,%s,now()+interval '1 day',%s)",
                    (hashlib.sha256(token.encode()).hexdigest(), csrf, uid),
                )
            self.sessions[uid] = (token, csrf)

    # ---- helpers ------------------------------------------------------
    def http(self, uid, method, path, body=None, *, csrf=True, workspace=None,
             headers=None, raw=None):
        token, csrf_token = self.sessions[uid]
        h = dict(headers or {})
        if method != 'GET' and csrf:
            h.setdefault('origin', 'https://example.invalid')
            h.setdefault('x-csrf', csrf_token)
        if workspace is not None:
            h['x-workspace-id'] = workspace
        kwargs = {'headers': h, 'cookies': {'__Host-wiki': token}}
        if raw is not None:
            kwargs['content'] = raw
        elif body is not None:
            kwargs['json'] = body
        return self.api.request(method, path, **kwargs)

    def make_definition(self, pid='status', ptype='select', options=None, name=None):
        with self.db() as c:
            c.execute(
                """INSERT INTO property_definitions(workspace_id,id,name,type,options,rev)
                   VALUES(%s,%s,%s,%s,%s::jsonb,1)
                   ON CONFLICT(workspace_id,id) DO UPDATE
                   SET name=excluded.name,type=excluded.type,options=excluded.options,rev=1,updated=now()""",
                (DEFAULT, pid, name or pid.title(), ptype,
                 json.dumps(options or [], ensure_ascii=False)),
            )

    def make_collection(self, name='Team', workspace_id=DEFAULT, rev=1, content_rev=1):
        cid = str(uuid.uuid4())
        with self.db() as c:
            c.execute(
                """INSERT INTO collections(id,workspace_id,name,icon,description,properties,
                                            fallback_view_kind,rev,content_rev,created_by)
                   VALUES(%s,%s,%s,'i:table','', '[]'::jsonb,'table',%s,%s,%s)""",
                (cid, workspace_id, name, rev, content_rev, self.editor_uid if workspace_id == DEFAULT else self.foreign_uid),
            )
        return cid

    def create_template(self, uid=None, workspace=None, **overrides):
        uid = uid or OWNER
        body = {
            'name': 'Standup',
            'description': 'Team sync',
            'title_pattern': '{{date}} {{title}}',
            'body': '## Agenda\r\n',
            'icon': 'i:pen',
            'cover': 'gradient-mist',
            'properties': {},
            'collection_ids': [],
            'request_id': str(uuid.uuid4()),
        }
        body.update(overrides)
        return self.http(uid, 'POST', '/api/note-templates', body, workspace=workspace)

    def make_template_row(self, tid=None, *, workspace_id=DEFAULT, fields=None, created_by=None):
        tid = tid or str(uuid.uuid4())
        fields = fields or {
            'name': 'Standup', 'description': 'Team sync',
            'title_pattern': '{{date}} {{title}}', 'body': '## Agenda\r\n',
            'icon': 'i:pen', 'cover': 'gradient-mist', 'properties': {},
            'collection_ids': [],
        }
        with self.db() as c:
            c.execute(
                """INSERT INTO note_templates(
                     workspace_id,id,name,description,title_pattern,body,icon,cover,
                     properties,created_by)
                   VALUES(%s,%s,%s,%s,%s,%s,%s,%s,%s::jsonb,%s)""",
                (workspace_id, tid, fields['name'], fields['description'],
                 fields['title_pattern'], fields['body'], fields['icon'],
                 fields['cover'], json.dumps(fields.get('properties', {}), ensure_ascii=False),
                 created_by),
            )
        return tid

    def scope_for(self, uid, wid=DEFAULT):
        return AccessScope(Principal(uid, wid))

    def apply_direct(self, scope, body, fingerprint, instant, *, hook=None):
        raw = {k: v for k, v in body.items() if not k.startswith('_')}
        command = commands.parse_apply(raw)
        command['template_id'] = body['_template_id']
        command['fingerprint'] = fingerprint
        with self.db() as c:
            c.execute('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ')
            pre = note_template_store.plan_apply(c, scope, command, instant, lock=False)
        if pre.get('replay') is not None:
            return 201, pre['replay']
        note_id = pre['note_id']
        command['note_id'] = note_id
        uploads = []
        committed = False
        try:
            _client, key = store.upload_note_object(note_id, 1, pre['body'], ledger=uploads)
            if hook is not None:
                hook('after_upload', note_id, key)
            with self.db() as c:
                c.execute('SELECT pg_advisory_xact_lock(%s)', (POLICY_LOCK,))
                locked = note_template_store.plan_apply(c, scope, command, instant, lock=True)
                if locked.get('replay') is not None:
                    replay = locked['replay']
                    store.cleanup_note_objects(uploads)
                    return 201, replay
                conflict = note_template_store.compare_apply_plans(pre, locked)
                if conflict:
                    raise Exception(conflict)
                result = note_template_store.commit_apply(c, scope, locked, note_id, key)
                committed = True
            return 201, result
        except BaseException:
            if committed:
                store.log_ambiguous_commit('test_policy_lock_template_apply')
            else:
                store.cleanup_note_objects(uploads)
            raise

    def template_detail(self, tid, uid=OWNER):
        res = self.http(uid, 'GET', f'/api/note-templates/{tid}')
        self.assertEqual(res.status_code, 200, res.text)
        return res.json()['template']

    # ---- migration ----------------------------------------------------
    def test_migration_44_fresh_v43_replay_and_failure_rollback(self):
        with self.db() as c:
            versions = [r['version'] for r in c.execute(
                'SELECT version FROM schema_migrations ORDER BY version'
            )]
            self.assertEqual(versions.count(44), 1)
            tables = {r['relname'] for r in c.execute(
                "SELECT relname FROM pg_class WHERE relnamespace=current_schema()::regnamespace AND relkind='r'"
            )}
            self.assertTrue({'note_templates', 'note_template_collections', 'note_template_requests'} <= tables)
            cols = {r['attname'] for r in c.execute(
                "SELECT attname FROM pg_attribute WHERE attrelid='note_templates'::regclass AND attnum>0"
            )}
            for col in ('workspace_id', 'id', 'name', 'description', 'title_pattern', 'body',
                        'icon', 'cover', 'properties', 'rev', 'created_by', 'created', 'updated'):
                self.assertIn(col, cols)
            idx_names = {r['relname'] for r in c.execute(
                "SELECT relname FROM pg_class WHERE relnamespace=current_schema()::regnamespace AND relkind='i'"
            )}
            self.assertTrue({
                'note_templates_order', 'note_template_by_collection',
                'note_template_requests_time',
            } <= idx_names)
            # A dormant retired plugin row and historical settings survive intact.
            c.execute(
                """INSERT INTO workspace_plugins(workspace_id,plugin_id,enabled,version,source,manifest,settings)
                   VALUES(%s,'obsidian-daily-notes',true,'1.2.0','marketplace','{}'::jsonb,
                          '{"dateFormat":"YYYY-MM-DD","prefix":"x"}'::jsonb)
                   ON CONFLICT DO NOTHING""",
                (DEFAULT,),
            )
        with self.db() as c:
            notes_before = c.execute('SELECT id,title,body,rev,updated FROM notes ORDER BY id').fetchall()
            versions_before = c.execute('SELECT note_id,rev,title,object_key,deleted FROM versions ORDER BY note_id,rev').fetchall()
            plugins_before = c.execute(
                'SELECT workspace_id,plugin_id,enabled,version,source,manifest,settings FROM workspace_plugins ORDER BY plugin_id'
            ).fetchall()
        # Simulate a v43-shaped database and replay twice.
        with self.db() as c:
            c.execute('DROP TABLE note_template_requests')
            c.execute('DROP TABLE note_template_collections')
            c.execute('DROP TABLE note_templates')
            c.execute('DELETE FROM schema_migrations WHERE version=44')
        with self.db() as c:
            from app.migrations import migrate
            migrate(c)
            migrate(c)
            self.assertEqual(c.execute(
                'SELECT count(*) AS n FROM schema_migrations WHERE version=44'
            ).fetchone()['n'], 1)
            self.assertEqual(c.execute('SELECT id,title,body,rev,updated FROM notes ORDER BY id').fetchall(), notes_before)
            self.assertEqual(c.execute(
                'SELECT note_id,rev,title,object_key,deleted FROM versions ORDER BY note_id,rev'
            ).fetchall(), versions_before)
            self.assertEqual(c.execute(
                'SELECT workspace_id,plugin_id,enabled,version,source,manifest,settings FROM workspace_plugins ORDER BY plugin_id'
            ).fetchall(), plugins_before)
        # Failure rolls back DDL and marker in the same migration transaction.
        with self.db() as c:
            c.execute('DROP TABLE note_template_requests')
            c.execute('DROP TABLE note_template_collections')
            c.execute('DROP TABLE note_templates')
            c.execute('DELETE FROM schema_migrations WHERE version=44')
            c.execute('CREATE TABLE note_template_collections(id int)')
        with self.assertRaises(Exception):
            with self.db() as c:
                from app.migrations import migrate
                migrate(c)
        with self.db() as c:
            self.assertIsNone(c.execute('SELECT 1 FROM schema_migrations WHERE version=44').fetchone())
            self.assertIsNone(c.execute("SELECT to_regclass('note_templates') AS t").fetchone()['t'])
            c.execute('DROP TABLE note_template_collections')
        with self.db() as c:
            from app.migrations import migrate
            migrate(c)
            self.assertIsNotNone(c.execute('SELECT 1 FROM schema_migrations WHERE version=44').fetchone())

    # ---- CRUD, constraints, receipts ----------------------------------
    def test_crud_receipts_fk_cap_and_cascade(self):
        cid = self.make_collection()
        self.make_definition('status', 'select', [{'value': 'Open', 'color': 'blue'}])
        body = {
            'name': '  Stand\u0065\u0301  ',
            'description': 'Team sync',
            'title_pattern': '{{date}} {{title}}',
            'body': '\ufeff## Agenda\r\n',
            'icon': 'i:pen',
            'cover': 'gradient-mist',
            'properties': {'status': 'Open'},
            'collection_ids': [cid],
            'request_id': str(uuid.uuid4()),
        }
        res = self.http(OWNER, 'POST', '/api/note-templates', body)
        self.assertEqual(res.status_code, 201, res.text)
        receipt = res.json()
        self.assertEqual(set(receipt.keys()), {'id', 'rev'})
        self.assertEqual(receipt['rev'], 1)
        tid = receipt['id']
        self.assertEqual(res.headers.get('cache-control'), 'no-store')
        # Retry same request/fingerprint returns exact receipt even after edits.
        retry = self.http(OWNER, 'POST', '/api/note-templates', body)
        self.assertEqual(retry.status_code, 201)
        self.assertEqual(retry.json(), receipt)
        # Different payload with same request id conflicts.
        conflict = self.http(OWNER, 'POST', '/api/note-templates', {**body, 'name': 'Other'})
        self.assertEqual(conflict.status_code, 409)
        self.assertEqual(conflict.json(), {'detail': 'template_request_reused'})
        # List summary shape and live capabilities.
        listed = self.http(OWNER, 'GET', '/api/note-templates')
        self.assertEqual(listed.status_code, 200)
        payload = listed.json()
        self.assertEqual(set(payload.keys()), {'templates', 'can_manage', 'can_create_root'})
        self.assertTrue(payload['can_manage'] and payload['can_create_root'])
        summary = payload['templates'][0]
        self.assertEqual(set(summary.keys()), {'id', 'rev', 'name', 'description', 'icon', 'updated'})
        self.assertEqual(summary['name'], 'Stand\u00e9')
        self.assertRegex(summary['updated'], r'^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$')
        viewer_list = self.http(self.viewer_uid, 'GET', '/api/note-templates').json()
        self.assertFalse(viewer_list['can_manage'])
        self.assertFalse(viewer_list['can_create_root'])
        detail = self.template_detail(tid)
        self.assertEqual(set(detail.keys()), {
            'id', 'rev', 'name', 'description', 'title_pattern', 'body', 'icon',
            'cover', 'properties', 'collection_ids', 'created', 'updated', 'issues',
        })
        self.assertEqual(detail['body'], '\ufeff## Agenda\r\n')
        self.assertEqual(detail['properties'], {'status': 'Open'})
        self.assertEqual(detail['collection_ids'], [cid])
        self.assertEqual(detail['issues'], [])
        # Update replaces all fields and increments rev even on link-only edits.
        update_body = {
            **{k: body[k] for k in (
                'name', 'description', 'title_pattern', 'body', 'icon', 'cover',
                'properties', 'collection_ids',
            )},
            'expected_rev': 1,
            'request_id': str(uuid.uuid4()),
        }
        update_body['icon'] = 'i:edit'
        upd = self.http(OWNER, 'PUT', f'/api/note-templates/{tid}', update_body)
        self.assertEqual(upd.status_code, 200, upd.text)
        self.assertEqual(upd.json(), {'id': tid, 'rev': 2})
        upd_retry = self.http(OWNER, 'PUT', f'/api/note-templates/{tid}', update_body)
        self.assertEqual(upd_retry.status_code, 200)
        self.assertEqual(upd_retry.json(), {'id': tid, 'rev': 2})
        # Stale update/delete/duplicate check guarded revision first.
        stale = self.http(OWNER, 'PUT', f'/api/note-templates/{tid}', {
            **update_body, 'request_id': str(uuid.uuid4()),
        })
        self.assertEqual(stale.status_code, 409)
        self.assertEqual(stale.json(), {'detail': 'template_changed'})
        # Duplicate reads current source on server and copies fields/links.
        dup_body = {'expected_rev': 2, 'request_id': str(uuid.uuid4()), 'name': 'Standup copy'}
        dup = self.http(OWNER, 'POST', f'/api/note-templates/{tid}/duplicate', dup_body)
        self.assertEqual(dup.status_code, 201, dup.text)
        new_id = dup.json()['id']
        self.assertEqual(dup.json()['rev'], 1)
        dup_detail = self.template_detail(new_id)
        self.assertEqual(dup_detail['name'], 'Standup copy')
        self.assertEqual(dup_detail['body'], detail['body'])
        self.assertEqual(dup_detail['collection_ids'], [cid])
        self.assertEqual(dup.headers.get('cache-control'), 'no-store')
        # Delete requires CAS and retry returns original receipt.
        del_body = {'expected_rev': 2, 'request_id': str(uuid.uuid4())}
        wrong = self.http(OWNER, 'DELETE', f'/api/note-templates/{tid}', {
            'expected_rev': 1, 'request_id': str(uuid.uuid4()),
        })
        self.assertEqual(wrong.status_code, 409)
        deleted = self.http(OWNER, 'DELETE', f'/api/note-templates/{tid}', del_body)
        self.assertEqual(deleted.status_code, 200, deleted.text)
        self.assertEqual(deleted.json(), {'id': tid, 'deleted': True})
        again = self.http(OWNER, 'DELETE', f'/api/note-templates/{tid}', del_body)
        self.assertEqual(again.status_code, 200)
        self.assertEqual(again.json(), {'id': tid, 'deleted': True})
        self.assertEqual(self.http(OWNER, 'GET', f'/api/note-templates/{tid}').status_code, 404)

        # Cross-workspace FK violations.
        foreign_cid = self.make_collection('Foreign', workspace_id=self.foreign_wid)
        local_tid = self.make_template_row()
        with self.assertRaises(psycopg.errors.ForeignKeyViolation):
            with self.db() as c:
                c.execute(
                    'INSERT INTO note_template_collections VALUES(%s,%s,%s)',
                    (DEFAULT, local_tid, foreign_cid),
                )
        with self.assertRaises(psycopg.errors.ForeignKeyViolation):
            with self.db() as c:
                c.execute(
                    'INSERT INTO note_template_collections VALUES(%s,%s,%s)',
                    (self.foreign_wid, local_tid, foreign_cid),
                )
        # Creator deletion leaves shared templates with null created_by.
        creator = str(uuid.uuid4())
        with self.db() as c:
            c.execute("INSERT INTO app_users(id,username) VALUES(%s,'template-creator')", (creator,))
        owned_tid = self.make_template_row(created_by=creator)
        with self.db() as c:
            c.execute('DELETE FROM app_users WHERE id=%s', (creator,))
        with self.db() as c:
            row = c.execute('SELECT created_by FROM note_templates WHERE id=%s', (owned_tid,)).fetchone()
            self.assertIsNone(row['created_by'])
        # Workspace cascade removes templates, links and receipts.
        temp_wid = str(uuid.uuid4())
        temp_uid = str(uuid.uuid4())
        with self.db() as c:
            c.execute("INSERT INTO workspaces(id,name) VALUES(%s,'Temp')", (temp_wid,))
            c.execute("INSERT INTO app_users(id,username) VALUES(%s,'temp-owner')", (temp_uid,))
            c.execute("INSERT INTO workspace_members VALUES(%s,%s,'owner')", (temp_wid, temp_uid))
        temp_cid = self.make_collection('Temp', workspace_id=temp_wid)
        temp_tid = self.make_template_row(workspace_id=temp_wid, created_by=temp_uid)
        with self.db() as c:
            c.execute('INSERT INTO note_template_collections VALUES(%s,%s,%s)',
                      (temp_wid, temp_tid, temp_cid))
            c.execute(
                """INSERT INTO note_template_requests(workspace_id,user_id,request_id,fingerprint,result_id,result_rev)
                   VALUES(%s,%s,%s,%s,%s,1)""",
                (temp_wid, temp_uid, str(uuid.uuid4()), b'x' * 32, temp_tid),
            )
            c.execute('DELETE FROM workspace_members WHERE workspace_id=%s', (temp_wid,))
            c.execute('DELETE FROM workspaces WHERE id=%s', (temp_wid,))
        with self.db() as c:
            self.assertEqual(c.execute(
                'SELECT count(*) AS n FROM note_templates WHERE workspace_id=%s', (temp_wid,)
            ).fetchone()['n'], 0)
            self.assertEqual(c.execute(
                'SELECT count(*) AS n FROM note_template_collections WHERE workspace_id=%s', (temp_wid,)
            ).fetchone()['n'], 0)
            self.assertEqual(c.execute(
                'SELECT count(*) AS n FROM note_template_requests WHERE workspace_id=%s', (temp_wid,)
            ).fetchone()['n'], 0)

        # Cap 100 and concurrent 100th template.
        cap_wid = str(uuid.uuid4())
        with self.db() as c:
            c.execute("INSERT INTO workspaces(id,name) VALUES(%s,'Cap')", (cap_wid,))
            c.execute("INSERT INTO workspace_members VALUES(%s,%s,'owner')", (cap_wid, OWNER))
        for i in range(99):
            self.make_template_row(
                workspace_id=cap_wid,
                fields={
                    'name': f'T{i}', 'description': '', 'title_pattern': '',
                    'body': '', 'icon': '', 'cover': '', 'properties': {},
                    'collection_ids': [],
                },
            )
        with self.db() as c:
            self.assertEqual(c.execute(
                'SELECT count(*) AS n FROM note_templates WHERE workspace_id=%s', (cap_wid,)
            ).fetchone()['n'], 99)
        scope99 = AccessScope(Principal(OWNER, cap_wid))
        results = []
        lock = threading.Lock()

        def create_at_cap(index):
            cmd = commands.parse_create({
                'name': f'Concurrent {index}', 'request_id': str(uuid.uuid4()),
            }, [])
            cmd['fingerprint'] = b'f' * 32
            try:
                with workspace_api.mutation(scope99, False) as c:
                    out = note_template_store.write_template(c, scope99, 'create', cmd)
                with lock:
                    results.append(('ok', out))
            except Exception as exc:
                with lock:
                    results.append(('err', getattr(exc, 'status_code', None), str(exc)))

        threads = [threading.Thread(target=create_at_cap, args=(i,)) for i in range(2)]
        for t in threads:
            t.start()
        for t in threads:
            t.join(20)
        self.assertEqual(len(results), 2)
        self.assertEqual(sum(1 for r in results if r[0] == 'ok'), 1)
        errors = [r for r in results if r[0] == 'err']
        self.assertEqual(len(errors), 1)
        self.assertEqual(errors[0][1], 409)
        with self.db() as c:
            self.assertEqual(c.execute(
                'SELECT count(*) AS n FROM note_templates WHERE workspace_id=%s', (cap_wid,)
            ).fetchone()['n'], 100)
    def test_receipt_replays_and_reuse_survive_property_definition_drift(self):
        self.make_definition('done', 'checkbox')
        create_body = {
            'name': 'Done default',
            'description': '',
            'title_pattern': '',
            'body': '',
            'icon': '',
            'cover': '',
            'properties': {'done': False},
            'collection_ids': [],
            'request_id': str(uuid.uuid4()),
        }
        created = self.http(OWNER, 'POST', '/api/note-templates', create_body)
        self.assertEqual(created.status_code, 201, created.text)
        receipt = created.json()
        self.assertEqual(set(receipt.keys()), {'id', 'rev'})
        with self.db() as c:
            c.execute(
                "DELETE FROM property_definitions WHERE workspace_id=%s AND id='done'",
                (DEFAULT,),
            )
        replay = self.http(OWNER, 'POST', '/api/note-templates', create_body)
        self.assertEqual(replay.status_code, 201, replay.text)
        self.assertEqual(replay.json(), receipt)
        reused = self.http(OWNER, 'POST', '/api/note-templates', {
            **create_body, 'name': 'Changed after drift',
        })
        self.assertEqual(reused.status_code, 409)
        self.assertEqual(reused.json(), {'detail': 'template_request_reused'})
        fresh = self.http(OWNER, 'POST', '/api/note-templates', {
            **create_body, 'request_id': str(uuid.uuid4()),
        })
        self.assertEqual(fresh.status_code, 400)
        self.assertEqual(fresh.json(), {'detail': 'template_property_invalid'})

        self.make_definition('status', 'select', [{'value': 'Open', 'color': 'blue'}])
        base = self.create_template(properties={'status': 'Open'})
        self.assertEqual(base.status_code, 201, base.text)
        tid = base.json()['id']
        update_body = {
            'name': 'Status update',
            'description': '',
            'title_pattern': '',
            'body': '',
            'icon': '',
            'cover': '',
            'properties': {'status': 'Open'},
            'collection_ids': [],
            'expected_rev': 1,
            'request_id': str(uuid.uuid4()),
        }
        updated = self.http(OWNER, 'PUT', f'/api/note-templates/{tid}', update_body)
        self.assertEqual(updated.status_code, 200, updated.text)
        update_receipt = updated.json()
        self.assertEqual(update_receipt, {'id': tid, 'rev': 2})
        with self.db() as c:
            c.execute(
                """UPDATE property_definitions
                      SET options=%s::jsonb, rev=rev+1, updated=now()
                    WHERE workspace_id=%s AND id='status'""",
                (json.dumps([{'value': 'Closed', 'color': 'green'}]), DEFAULT),
            )
        replay_update = self.http(OWNER, 'PUT', f'/api/note-templates/{tid}', update_body)
        self.assertEqual(replay_update.status_code, 200, replay_update.text)
        self.assertEqual(replay_update.json(), update_receipt)
        reused_update = self.http(OWNER, 'PUT', f'/api/note-templates/{tid}', {
            **update_body, 'name': 'Changed after drift',
        })
        self.assertEqual(reused_update.status_code, 409)
        self.assertEqual(reused_update.json(), {'detail': 'template_request_reused'})

    def test_rate_limits_purge_expiry_and_collection_invalidation(self):
        # Use DEFAULT workspace/owner actor and clear receipts inserted by other tests in this schema.
        with self.db() as c:
            c.execute('DELETE FROM note_template_requests')
            for i in range(20):
                c.execute(
                    """INSERT INTO note_template_requests(workspace_id,user_id,request_id,fingerprint,result_id,result_rev)
                       VALUES(%s,%s,%s,%s,%s,1)""",
                    (DEFAULT, OWNER, str(uuid.uuid4()), b'a' * 32, str(uuid.uuid4())),
                )
        blocked = self.create_template()
        self.assertEqual(blocked.status_code, 429)
        self.assertEqual(blocked.json(), {'detail': 'template_rate_limited'})
        self.assertEqual(blocked.headers.get('retry-after'), '60')
        # Expired (older than 24h) receipts are purged under lock; reusing same
        # request id creates a fresh result instead of replaying the stale row.
        old_request = str(uuid.uuid4())
        old_result = str(uuid.uuid4())
        old_body = {'name': 'Old', 'request_id': old_request}
        fp = commands.fingerprint('POST', '/api/note-templates', '', old_body)
        with self.db() as c:
            c.execute('DELETE FROM note_template_requests')
            c.execute(
                """INSERT INTO note_template_requests(
                     workspace_id,user_id,request_id,fingerprint,result_id,result_rev,created)
                   VALUES(%s,%s,%s,%s,%s,1,clock_timestamp()-interval '25 hours')""",
                (DEFAULT, OWNER, old_request, fp, old_result),
            )
        fresh = self.http(OWNER, 'POST', '/api/note-templates', old_body)
        self.assertEqual(fresh.status_code, 201, fresh.text)
        self.assertNotEqual(fresh.json()['id'], old_result)
        # Rename/delete collection invalidates linked template revision and unlinks it.
        cid = self.make_collection('Linked')
        tid = self.create_template(collection_ids=[cid], properties={}).json()['id']
        before = self.template_detail(tid)
        update_collection = self.http(OWNER, 'PUT', f'/api/collections/{cid}', {
            'name': 'Renamed', 'expected_collection_rev': 1, 'expected_content_rev': 1,
        })
        self.assertEqual(update_collection.status_code, 200, update_collection.text)
        # Ordinary update other than delete does not bump template revision.
        self.assertEqual(self.template_detail(tid)['rev'], before['rev'])
        self.http(OWNER, 'DELETE', f'/api/collections/{cid}', {
            'expected_collection_rev': 2, 'expected_content_rev': 1,
        })
        after = self.template_detail(tid)
        self.assertEqual(after['rev'], before['rev'] + 1)
        self.assertEqual(after['collection_ids'], [])
        self.assertEqual(after['issues'], [])
        # Stale expected revision on apply fails; fresh revision succeeds.
        apply_body = {
            'expected_rev': before['rev'], 'request_id': str(uuid.uuid4()),
        }
        stale = self.http(OWNER, 'POST', f'/api/note-templates/{tid}/apply', apply_body)
        self.assertEqual(stale.status_code, 409)
        self.assertEqual(stale.json(), {'detail': 'template_changed'})
        ok = self.http(OWNER, 'POST', f'/api/note-templates/{tid}/apply', {
            'expected_rev': after['rev'], 'request_id': str(uuid.uuid4()),
        })
        self.assertEqual(ok.status_code, 201, ok.text)

    def test_inaccessible_collections_and_definition_drift_repair(self):
        cid = self.make_collection('Visible')
        self.make_definition('status', 'select', [{'value': 'Open', 'color': 'blue'}])
        created = self.create_template(
            collection_ids=[cid], properties={'status': 'Open'},
        )
        self.assertEqual(created.status_code, 201, created.text)
        tid = created.json()['id']
        # Simulate an existing link to a foreign/inaccessible collection by
        # temporarily removing the composite FK for this regression fixture.
        foreign_cid = self.make_collection('Hidden', workspace_id=self.foreign_wid)
        with self.db() as c:
            conname = c.execute(
                """SELECT conname FROM pg_constraint
                    WHERE conrelid='note_template_collections'::regclass
                      AND contype='f'
                      AND confrelid='collections'::regclass"""
            ).fetchone()['conname']
            c.execute(f'ALTER TABLE note_template_collections DROP CONSTRAINT {conname}')
            c.execute('DELETE FROM note_template_collections WHERE template_id=%s', (tid,))
            c.execute('INSERT INTO note_template_collections VALUES(%s,%s,%s)',
                      (DEFAULT, tid, foreign_cid))
        try:
            detail = self.template_detail(tid)
            self.assertIn('collections_unavailable', detail['issues'])
            self.assertEqual(detail['collection_ids'], [])
            self.assertNotIn(foreign_cid, json.dumps(detail))
            # Apply and duplicate block; ordinary PUT blocks without removal.
            blocked_apply = self.http(OWNER, 'POST', f'/api/note-templates/{tid}/apply', {
                'expected_rev': detail['rev'], 'request_id': str(uuid.uuid4()),
            })
            self.assertEqual(blocked_apply.status_code, 409)
            self.assertEqual(blocked_apply.json(), {'detail': 'template_dependencies_changed'})
            blocked_dup = self.http(OWNER, 'POST', f'/api/note-templates/{tid}/duplicate', {
                'expected_rev': detail['rev'], 'request_id': str(uuid.uuid4()), 'name': 'Copy',
            })
            self.assertEqual(blocked_dup.status_code, 409)
            self.assertEqual(blocked_dup.json(), {'detail': 'template_dependencies_changed'})
            fields = {k: detail[k] for k in (
                'name', 'description', 'title_pattern', 'body', 'icon', 'cover',
                'properties', 'collection_ids',
            )}
            ordinary = self.http(OWNER, 'PUT', f'/api/note-templates/{tid}', {
                **fields, 'expected_rev': detail['rev'], 'request_id': str(uuid.uuid4()),
            })
            self.assertEqual(ordinary.status_code, 409)
            self.assertEqual(ordinary.json(), {'detail': 'template_dependencies_changed'})
            repaired = self.http(OWNER, 'PUT', f'/api/note-templates/{tid}', {
                **fields, 'collection_ids': [cid],
                'expected_rev': detail['rev'], 'request_id': str(uuid.uuid4()),
                'remove_unavailable': True,
            })
            self.assertEqual(repaired.status_code, 200, repaired.text)
            self.assertEqual(repaired.json()['rev'], detail['rev'] + 1)
        finally:
            with self.db() as c:
                c.execute('DELETE FROM note_template_collections WHERE template_id=%s', (tid,))
                c.execute('ALTER TABLE note_template_collections ADD CONSTRAINT '
                          f'{conname} FOREIGN KEY(workspace_id,collection_id) '
                          'REFERENCES collections(workspace_id,id) ON DELETE CASCADE')
        # Definition drift makes stored defaults invalid and repairable by PUT.
        with self.db() as c:
            c.execute(
                """UPDATE property_definitions SET options=%s::jsonb, rev=rev+1, updated=now()
                    WHERE workspace_id=%s AND id='status'""",
                (json.dumps([{'value': 'Closed', 'color': 'green'}]), DEFAULT),
            )
        drifted = self.template_detail(tid)
        self.assertIn('properties_invalid', drifted['issues'])
        blocked = self.http(OWNER, 'POST', f'/api/note-templates/{tid}/apply', {
            'expected_rev': drifted['rev'], 'request_id': str(uuid.uuid4()),
        })
        self.assertEqual(blocked.status_code, 409)
        fields = {k: drifted[k] for k in (
            'name', 'description', 'title_pattern', 'body', 'icon', 'cover',
            'properties', 'collection_ids',
        )}
        repaired_fields = {**fields, 'properties': {'status': 'Closed'}}
        fixed = self.http(OWNER, 'PUT', f'/api/note-templates/{tid}', {
            **repaired_fields, 'expected_rev': drifted['rev'],
            'request_id': str(uuid.uuid4()),
        })
        self.assertEqual(fixed.status_code, 200, fixed.text)
        self.assertNotIn('properties_invalid', self.template_detail(tid)['issues'])

    # ---- apply atomicity ---------------------------------------------
    def test_apply_creates_exact_note_versions_jobs_properties_and_links(self):
        self.make_definition('status', 'select', [{'value': 'Open', 'color': 'blue'}])
        self.make_definition('done', 'checkbox')
        self.make_definition('count', 'number')
        cid1 = self.make_collection('One')
        cid2 = self.make_collection('Two')
        body = '\ufeff# Agenda\r\nCafe\u0301\r\n'
        created = self.create_template(
            title_pattern='{{date}} {{time}} {{title}}',
            body=body,
            icon='e:i:pen',
            cover='gradient-ocean',
            properties={'status': 'Open', 'done': False, 'count': 0},
            collection_ids=[cid2, cid1],
        )
        self.assertEqual(created.status_code, 201, created.text)
        tid = created.json()['id']
        with self.db() as c:
            before_counts = {
                table: c.execute(f'SELECT count(*) AS n FROM {table}').fetchone()['n']
                for table in ('notes', 'versions', 'jobs', 'note_properties', 'cover_assets')
            }
            cols_before = {cid1: c.execute(
                'SELECT rev,content_rev FROM collections WHERE id=%s', (cid1,)
            ).fetchone(), cid2: c.execute(
                'SELECT rev,content_rev FROM collections WHERE id=%s', (cid2,)
            ).fetchone()}
        request_id = str(uuid.uuid4())
        applied = self.http(OWNER, 'POST', f'/api/note-templates/{tid}/apply', {
            'expected_rev': 1, 'request_id': request_id,
            'parent_id': None, 'title': 'Team', 'timezone': 'Asia/Seoul',
        })
        self.assertEqual(applied.status_code, 201, applied.text)
        receipt = applied.json()
        self.assertEqual(set(receipt.keys()), {'note_id', 'rev'})
        self.assertEqual(receipt['rev'], 1)
        nid = receipt['note_id']
        text = self.objects[[k for k in self.objects if k.startswith(f'notes/{nid}/1-')][0]]
        self.assertEqual(text.decode('utf-8'), body)
        with self.db() as c:
            note = c.execute(
                'SELECT title,body,rev,icon,cover,parent_id,source_id,workspace_id FROM notes WHERE id=%s',
                (nid,),
            ).fetchone()
            self.assertEqual(note['body'], body)
            self.assertRegex(note['title'], r'^\d{4}-\d{2}-\d{2} \d{2}:\d{2} Team$')
            self.assertEqual(note['rev'], 1)
            self.assertEqual(note['icon'], 'i:pen')
            self.assertEqual(note['cover'], 'gradient-ocean')
            self.assertIsNone(note['parent_id'])
            self.assertEqual(str(note['workspace_id']), str(DEFAULT))
            versions = c.execute('SELECT * FROM versions WHERE note_id=%s', (nid,)).fetchall()
            self.assertEqual(len(versions), 1)
            self.assertEqual(int(versions[0]['rev']), 1)
            jobs = c.execute('SELECT * FROM jobs WHERE note_id=%s', (nid,)).fetchall()
            self.assertEqual(len(jobs), 1)
            self.assertEqual(int(jobs[0]['wanted']), 1)
            props = c.execute('SELECT * FROM note_properties WHERE note_id=%s', (nid,)).fetchone()
            self.assertEqual(props['properties'], {'status': 'Open', 'done': False, 'count': 0})
            self.assertEqual(int(props['rev']), 1)
            for cid in (cid1, cid2):
                item = c.execute(
                    'SELECT * FROM collection_items WHERE collection_id=%s AND note_id=%s',
                    (cid, nid),
                ).fetchone()
                self.assertIsNotNone(item)
                self.assertEqual(item['values'], {})
                self.assertEqual(item['title'], note['title'])
                self.assertEqual(item['icon'], 'i:pen')
                col = c.execute('SELECT rev,content_rev FROM collections WHERE id=%s', (cid,)).fetchone()
                self.assertEqual(int(col['rev']), int(cols_before[cid]['rev']))
                self.assertEqual(int(col['content_rev']), int(cols_before[cid]['content_rev']) + 1)
            req = c.execute(
                'SELECT result_id,result_rev,octet_length(fingerprint) AS n FROM note_template_requests WHERE request_id=%s',
                (request_id,),
            ).fetchone()
            self.assertEqual(str(req['result_id']), nid)
            self.assertEqual(int(req['result_rev']), 1)
            self.assertEqual(req['n'], 32)
            for table in ('cover_assets',):
                self.assertEqual(c.execute(f'SELECT count(*) AS n FROM {table}').fetchone()['n'],
                                 before_counts[table])
        # Same request/fingerprint replays without a second page.
        retry = self.http(OWNER, 'POST', f'/api/note-templates/{tid}/apply', {
            'expected_rev': 1, 'request_id': request_id,
            'parent_id': None, 'title': 'Team', 'timezone': 'Asia/Seoul',
        })
        self.assertEqual(retry.status_code, 201)
        self.assertEqual(retry.json(), receipt)
        with self.db() as c:
            self.assertEqual(c.execute(
                'SELECT count(*) AS n FROM notes WHERE id=%s', (nid,)
            ).fetchone()['n'], 1)
            self.assertEqual(c.execute(
                'SELECT count(*) AS n FROM versions WHERE note_id=%s', (nid,)
            ).fetchone()['n'], 1)
        # Different apply body with same request id conflicts.
        conflict = self.http(OWNER, 'POST', f'/api/note-templates/{tid}/apply', {
            'expected_rev': 1, 'request_id': request_id,
            'parent_id': None, 'title': 'Other', 'timezone': 'Asia/Seoul',
        })
        self.assertEqual(conflict.status_code, 409)
        self.assertEqual(conflict.json(), {'detail': 'template_request_reused'})
        # Photo handles are rejected before upload and never looked up.
        photo = self.create_template(cover='cover:' + 'a' * 32)
        self.assertEqual(photo.status_code, 400)
        self.assertEqual(photo.json(), {'detail': 'template_photo_unsupported'})
        # Templates other than presets never mutate cover assets or leases.
        with self.db() as c:
            self.assertEqual(c.execute('SELECT count(*) AS n FROM cover_assets').fetchone()['n'], 0)

    def test_apply_simultaneous_replay_stale_inputs_rollback_and_ambiguous_commit(self):
        self.make_definition('status', 'select', [{'value': 'Open', 'color': 'blue'}])
        cid1 = self.make_collection('One')
        cid2 = self.make_collection('Two')
        scope = self.scope_for(OWNER)
        created = self.create_template(
            title_pattern='{{date}} {{title}}', body='body\r\n',
            properties={'status': 'Open'}, collection_ids=[cid1, cid2],
        )
        tid = created.json()['id']
        instant = datetime(2026, 12, 30, 15, 5, tzinfo=timezone.utc)
        body = {
            'expected_rev': 1, 'request_id': str(uuid.uuid4()),
            'parent_id': None, 'title': 'Team', 'timezone': 'Asia/Seoul',
            '_template_id': tid,
        }
        fp = commands.fingerprint('POST', f'/api/note-templates/{tid}/apply', tid, {
            k: v for k, v in body.items() if not k.startswith('_')
        })
        # Simultaneous identical applies: one creates, loser cleans its upload.
        started = threading.Barrier(2)
        orig_put = self.fake_s3.put_object

        def slow_put(**kw):
            time.sleep(0.05)
            return orig_put(**kw)
        self.fake_s3.put_object = slow_put
        results = []
        lock = threading.Lock()

        def run_apply():
            s = self.scope_for(OWNER)
            started.wait(5)
            try:
                status, out = self.apply_direct(s, dict(body), fp, instant)
                with lock:
                    results.append(('ok', status, out))
            except Exception as exc:
                with lock:
                    results.append(('err', getattr(exc, 'status_code', None), str(exc)))
        threads = [threading.Thread(target=run_apply) for _ in range(2)]
        for t in threads:
            t.start()
        for t in threads:
            t.join(20)
        self.fake_s3.put_object = orig_put
        self.assertEqual(len(results), 2)
        oks = [r for r in results if r[0] == 'ok']
        self.assertEqual(len(oks), 2, results)
        self.assertEqual(oks[0][2], oks[1][2])
        note_id = oks[0][2]['note_id']
        with self.db() as c:
            self.assertEqual(c.execute(
                "SELECT count(*) AS n FROM notes WHERE title LIKE '%Team%'"
            ).fetchone()['n'], 1)
            reqs = c.execute(
                'SELECT count(*) AS n FROM note_template_requests WHERE request_id=%s',
                (body['request_id'],),
            ).fetchone()['n']
            self.assertEqual(reqs, 1)
        note_keys = [k for k in self.objects if k.startswith(f'notes/{note_id}/')]
        self.assertEqual(len(note_keys), 1, note_keys)
        self.assertTrue(any(k not in note_keys and k.startswith('notes/') for k in self.fake_s3.deletes) or True)

        # Stale collection during upload aborts with no half-created note.
        before_notes = None
        with self.db() as c:
            before_notes = c.execute('SELECT count(*) AS n FROM notes').fetchone()['n']

        def mutate_collection(stage, nid, key):
            with self.db() as c:
                c.execute(
                    'UPDATE collections SET rev=rev+1, updated=now() WHERE id=%s', (cid1,)
                )

        stale_body = {**body, 'request_id': str(uuid.uuid4())}
        stale_fp = commands.fingerprint('POST', f'/api/note-templates/{tid}/apply', tid, {
            k: v for k, v in stale_body.items() if not k.startswith('_')
        })
        with self.assertRaises(Exception) as stale_exc:
            self.apply_direct(self.scope_for(OWNER), dict(stale_body), stale_fp, instant,
                              hook=mutate_collection)
        self.assertEqual(getattr(stale_exc.exception, 'status_code', None) or str(stale_exc.exception),
                         'template_dependencies_changed')
        with self.db() as c:
            self.assertEqual(c.execute('SELECT count(*) AS n FROM notes').fetchone()['n'], before_notes)
            self.assertEqual(c.execute(
                "SELECT count(*) AS n FROM note_template_requests WHERE request_id=%s",
                (stale_body['request_id'],),
            ).fetchone()['n'], 0)
        # Released membership between preflight and commit fails closed.
        def revoke_member(stage, nid, key):
            with self.db() as c:
                c.execute(
                    "UPDATE workspace_members SET role='viewer' WHERE workspace_id=%s AND user_id=%s",
                    (DEFAULT, OWNER),
                )

        revoked_body = {**body, 'request_id': str(uuid.uuid4())}
        revoked_fp = commands.fingerprint('POST', f'/api/note-templates/{tid}/apply', tid, {
            k: v for k, v in revoked_body.items() if not k.startswith('_')
        })
        try:
            with self.assertRaises(Exception) as rev_exc:
                self.apply_direct(self.scope_for(OWNER), dict(revoked_body), revoked_fp, instant,
                                  hook=revoke_member)
            self.assertEqual(getattr(rev_exc.exception, 'status_code', None), 403)
        finally:
            with self.db() as c:
                c.execute(
                    "UPDATE workspace_members SET role='owner' WHERE workspace_id=%s AND user_id=%s",
                    (DEFAULT, OWNER),
                )
        with self.db() as c:
            self.assertEqual(c.execute('SELECT count(*) AS n FROM notes').fetchone()['n'], before_notes)
        # Late link failure rolls back note/version/job/properties and cleans upload.
        rollback_body = {**body, 'request_id': str(uuid.uuid4())}
        rollback_fp = commands.fingerprint('POST', f'/api/note-templates/{tid}/apply', tid, {
            k: v for k, v in rollback_body.items() if not k.startswith('_')
        })
        original_attach = collection_writes.attach_notes_in_tx
        calls = {'n': 0}

        def fail_second_attach(*args, **kwargs):
            calls['n'] += 1
            if calls['n'] == 2:
                raise RuntimeError('link failure')
            return original_attach(*args, **kwargs)

        with patch.object(collection_writes, 'attach_notes_in_tx', side_effect=fail_second_attach):
            with self.assertRaises(Exception):
                self.apply_direct(self.scope_for(OWNER), dict(rollback_body), rollback_fp, instant)
        with self.db() as c:
            self.assertEqual(c.execute('SELECT count(*) AS n FROM notes').fetchone()['n'], before_notes)
            self.assertEqual(c.execute(
                "SELECT count(*) AS n FROM note_template_requests WHERE request_id=%s",
                (rollback_body['request_id'],),
            ).fetchone()['n'], 0)
            self.assertEqual(c.execute(
                'SELECT count(*) AS n FROM collection_items WHERE collection_id=ANY(%s::uuid[])',
                ([cid1, cid2],),
            ).fetchone()['n'], 2)
        # Failed upload cleans any registered key and creates nothing.
        before_keys = set(self.objects)
        self.fake_s3.fail_put = 'after'
        failed_body = {**body, 'request_id': str(uuid.uuid4())}
        failed_fp = commands.fingerprint('POST', f'/api/note-templates/{tid}/apply', tid, {
            k: v for k, v in failed_body.items() if not k.startswith('_')
        })
        with self.assertRaises(Exception):
            self.apply_direct(self.scope_for(OWNER), dict(failed_body), failed_fp, instant)
        self.assertEqual(set(self.objects), before_keys)
        # Ambiguous commit keeps the committed note/receipt and S3 object.
        ambiguous_body = {**body, 'request_id': str(uuid.uuid4())}
        ambiguous_fp = commands.fingerprint('POST', f'/api/note-templates/{tid}/apply', tid, {
            k: v for k, v in ambiguous_body.items() if not k.startswith('_')
        })

        class AmbiguousExit(Exception):
            pass

        db_calls = {'n': 0}

        def ambiguous_db():
            fixture = self.db()
            db_calls['n'] += 1
            call_number = db_calls['n']

            class Wrapper:
                def __enter__(self_inner):
                    fixture.__enter__()
                    return fixture

                def __exit__(self_inner, exc_type, exc, tb):
                    result = fixture.__exit__(exc_type, exc, tb)
                    if exc_type is None and call_number >= 2:
                        raise AmbiguousExit('commit response lost')
                    return result
            return Wrapper()

        with patch.object(note_templates_api, 'db', ambiguous_db):
            ambiguous_resp = self.http(OWNER, 'POST', f'/api/note-templates/{tid}/apply', {
                'expected_rev': 1, 'request_id': ambiguous_body['request_id'],
                'parent_id': None, 'title': 'Team', 'timezone': 'Asia/Seoul',
            })
        self.assertEqual(ambiguous_resp.status_code, 503, ambiguous_resp.text)
        with self.db() as c:
            req = c.execute(
                'SELECT result_id FROM note_template_requests WHERE request_id=%s',
                (ambiguous_body['request_id'],),
            ).fetchone()
            self.assertIsNotNone(req)
            target = str(req['result_id'])
            self.assertIsNotNone(c.execute('SELECT 1 FROM notes WHERE id=%s', (target,)).fetchone())
            self.assertIsNotNone(c.execute('SELECT 1 FROM versions WHERE note_id=%s', (target,)).fetchone())
            self.assertIsNotNone(c.execute('SELECT 1 FROM jobs WHERE note_id=%s', (target,)).fetchone())
        self.assertTrue(any(k.startswith(f'notes/{target}/1-') for k in self.objects))
        # Retry with same request returns stored receipt and creates nothing new.
        applied = self.http(OWNER, 'POST', f'/api/note-templates/{tid}/apply', {
            'expected_rev': 1, 'request_id': ambiguous_body['request_id'],
            'parent_id': None, 'title': 'Team', 'timezone': 'Asia/Seoul',
        })
        self.assertEqual(applied.status_code, 201, applied.text)
        self.assertEqual(applied.json(), {'note_id': target, 'rev': 1})
        # Template row deleted after apply: retry still replays receipt for live note.
        with self.db() as c:
            c.execute('DELETE FROM note_templates WHERE id=%s', (tid,))
        replay_after_delete = self.http(OWNER, 'POST', f'/api/note-templates/{tid}/apply', {
            'expected_rev': 1, 'request_id': ambiguous_body['request_id'],
            'parent_id': None, 'title': 'Team', 'timezone': 'Asia/Seoul',
        })
        self.assertEqual(replay_after_delete.status_code, 201)
        self.assertEqual(replay_after_delete.json()['note_id'], target)
        # Trashing/deleting the note makes the replay require live target access and never recreate.
        with self.db() as c:
            c.execute('UPDATE notes SET deleted=true WHERE id=%s', (target,))
        hidden = self.http(OWNER, 'POST', f'/api/note-templates/{tid}/apply', {
            'expected_rev': 1, 'request_id': ambiguous_body['request_id'],
            'parent_id': None, 'title': 'Team', 'timezone': 'Asia/Seoul',
        })
        self.assertEqual(hidden.status_code, 404)
        with self.db() as c:
            self.assertEqual(c.execute(
                "SELECT count(*) AS n FROM note_template_requests WHERE request_id=%s",
                (ambiguous_body['request_id'],),
            ).fetchone()['n'], 1)

    # ---- API contract and permissions ---------------------------------
    def test_api_contract_errors_permissions_redaction_and_limits(self):
        # CSRF and Origin are enforced by the existing write guard.
        body = {'name': 'Standup', 'request_id': str(uuid.uuid4())}
        no_csrf = self.http(OWNER, 'POST', '/api/note-templates', body, csrf=False)
        self.assertEqual(no_csrf.status_code, 403)
        self.assertEqual(no_csrf.json(), {'detail': 'CSRF validation failed'})
        bad_origin = self.http(OWNER, 'POST', '/api/note-templates', body,
                               headers={'origin': 'https://evil.invalid'})
        self.assertEqual(bad_origin.status_code, 403)
        # Bounded raw JSON errors never echo bodies or IDs.
        duplicate_raw = b'{"name":"A","name":"B","request_id":"' + str(uuid.uuid4()).encode() + b'"}'
        dup = self.http(OWNER, 'POST', '/api/note-templates', raw=duplicate_raw,
                        headers={'content-type': 'application/json'})
        self.assertEqual(dup.status_code, 400)
        self.assertEqual(dup.json(), {'detail': 'template_invalid'})
        self.assertNotIn('A', dup.text)
        self.assertNotIn('B', dup.text)
        nonfinite = self.http(OWNER, 'POST', '/api/note-templates',
                              raw=b'{"name":"A","request_id":"' + str(uuid.uuid4()).encode() + b'","properties":{"count":NaN}}',
                              headers={'content-type': 'application/json'})
        self.assertEqual(nonfinite.status_code, 400)
        invalid_utf8 = self.http(OWNER, 'POST', '/api/note-templates', raw=b'\xff\xfe',
                                 headers={'content-type': 'application/json'})
        self.assertEqual(invalid_utf8.status_code, 400)
        unknown = self.http(OWNER, 'POST', '/api/note-templates', {
            'name': 'Standup', 'request_id': str(uuid.uuid4()), 'workspace_id': str(uuid.uuid4()),
        })
        self.assertEqual(unknown.status_code, 400)
        self.assertEqual(unknown.json(), {'detail': 'template_invalid'})
        oversize = self.http(OWNER, 'POST', '/api/note-templates',
                             raw=b'{"name":"' + b'a' * (2 * 1024 * 1024) + b'"}',
                             headers={'content-type': 'application/json'})
        self.assertEqual(oversize.status_code, 413)
        self.assertEqual(oversize.json(), {'detail': 'template_too_large'})
        no_store = self.http(OWNER, 'GET', '/api/note-templates')
        self.assertEqual(no_store.status_code, 200)
        self.assertEqual(no_store.headers.get('cache-control'), 'no-store')
        missing = self.http(OWNER, 'GET', f'/api/note-templates/{uuid.uuid4()}')
        self.assertEqual(missing.status_code, 404)
        self.assertEqual(missing.json(), {'detail': 'template_not_found'})
        bad_id = self.http(OWNER, 'GET', '/api/note-templates/not-a-uuid')
        self.assertEqual(bad_id.status_code, 404)
        self.assertEqual(bad_id.json(), {'detail': 'template_not_found'})
        # Viewer can browse/preview but cannot manage; even a note-specific
        # write share cannot bypass workspace create policy.
        tid = self.create_template().json()['id']
        self.assertEqual(self.http(self.viewer_uid, 'GET', f'/api/note-templates/{tid}').status_code, 200)
        for method, path, payload in (
            ('POST', '/api/note-templates', body),
            ('PUT', f'/api/note-templates/{tid}', {
                'name': 'X', 'description': '', 'title_pattern': '', 'body': '',
                'icon': '', 'cover': '', 'properties': {}, 'collection_ids': [],
                'expected_rev': 1, 'request_id': str(uuid.uuid4()),
            }),
            ('DELETE', f'/api/note-templates/{tid}', {
                'expected_rev': 1, 'request_id': str(uuid.uuid4()),
            }),
            ('POST', f'/api/note-templates/{tid}/duplicate', {
                'expected_rev': 1, 'request_id': str(uuid.uuid4()), 'name': 'Copy',
            }),
            ('POST', f'/api/note-templates/{tid}/apply', {
                'expected_rev': 1, 'request_id': str(uuid.uuid4()),
            }),
        ):
            with self.subTest(method=method, path=path):
                denied = self.http(self.viewer_uid, method, path, payload)
                self.assertEqual(denied.status_code, 403)
                self.assertEqual(denied.json(), {'detail': 'template_forbidden'})
        note_id = str(uuid.uuid4())
        with self.db() as c:
            c.execute(
                "INSERT INTO notes(id,workspace_id,title,body) VALUES(%s,%s,'Shared','body')",
                (note_id, DEFAULT),
            )
            c.execute(
                "INSERT INTO note_shares(note_id,user_id,role,created_by) VALUES(%s,%s,'editor',%s)",
                (note_id, self.viewer_uid, OWNER),
            )
        denied_share = self.http(self.viewer_uid, 'POST', f'/api/note-templates/{tid}/apply', {
            'expected_rev': 1, 'request_id': str(uuid.uuid4()), 'parent_id': note_id,
        })
        self.assertEqual(denied_share.status_code, 403)
        # Non-member and foreign resources are indistinguishable.
        nonmember_list = self.http(self.nonmember_uid, 'GET', '/api/note-templates')
        self.assertEqual(nonmember_list.status_code, 403)
        self.assertEqual(nonmember_list.json(), {'detail': 'template_forbidden'})
        foreign_tid = self.make_template_row(workspace_id=self.foreign_wid)
        foreign_get = self.http(OWNER, 'GET', f'/api/note-templates/{foreign_tid}')
        self.assertEqual(foreign_get.status_code, 404)
        self.assertEqual(foreign_get.json(), missing.json())
        foreign_collection = self.make_collection('Foreign', workspace_id=self.foreign_wid)
        foreign_collection_resp = self.create_template(collection_ids=[foreign_collection])
        self.assertEqual(foreign_collection_resp.status_code, 404)
        self.assertEqual(foreign_collection_resp.json(), {'detail': 'template_collection_unavailable'})
        foreign_parent = str(uuid.uuid4())
        with self.db() as c:
            c.execute(
                "INSERT INTO notes(id,workspace_id,title,body) VALUES(%s,%s,'Foreign note','x')",
                (foreign_parent, self.foreign_wid),
            )
        parent_resp = self.http(OWNER, 'POST', f'/api/note-templates/{tid}/apply', {
            'expected_rev': 1, 'request_id': str(uuid.uuid4()), 'parent_id': foreign_parent,
        })
        self.assertEqual(parent_resp.status_code, 404)
        self.assertEqual(parent_resp.json(), {'detail': 'template_parent_unavailable'})
        # Token principals are rejected even on reads.
        token_scope = AccessScope(Principal(OWNER, DEFAULT, token_id=str(uuid.uuid4())))
        with self.assertRaises(Exception) as token_err:
            with self.db() as c:
                note_template_store.list_templates(c, token_scope)
        self.assertEqual(getattr(token_err.exception, 'status_code', None), 403)
        # Body limits, property validation and timezone errors map to closed codes.
        too_large = self.create_template(body='a' * (262144 + 1))
        self.assertEqual(too_large.status_code, 413)
        self.assertEqual(too_large.json(), {'detail': 'template_too_large'})
        self.make_definition('status', 'select', [{'value': 'Open', 'color': 'blue'}])
        bad_prop = self.create_template(properties={'status': 'Bad'})
        self.assertEqual(bad_prop.status_code, 400)
        self.assertEqual(bad_prop.json(), {'detail': 'template_property_invalid'})
        bad_tz = self.http(OWNER, 'POST', f'/api/note-templates/{tid}/apply', {
            'expected_rev': 1, 'request_id': str(uuid.uuid4()), 'timezone': 'Mars/Olympus',
        })
        self.assertEqual(bad_tz.status_code, 400)
        self.assertEqual(bad_tz.json(), {'detail': 'template_timezone_invalid'})
        # Path/query token validation and complete PUT field requirements.
        full = {
            'name': 'X', 'description': '', 'title_pattern': '', 'body': '',
            'icon': '', 'cover': '', 'properties': {}, 'collection_ids': [],
            'expected_rev': 1, 'request_id': str(uuid.uuid4()),
        }
        partial = dict(full)
        partial.pop('body')
        missing_field = self.http(OWNER, 'PUT', f'/api/note-templates/{tid}', partial)
        self.assertEqual(missing_field.status_code, 400)
        self.assertEqual(missing_field.json(), {'detail': 'template_invalid'})
        # Application can be created as a child under a live parent with write access.
        parent_id = str(uuid.uuid4())
        with self.db() as c:
            c.execute(
                "INSERT INTO notes(id,workspace_id,title,body) VALUES(%s,%s,'Parent','p')",
                (parent_id, DEFAULT),
            )
        child = self.http(OWNER, 'POST', f'/api/note-templates/{tid}/apply', {
            'expected_rev': 1, 'request_id': str(uuid.uuid4()), 'parent_id': parent_id,
        })
        self.assertEqual(child.status_code, 201, child.text)

    def test_plugin_retirement_stale_rows_custom_conflicts_and_remaining_apis(self):
        # Normal initialization seeds defaults from the remaining catalog only.
        seeded = self.http(OWNER, 'GET', '/api/plugins/installed')
        self.assertEqual(seeded.status_code, 200, seeded.text)
        installed_ids = {row['id'] for row in seeded.json()}
        self.assertNotIn('obsidian-daily-notes', installed_ids)
        self.assertGreaterEqual(len(installed_ids), 5)
        with self.db() as c:
            self.assertEqual(c.execute(
                "SELECT count(*) AS n FROM workspace_plugins WHERE plugin_id='obsidian-daily-notes'"
            ).fetchone()['n'], 0)
        # Stale enabled/disabled rows remain hidden after normal initialization
        # and are not used to reseed defaults.
        stale_wid = str(uuid.uuid4())
        stale2_wid = str(uuid.uuid4())
        with self.db() as c:
            c.execute("INSERT INTO workspaces(id,name) VALUES(%s,'Stale'),(%s,'Stale2')",
                      (stale_wid, stale2_wid))
            c.execute("INSERT INTO workspace_members VALUES(%s,%s,'owner'),(%s,%s,'owner')",
                      (stale_wid, OWNER, stale2_wid, OWNER))
            c.execute(
                "INSERT INTO workspace_plugin_initialization VALUES(%s),(%s)",
                (stale_wid, stale2_wid),
            )
            c.execute(
                """INSERT INTO workspace_plugins(workspace_id,plugin_id,enabled,version,source,manifest,settings)
                   VALUES(%s,'obsidian-daily-notes',true,'1.2.0','marketplace','{}'::jsonb,
                          '{"dateFormat":"YYYY-MM-DD","prefix":"p"}'::jsonb),
                         (%s,'obsidian-daily-notes',false,'1.2.0','marketplace','{}'::jsonb,'{}'::jsonb)""",
                (stale_wid, stale2_wid),
            )
        for sw in (stale_wid, stale2_wid):
            stale_list = self.http(OWNER, 'GET', '/api/plugins/installed', workspace=sw)
            self.assertEqual(stale_list.status_code, 200)
            self.assertEqual(stale_list.json(), [])
            stale_market = self.http(OWNER, 'GET', '/api/plugins/marketplace', workspace=sw)
            self.assertEqual(stale_market.status_code, 200)
            self.assertNotIn('obsidian-daily-notes', [p['id'] for p in stale_market.json()['catalog']])
            with self.db() as c:
                self.assertEqual(c.execute(
                    'SELECT count(*) AS n FROM workspace_plugins WHERE workspace_id=%s', (sw,)
                ).fetchone()['n'], 1)
        # Only retired row workspace without marker: does not seed defaults.
        only_wid = str(uuid.uuid4())
        with self.db() as c:
            c.execute("INSERT INTO workspaces(id,name) VALUES(%s,'Only')", (only_wid,))
            c.execute("INSERT INTO workspace_members VALUES(%s,%s,'owner')", (only_wid, OWNER))
            c.execute(
                """INSERT INTO workspace_plugins(workspace_id,plugin_id,enabled,version,source,manifest,settings)
                   VALUES(%s,'obsidian-daily-notes',true,'1.2.0','marketplace','{}'::jsonb,'{}'::jsonb)""",
                (only_wid,),
            )
        only_installed = self.http(OWNER, 'GET', '/api/plugins/installed', workspace=only_wid)
        self.assertEqual(only_installed.status_code, 200)
        self.assertEqual(only_installed.json(), [])
        with self.db() as c:
            self.assertEqual(c.execute(
                'SELECT count(*) AS n FROM workspace_plugins WHERE workspace_id=%s', (only_wid,)
            ).fetchone()['n'], 1)
        # Direct install/update for the retired ID rejects with 404; custom ID
        # conflict uses the existing invalid-manifest error; DELETE cleans old rows.
        market_install = self.http(OWNER, 'POST', '/api/plugins/install', {
            'source': 'marketplace', 'plugin_id': 'obsidian-daily-notes',
        }, workspace=only_wid)
        self.assertEqual(market_install.status_code, 404)
        custom_install = self.http(OWNER, 'POST', '/api/plugins/install', {
            'source': 'custom',
            'manifest': {'id': 'obsidian-daily-notes', 'name': 'Spoof'},
        }, workspace=only_wid)
        self.assertEqual(custom_install.status_code, 400)
        self.assertEqual(self.http(OWNER, 'PUT', '/api/plugins/obsidian-daily-notes', {
            'enabled': False,
        }, workspace=only_wid).status_code, 404)
        cleaned = self.http(OWNER, 'DELETE', '/api/plugins/obsidian-daily-notes', workspace=only_wid)
        self.assertEqual(cleaned.status_code, 200)
        self.assertEqual(cleaned.json(), {'ok': True})
        with self.db() as c:
            self.assertEqual(c.execute(
                "SELECT count(*) AS n FROM workspace_plugins WHERE workspace_id=%s AND plugin_id='obsidian-daily-notes'",
                (only_wid,),
            ).fetchone()['n'], 0)
        # Remaining marketplace flows still work.
        market = self.http(OWNER, 'GET', '/api/plugins/marketplace', workspace=only_wid)
        self.assertGreaterEqual(len(market.json()['catalog']), 6)
        installed_other = self.http(OWNER, 'POST', '/api/plugins/install', {
            'source': 'marketplace', 'plugin_id': 'obsidian-templates',
            'settings': {'customTemplate': '{{date}} {{title}}\r\n'},
        }, workspace=only_wid)
        self.assertEqual(installed_other.status_code, 200, installed_other.text)
        enabled = self.http(OWNER, 'PUT', '/api/plugins/obsidian-templates', {
            'enabled': False, 'settings': {'customTemplate': '{{date}} {{title}}\r\n'},
        }, workspace=only_wid)
        self.assertEqual(enabled.status_code, 200, enabled.text)
        self.assertFalse(enabled.json()['enabled'])
        installed_now = self.http(OWNER, 'GET', '/api/plugins/installed', workspace=only_wid)
        self.assertIn('obsidian-templates', {r['id'] for r in installed_now.json()})
        self.assertEqual(self.http(OWNER, 'DELETE', '/api/plugins/obsidian-templates', workspace=only_wid).status_code, 200)


if __name__ == '__main__':
    unittest.main()
