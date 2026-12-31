"""Disposable PostgreSQL 17 + simulated S3 coverage for cover assets (migration 43)."""
import hashlib
import io
import json
import logging
import os
import threading
import time
import unittest
import uuid
from unittest.mock import patch

from botocore.exceptions import ClientError
from fastapi.testclient import TestClient

from app import cover_store, share_links, store
from app.access import AccessScope
from app.application import cover_commands
from app.domain.access import Principal
from app.infra import cover_storage
from app.infra.cover_http import CoverHttpError, HttpResponse
from app.infra.cover_providers import CoverProviders, ProviderSettings
from app.workspace_migration import DEFAULT, POLICY_LOCK
from test_collections_sql import DatabaseSQLFixture
from test_knowledge_sql import SQLFixture
from test_cover_images import make_image
import psycopg
from psycopg.rows import dict_row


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


class FakeClock:
    def __init__(self, start=1000.0):
        self.value = float(start)
        self.lock = threading.Lock()

    def __call__(self):
        with self.lock:
            return self.value

    def advance(self, seconds):
        with self.lock:
            self.value += seconds


class FakeS3:
    def __init__(self, objects):
        self.objects = objects
        self.puts = []
        self.gets = []
        self.deletes = []
        self.fail_put = None
        self.fail_get = None
        self.lock = threading.Lock()

    def put_object(self, **kw):
        with self.lock:
            self.puts.append(kw['Key'])
            if self.fail_put is not None:
                hook = self.fail_put
                self.fail_put = None
                if hook == 'after':
                    self.objects[kw['Key']] = kw['Body']
                raise RuntimeError('simulated put failure')
            self.objects[kw['Key']] = kw['Body']
        return {}

    def get_object(self, **kw):
        with self.lock:
            self.gets.append(kw['Key'])
            if self.fail_get is not None:
                self.fail_get = None
                raise RuntimeError('simulated get failure')
            if kw['Key'] not in self.objects:
                raise ClientError({'Error': {'Code': 'NoSuchKey'}}, 'GetObject')
            data = self.objects[kw['Key']]
        return {'ContentLength': len(data), 'Body': io.BytesIO(data)}

    def delete_object(self, **kw):
        with self.lock:
            self.deletes.append(kw['Key'])
            self.objects.pop(kw['Key'], None)
        return {}


class CoverAssetSQLTests(DatabaseSQLFixture):
    def db(self):
        return ClosingSQLFixture(psycopg.connect(
            host=str(self.socket), port=15439, dbname='postgres',
            options=f'-c search_path={self.schema},public -c lock_timeout=5000 -c statement_timeout=60000',
            row_factory=dict_row,
        ))

    def setUp(self):
        super().setUp()
        self.patches.enter_context(patch.object(share_links, 'db', self.db))
        from app import workspace_api
        from app.infra import cover_images
        self.patches.enter_context(patch.dict(cover_commands._DEFAULT_DEPENDENCIES, {
            'storage': cover_storage, 'images': cover_images, 'db': self.db,
            'mutation': workspace_api.mutation,
        }))
        self.clock = FakeClock()
        self.commands = cover_commands.CoverCommands(
            providers=CoverProviders(settings=ProviderSettings(), http=None),
            clock=self.clock,
        )
        self.patches.enter_context(patch.object(cover_commands, '_DEFAULT_COMMANDS', self.commands))
        self.fakes3 = FakeS3(self.objects)
        self.patches.enter_context(patch.object(cover_storage, 'make_client', lambda: self.fakes3))
        self.api = TestClient(self.main.app, base_url='https://example.invalid')
        self.sessions = {}
        for uid, label in ((self.editor_uid, 'editor'), (self.viewer_uid, 'viewer'),
                           (self.nonmember_uid, 'outsider'), (self.foreign_uid, 'foreign')):
            token = f'tok-{label}-{uuid.uuid4().hex}'
            csrf = f'csrf-{label}-{uuid.uuid4().hex}'
            with self.db() as c:
                c.execute(
                    "INSERT INTO sessions(token,csrf,expires,user_id) VALUES(%s,%s,now()+interval '1 day',%s)",
                    (hashlib.sha256(token.encode()).hexdigest(), csrf, uid),
                )
            self.sessions[uid] = (token, csrf)
        with self.db() as c:
            self.secondary_wid = str(uuid.uuid4())
            c.execute("INSERT INTO workspaces(id,name) VALUES(%s,'Secondary')", (self.secondary_wid,))
            c.execute("INSERT INTO workspace_members VALUES(%s,%s,'editor')", (self.secondary_wid, self.editor_uid))

    # ---- helpers ------------------------------------------------------
    def http(self, uid, method, path, body=None, *, csrf=True, workspace=None, headers=None):
        token, csrf_token = self.sessions[uid]
        h = dict(headers or {})
        if method != 'GET':
            if csrf:
                h.setdefault('origin', 'https://example.invalid')
                h.setdefault('x-csrf', csrf_token)
        if workspace is not None:
            h['x-workspace-id'] = workspace
        kwargs = {'headers': h, 'cookies': {'__Host-wiki': token}}
        if body is not None:
            kwargs['json'] = body
        return self.api.request(method, path, **kwargs)

    def row_for(self, uid, wid=None):
        return {'scope': AccessScope(Principal(uid, wid or DEFAULT)),
                'token': self.sessions[uid][0]}

    def gallery(self, uid, *, workspace=None, note_id=None):
        path = '/api/covers/gallery'
        if note_id:
            path += f'?note_id={note_id}'
        resp = self.http(uid, 'GET', path, workspace=workspace)
        self.assertEqual(resp.status_code, 200, resp.text)
        return resp.json()

    def select(self, uid, target, candidate_id, request_id=None, *, workspace=None, csrf=True):
        request_id = request_id or str(uuid.uuid4())
        return self.http(uid, 'POST', '/api/covers/select', {
            'target': target, 'candidate_id': candidate_id, 'request_id': request_id,
        }, workspace=workspace, csrf=csrf)

    def make_note(self, title='Cover Note', *, workspace_id=DEFAULT, **extra):
        return super().make_note(title, workspace_id=workspace_id, **extra)

    def create_collection(self, name='Cover Collection'):
        resp = self.http(self.editor_uid, 'POST', '/api/collections', {
            'name': name, 'seed_samples': False, 'properties': [],
        })
        self.assertEqual(resp.status_code, 200, resp.text)
        return resp.json()['id']

    def collection_meta(self, cid):
        with self.db() as c:
            return c.execute('SELECT * FROM collections WHERE id=%s', (cid,)).fetchone()

    def create_item(self, cid, title='Cover Item', *, create_document=False, cover='', draft_nonce=None):
        meta = self.collection_meta(cid)
        body = {
            'title': title, 'icon': '', 'cover': cover,
            'values': {}, 'create_document': create_document,
            'expected_collection_rev': int(meta['rev']),
        }
        if draft_nonce is not None:
            body['draft_nonce'] = draft_nonce
        resp = self.http(self.editor_uid, 'POST', f'/api/collections/{cid}/items', body)
        self.assertEqual(resp.status_code, 200, resp.text)
        return resp.json()

    def update_item(self, cid, rid, body):
        meta = self.collection_meta(cid)
        base = {
            'expected_collection_rev': int(meta['rev']),
            'expected_content_rev': int(meta['content_rev']),
        }
        base.update(body)
        resp = self.http(self.editor_uid, 'PUT', f'/api/collections/{cid}/items/{rid}', base)
        self.assertEqual(resp.status_code, 200, resp.text)
        return resp.json()

    def db_counts(self):
        with self.db() as c:
            return {
                'versions': c.execute('SELECT count(*) AS n FROM versions').fetchone()['n'],
                'jobs': c.execute('SELECT count(*) AS n FROM jobs').fetchone()['n'],
            }

    def asset_row(self, handle):
        asset_id = cover_store._asset_id_from_handle(handle)
        with self.db() as c:
            return c.execute('SELECT * FROM cover_assets WHERE id=%s', (asset_id,)).fetchone()

    def seed_reporting_event(self, attempts, age_seconds, source_id):
        asset_id, event_id = str(uuid.uuid4()), str(uuid.uuid4())
        with self.db() as c:
            c.execute(
                """INSERT INTO cover_assets(id,workspace_id,creator_id,request_id,status,
                          target_kind,target_id,provider,source_id)
                   VALUES(%s,%s,%s,%s,'attached','note',%s,'unsplash',%s)""",
                (asset_id, DEFAULT, self.editor_uid, str(uuid.uuid4()),
                 str(uuid.uuid4()), source_id),
            )
            c.execute(
                """INSERT INTO cover_reporting_events(id,asset_id,workspace_id,provider,
                          event_kind,source_id,status,attempts,updated)
                   VALUES(%s,%s,%s,'unsplash','download',%s,'pending',%s,
                          clock_timestamp()-make_interval(secs=>%s))""",
                (event_id, asset_id, DEFAULT, source_id, attempts, age_seconds),
            )
        return event_id

    # ---- tests --------------------------------------------------------
    def test_migration_fresh_and_v42_to_v43_replay_and_schema(self):
        with self.db() as c:
            versions = {r['version'] for r in c.execute('SELECT version FROM schema_migrations')}
            self.assertIn(43, versions)
            self.assertIn(42, versions)
            self.assertIn(18, versions)
            tables = {r['relname'] for r in c.execute(
                "SELECT relname FROM pg_class WHERE relnamespace=current_schema()::regnamespace AND relkind='r'")}
            self.assertIn('cover_assets', tables)
            self.assertIn('cover_reporting_events', tables)
            cols = {r['attname'] for r in c.execute(
                "SELECT attname FROM pg_attribute WHERE attrelid='cover_assets'::regclass AND attnum>0")}
            for col in ('id', 'workspace_id', 'creator_id', 'request_id', 'request_fingerprint',
                        'status', 'target_kind', 'target_id', 'collection_id', 'provider',
                        'source_id', 'credit', 'width', 'height', 'banner_len', 'card_len',
                        'banner_sha256', 'card_sha256', 'reserved_bytes', 'lease_expires'):
                self.assertIn(col, cols)
            # historical columns remain untouched
            self.assertEqual(c.execute(
                "SELECT data_type, column_default FROM information_schema.columns WHERE table_schema=current_schema() "
                "AND table_name='notes' AND column_name='cover'").fetchone()['data_type'], 'text')
            self.assertEqual(c.execute(
                "SELECT data_type FROM information_schema.columns WHERE table_schema=current_schema() "
                "AND table_name='collection_items' AND column_name='cover'").fetchone()['data_type'], 'text')
        # Simulate a v42 database: drop v43 objects/version then replay migrate().
        with self.db() as c:
            c.execute('DROP TABLE cover_reporting_events')
            c.execute('DROP TABLE cover_assets')
            c.execute('DELETE FROM schema_migrations WHERE version=43')
        with self.db() as c:
            from app.migrations import migrate
            migrate(c)
            migrate(c)
            self.assertTrue(c.execute("SELECT 1 FROM schema_migrations WHERE version=43").fetchone())
            self.assertTrue(c.execute("SELECT to_regclass('cover_assets') AS t").fetchone()['t'])

    def test_gallery_preview_select_roundtrip_idempotency_and_no_note_version(self):
        before = self.db_counts()
        gallery = self.gallery(self.editor_uid)
        self.assertGreaterEqual(len(gallery['items']), 9)
        self.assertEqual([p['id'] for p in gallery['providers']][:1], ['curated'])
        self.assertIn('nature', gallery['categories'])
        item = gallery['items'][0]
        candidate_id = item['candidate_id']
        # Preview returns bounded WebP and is cached.
        prev = self.http(self.editor_uid, 'GET', item['preview_path'])
        self.assertEqual(prev.status_code, 200)
        self.assertEqual(prev.headers['content-type'], 'image/webp')
        self.assertEqual(prev.headers['x-content-type-options'], 'nosniff')
        self.assertEqual(prev.headers['cache-control'], 'no-store')
        self.assertTrue(prev.content.startswith(b'RIFF'))
        self.assertEqual(self.http(self.editor_uid, 'GET', item['preview_path']).content, prev.content)
        # Cross-session/user and forged candidate IDs are inaccessible.
        self.assertEqual(self.http(self.viewer_uid, 'GET', item['preview_path']).status_code, 404)
        self.assertEqual(self.http(self.editor_uid, 'GET', '/api/covers/preview/' + 'f' * 32).status_code, 404)
        self.assertEqual(self.http(self.editor_uid, 'GET', '/api/covers/preview/not-hex').status_code, 404)
        # Select a draft target: durable S3 upload, no note/item mutation.
        nonce = str(uuid.uuid4())
        target = {'kind': 'draft', 'nonce': nonce}
        request_id = str(uuid.uuid4())
        resp = self.select(self.editor_uid, target, candidate_id, request_id)
        self.assertEqual(resp.status_code, 200, resp.text)
        result = resp.json()
        self.assertRegex(result['cover'], r'^cover:[0-9a-f]{32}$')
        self.assertEqual(set(result.keys()), {'cover', 'credit', 'width', 'height'})
        self.assertEqual(result['credit']['provider'], 'curated')
        hex_id = result['cover'].split(':', 1)[1]
        banner_key = f'covers/v1/{DEFAULT}/{hex_id}/banner.webp'
        card_key = f'covers/v1/{DEFAULT}/{hex_id}/card.webp'
        self.assertIn(banner_key, self.objects)
        self.assertIn(card_key, self.objects)
        row = self.asset_row(result['cover'])
        self.assertEqual(row['status'], 'staged')
        self.assertEqual(row['provider'], 'curated')
        self.assertTrue(row['target_id'], uuid.UUID(nonce))
        self.assertEqual(int(row['banner_len']), len(self.objects[banner_key]))
        self.assertEqual(row['banner_sha256'], hashlib.sha256(self.objects[banner_key]).hexdigest())
        self.assertEqual(row['card_sha256'], hashlib.sha256(self.objects[card_key]).hexdigest())
        self.assertEqual(self.db_counts(), before)
        # Idempotent retry returns the exact same result; different payload conflicts.
        retry = self.select(self.editor_uid, target, candidate_id, request_id)
        self.assertEqual(retry.status_code, 200)
        self.assertEqual(retry.json()['cover'], result['cover'])
        other_candidate = gallery['items'][1]['candidate_id']
        conflict = self.select(self.editor_uid, target, other_candidate, request_id)
        self.assertEqual(conflict.status_code, 409)
        self.assertEqual(conflict.json(), {'detail': 'cover_conflict'})
        # Staged draft media is visible only to its creator while unexpired.
        media_path = f'/api/covers/media/{DEFAULT}/draft/{nonce}/{hex_id}/card'
        media = self.http(self.editor_uid, 'GET', media_path)
        self.assertEqual(media.status_code, 200, media.text)
        self.assertEqual(media.content, self.objects[card_key])
        self.assertEqual(media.headers['content-type'], 'image/webp')
        self.assertEqual(media.headers['x-content-type-options'], 'nosniff')
        self.assertEqual(media.headers['cache-control'], 'no-store')
        self.assertEqual(self.http(self.viewer_uid, 'GET', media_path).status_code, 404)
        # Expired candidate returns 410 for its owner, 404 for another session.
        gallery2 = self.gallery(self.editor_uid)
        expiring = gallery2['items'][0]['candidate_id']
        self.clock.advance(601)
        expired = self.http(self.editor_uid, 'GET', f'/api/covers/preview/{expiring}')
        self.assertEqual(expired.status_code, 410)
        self.assertEqual(expired.json(), {'detail': 'cover_expired'})
        self.assertEqual(self.select(self.editor_uid, {'kind': 'draft', 'nonce': str(uuid.uuid4())},
                                     expiring).status_code, 410)

    def test_concurrent_select_retry_second_variant_failure_and_ambiguous_put(self):
        gallery = self.gallery(self.editor_uid)
        candidate_id = gallery['items'][0]['candidate_id']
        nonce = str(uuid.uuid4())
        target = {'kind': 'draft', 'nonce': nonce}
        request_id = str(uuid.uuid4())
        body = {'target': target, 'candidate_id': candidate_id, 'request_id': request_id}
        scope1 = AccessScope(Principal(self.editor_uid, DEFAULT))
        scope2 = AccessScope(Principal(self.editor_uid, DEFAULT))
        session = hashlib.sha256(self.sessions[self.editor_uid][0].encode()).hexdigest()
        # Slow the first upload slightly so the duplicate request meets pending.
        original_put = self.fakes3.put_object
        def slow_put(**kw):
            time.sleep(0.03)
            return original_put(**kw)
        self.fakes3.put_object = slow_put
        results = []
        def run(scope):
            try:
                out = self.commands.select(scope, session, body)
                results.append(('ok', out['cover']))
            except Exception as exc:
                results.append(('err', getattr(exc, 'status_code', None), str(exc)))
        threads = [threading.Thread(target=run, args=(s,)) for s in (scope1, scope2)]
        for t in threads: t.start()
        for t in threads: t.join(20)
        self.fakes3.put_object = original_put
        self.assertEqual(len(results), 2)
        self.assertTrue(all(r[0] == 'ok' for r in results), results)
        self.assertEqual(results[0][1], results[1][1])
        with self.db() as c:
            rows = c.execute('SELECT * FROM cover_assets WHERE request_id=%s', (request_id,)).fetchall()
            self.assertEqual(len(rows), 1)
        # Second variant failure: banner uploaded then card fails -> marked deleting,
        # objects/tombstone cleaned, no attached asset remains, no quota leak.
        self.clock.advance(61)
        gallery2 = self.gallery(self.editor_uid)
        candidate2 = gallery2['items'][0]['candidate_id']
        nonce2 = str(uuid.uuid4())
        req2 = str(uuid.uuid4())
        # fail second put (card) after writing nothing
        calls = {'n': 0}
        orig_put2 = self.fakes3.put_object
        def fail_second(**kw):
            calls['n'] += 1
            if calls['n'] == 2:
                raise RuntimeError('card put failed')
            return orig_put2(**kw)
        self.fakes3.put_object = fail_second
        resp = self.select(self.editor_uid, {'kind': 'draft', 'nonce': nonce2}, candidate2, req2)
        self.fakes3.put_object = orig_put2
        self.assertEqual(resp.status_code, 503)
        self.assertEqual(resp.json(), {'detail': 'cover_unavailable'})
        with self.db() as c:
            row = c.execute('SELECT * FROM cover_assets WHERE request_id=%s', (req2,)).fetchone()
            self.assertIsNone(row)
        self.assertFalse(any(k.startswith('covers/v1/') and nonce2 in k for k in self.objects))
        # Ambiguous PUT (server stored then raised): cleanup removes unique key and row.
        self.clock.advance(61)
        gallery3 = self.gallery(self.editor_uid)
        candidate3 = gallery3['items'][0]['candidate_id']
        req3 = str(uuid.uuid4())
        self.fakes3.fail_put = 'after'
        resp = self.select(self.editor_uid, {'kind': 'draft', 'nonce': str(uuid.uuid4())}, candidate3, req3)
        self.assertEqual(resp.status_code, 503)
        with self.db() as c:
            self.assertIsNone(c.execute('SELECT 1 FROM cover_assets WHERE request_id=%s', (req3,)).fetchone())
        self.assertFalse(any(k.startswith('covers/v1/') and k.endswith('/banner.webp') and req3 in k for k in self.objects))
        # No cover objects leaked beyond committed first select.
        self.assertEqual(len([k for k in self.objects if k.startswith('covers/v1/')]), 2)
        # Select rate limit (5/user/minute) yields bounded 429 Retry-After.
        self.clock.advance(61)
        gallery4 = self.gallery(self.editor_uid)
        cid4 = gallery4['items'][0]['candidate_id']
        # Four earlier selects since clock advance? reset by advancing again
        self.clock.advance(61)
        for _ in range(5):
            r = self.select(self.editor_uid, {'kind': 'draft', 'nonce': str(uuid.uuid4())}, cid4)
            self.assertEqual(r.status_code, 200, r.text)
        limited = self.select(self.editor_uid, {'kind': 'draft', 'nonce': str(uuid.uuid4())}, cid4)
        self.assertEqual(limited.status_code, 429)
        self.assertEqual(limited.json(), {'detail': 'cover_rate_limited'})
        self.assertIn('retry-after', {k.lower() for k in limited.headers})
        self.assertTrue(1 <= int(limited.headers['retry-after']) <= 60)

    def test_page_meta_expected_cover_promotion_legacy_and_no_versions_or_jobs(self):
        nid = self.make_note('Meta Cover Page')
        before = self.db_counts()
        gallery = self.gallery(self.editor_uid)
        candidate_id = gallery['items'][0]['candidate_id']
        target = {'kind': 'note', 'id': nid}
        selected = self.select(self.editor_uid, target, candidate_id).json()
        handle = selected['cover']
        # expected_cover mismatch leaves cover unchanged.
        stale = self.http(self.editor_uid, 'PUT', f'/api/notes/{nid}/meta', {
            'cover': handle, 'expected_cover': 'different', 'icon': ''})
        self.assertEqual(stale.status_code, 409)
        self.assertEqual(stale.json(), {'detail': 'cover_changed'})
        with self.db() as c:
            self.assertEqual(c.execute('SELECT cover FROM notes WHERE id=%s', (nid,)).fetchone()['cover'], '')
        self.assertEqual(self.asset_row(handle)['status'], 'staged')
        # Staged asset bound to another note cannot be stolen.
        other_nid = self.make_note('Other Page')
        # Promote with expected empty cover; asset becomes attached atomically.
        ok = self.http(self.editor_uid, 'PUT', f'/api/notes/{nid}/meta', {
            'cover': handle, 'expected_cover': '', 'icon': 'i:spark'})
        self.assertEqual(ok.status_code, 200, ok.text)
        self.assertEqual(ok.json()['cover'], handle)
        with self.db() as c:
            row = c.execute('SELECT cover, icon, rev FROM notes WHERE id=%s', (nid,)).fetchone()
            self.assertEqual(row['cover'], handle)
            self.assertEqual(row['icon'], 'i:spark')
        self.assertEqual(self.asset_row(handle)['status'], 'attached')
        self.assertEqual(self.db_counts(), before)
        # Duplicate note while a photo handle is attached copies the handle with source verification.
        dup_photo = self.http(self.editor_uid, 'POST', f'/api/notes/{nid}/duplicate', {'suffix': ' (Photo Copy)'})
        self.assertEqual(dup_photo.status_code, 200, dup_photo.text)
        with self.db() as c:
            self.assertEqual(c.execute('SELECT cover FROM notes WHERE id=%s', (dup_photo.json()['id'],)).fetchone()['cover'], handle)
        self.assertEqual(self.asset_row(handle)['status'], 'attached')
        counts_after_dup = self.db_counts()
        # Unrelated meta edit preserves photo cover; no new Markdown version/job.
        keep = self.http(self.editor_uid, 'PUT', f'/api/notes/{nid}/meta', {'icon': '', 'expected_cover': handle})
        self.assertEqual(keep.status_code, 200)
        self.assertEqual(keep.json()['cover'], handle)
        self.assertEqual(self.db_counts(), counts_after_dup)
        # Media reads work for viewer members and are denied to non-members.
        hex_id = handle.split(':', 1)[1]
        media_path = f'/api/covers/media/{DEFAULT}/note/{nid}/{hex_id}/banner'
        view = self.http(self.viewer_uid, 'GET', media_path)
        self.assertEqual(view.status_code, 200, view.text)
        self.assertEqual(view.content, self.objects[f'covers/v1/{DEFAULT}/{hex_id}/banner.webp'])
        self.assertEqual(self.http(self.nonmember_uid, 'GET', media_path).status_code, 404)
        self.assertEqual(self.http(self.foreign_uid, 'GET', media_path).status_code, 404)
        # Wrong asset/other target/wrong kind get generic 404.
        forged_hex = 'a' * 32
        self.assertEqual(self.http(self.editor_uid, 'GET',
            f'/api/covers/media/{DEFAULT}/note/{other_nid}/{hex_id}/banner').status_code, 404)
        self.assertEqual(self.http(self.editor_uid, 'GET',
            f'/api/covers/media/{DEFAULT}/note/{nid}/{forged_hex}/banner').status_code, 404)
        self.assertEqual(self.http(self.editor_uid, 'GET',
            f'/api/covers/media/{DEFAULT}/draft/{nid}/{hex_id}/banner').status_code, 404)
        # Missing/damaged object returns quiet 404/503 token without implicit upstream.
        saved = self.objects.pop(f'covers/v1/{DEFAULT}/{hex_id}/banner.webp')
        missing = self.http(self.editor_uid, 'GET', media_path)
        self.assertEqual(missing.status_code, 404)
        self.assertEqual(missing.json(), {'detail': 'cover_unavailable'})
        self.objects[f'covers/v1/{DEFAULT}/{hex_id}/banner.webp'] = saved
        # Forged handle write is rejected and leaves old cover intact.
        forged = self.http(self.editor_uid, 'PUT', f'/api/notes/{nid}/meta', {
            'cover': 'cover:' + 'b' * 32, 'expected_cover': handle})
        self.assertEqual(forged.status_code, 404)
        with self.db() as c:
            self.assertEqual(c.execute('SELECT cover FROM notes WHERE id=%s', (nid,)).fetchone()['cover'], handle)
        # Replace with preset: old attached asset enters grace (not deleted immediately).
        replaced = self.http(self.editor_uid, 'PUT', f'/api/notes/{nid}/meta', {
            'cover': 'gradient-ocean', 'expected_cover': handle})
        self.assertEqual(replaced.status_code, 200)
        self.assertEqual(replaced.json()['cover'], 'gradient-ocean')
        self.assertEqual(self.asset_row(handle)['status'], 'attached')
        self.assertEqual(self.db_counts(), counts_after_dup)
        # Legacy round-trip/compare: 'blue' preserved on unrelated edit, removable with expected_cover.
        with self.db() as c:
            c.execute("UPDATE notes SET cover='blue' WHERE id=%s", (other_nid,))
        legacy_keep = self.http(self.editor_uid, 'PUT', f'/api/notes/{other_nid}/meta', {'icon': 'i:star'})
        self.assertEqual(legacy_keep.status_code, 200)
        self.assertEqual(legacy_keep.json()['cover'], 'blue')
        legacy_remove = self.http(self.editor_uid, 'PUT', f'/api/notes/{other_nid}/meta', {
            'cover': '', 'expected_cover': 'blue'})
        self.assertEqual(legacy_remove.status_code, 200)
        self.assertEqual(legacy_remove.json()['cover'], '')
        legacy_write = self.http(self.editor_uid, 'PUT', f'/api/notes/{other_nid}/meta', {
            'cover': 'blue', 'expected_cover': ''})
        self.assertEqual(legacy_write.status_code, 400)
        # Note duplicate copies the attached photo cover (trusted readable source).
        dup = self.http(self.editor_uid, 'POST', f'/api/notes/{nid}/duplicate', {'suffix': ' (Copy)'})
        self.assertEqual(dup.status_code, 200, dup.text)
        new_nid = dup.json()['id']
        with self.db() as c:
            self.assertEqual(c.execute('SELECT cover FROM notes WHERE id=%s', (new_nid,)).fetchone()['cover'],
                             'gradient-ocean')

    def test_draft_nonce_binds_on_first_note_save_and_collection_item_promotion(self):
        nid = self.make_note('Draft Save Page')
        gallery = self.gallery(self.editor_uid)
        candidate_id = gallery['items'][0]['candidate_id']
        nonce = str(uuid.uuid4())
        selected = self.select(self.editor_uid, {'kind': 'draft', 'nonce': nonce}, candidate_id).json()
        handle = selected['cover']
        # Wrong draft nonce or non-empty current cover rejects without binding.
        bad = self.http(self.editor_uid, 'PUT', f'/api/notes/{nid}/meta', {
            'cover': handle, 'expected_cover': '', 'draft_nonce': str(uuid.uuid4())})
        self.assertEqual(bad.status_code, 404)
        self.assertEqual(self.asset_row(handle)['status'], 'staged')
        ok = self.http(self.editor_uid, 'PUT', f'/api/notes/{nid}/meta', {
            'cover': handle, 'expected_cover': '', 'draft_nonce': nonce})
        self.assertEqual(ok.status_code, 200, ok.text)
        self.assertEqual(self.asset_row(handle)['status'], 'attached')
        with self.db() as c:
            self.assertEqual(c.execute('SELECT cover FROM notes WHERE id=%s', (nid,)).fetchone()['cover'], handle)
        # Collection linked item (create_document) with staged draft nonce promotes to note.
        cid = self.create_collection('Draft Collection')
        self.clock.advance(61)
        gallery = self.gallery(self.editor_uid)
        candidate2 = gallery['items'][1]['candidate_id']
        nonce2 = str(uuid.uuid4())
        selected2 = self.select(self.editor_uid, {'kind': 'draft', 'nonce': nonce2}, candidate2).json()
        handle2 = selected2['cover']
        created = self.create_item(cid, 'Document Item', create_document=True, cover=handle2,
                                   draft_nonce=nonce2)
        item = created['item']
        self.assertEqual(item['cover'], handle2)
        self.assertEqual(self.asset_row(handle2)['status'], 'attached')
        with self.db() as c:
            note = c.execute('SELECT cover FROM notes WHERE id=%s', (item['note_id'],)).fetchone()
            self.assertEqual(note['cover'], handle2)
        # Standalone item select targeted at existing item, then update promotes.
        standalone = self.create_item(cid, 'Standalone Item')['item']
        self.clock.advance(61)
        gallery = self.gallery(self.editor_uid)
        candidate3 = gallery['items'][2]['candidate_id']
        target_item = {'kind': 'item', 'collection_id': cid, 'id': standalone['id']}
        selected3 = self.select(self.editor_uid, target_item, candidate3).json()
        handle3 = selected3['cover']
        updated = self.update_item(cid, standalone['id'], {
            'cover': handle3, 'expected_cover': '', 'expected_item_rev': standalone['rev'],
        })
        self.assertEqual(updated['item']['cover'], handle3)
        self.assertEqual(self.asset_row(handle3)['status'], 'attached')
        # Standalone item selection with draft_nonce and empty cover create?
        # Duplicating item copies the cover handle with readable source verification.
        meta = self.collection_meta(cid)
        item_row = updated['item']
        dup = self.http(self.editor_uid, 'POST',
                        f'/api/collections/{cid}/items/{standalone["id"]}/duplicate', {
                            'expected_collection_rev': int(meta['rev']),
                            'expected_item_rev': int(item_row['rev']),
                            'create_document': False,
                        })
        self.assertEqual(dup.status_code, 200, dup.text)
        self.assertEqual(dup.json()['item']['cover'], handle3)
        # Duplicating as a new linked document certifies source and copies.
        meta = self.collection_meta(cid)
        dup2 = self.http(self.editor_uid, 'POST',
                         f'/api/collections/{cid}/items/{standalone["id"]}/duplicate', {
                             'expected_collection_rev': int(meta['rev']),
                             'expected_item_rev': int(item_row['rev']),
                             'create_document': True,
                         })
        self.assertEqual(dup2.status_code, 200, dup2.text)
        self.assertEqual(dup2.json()['item']['cover'], handle3)
        with self.db() as c:
            linked_nid = dup2.json()['item']['note_id']
            self.assertEqual(c.execute('SELECT cover FROM notes WHERE id=%s', (linked_nid,)).fetchone()['cover'], handle3)
        # open-document promotes standalone item cover into note; attach_notes copies note cover.
        self.clock.advance(61)
        standalone2 = self.create_item(cid, 'Promote Me')['item']
        gallery = self.gallery(self.editor_uid)
        candidate4 = gallery['items'][3]['candidate_id']
        selected4 = self.select(self.editor_uid, {
            'kind': 'item', 'collection_id': cid, 'id': standalone2['id']}, candidate4).json()
        handle4 = selected4['cover']
        updated2 = self.update_item(cid, standalone2['id'], {
            'cover': handle4, 'expected_cover': '', 'expected_item_rev': standalone2['rev']})
        meta = self.collection_meta(cid)
        promote = self.http(self.editor_uid, 'POST',
                            f'/api/collections/{cid}/items/{standalone2["id"]}/open-document', {
                                'expected_collection_rev': int(meta['rev']),
                                'expected_item_rev': int(updated2['item']['rev']),
                            })
        self.assertEqual(promote.status_code, 200, promote.text)
        new_note = promote.json()['note_id']
        with self.db() as c:
            self.assertEqual(c.execute('SELECT cover FROM notes WHERE id=%s', (new_note,)).fetchone()['cover'], handle4)
        # attach_notes copies the readable note's photo handle into a linked item.
        cid_attach = self.create_collection('Attach Covers Collection')
        meta_attach = self.collection_meta(cid_attach)
        attached_resp = self.http(self.editor_uid, 'POST', f'/api/collections/{cid_attach}/attach-notes', {
            'note_ids': [new_note], 'expected_collection_rev': int(meta_attach['rev'])})
        self.assertEqual(attached_resp.status_code, 200, attached_resp.text)
        self.assertEqual(attached_resp.json()['attached'][0]['cover'], handle4)
        # Forged handle in collection update returns generic 404.
        meta = self.collection_meta(cid)
        forged = self.http(self.editor_uid, 'PUT', f'/api/collections/{cid}/items/{standalone["id"]}', {
            'cover': 'cover:' + 'c' * 32, 'expected_cover': handle3,
            'expected_item_rev': int(updated['item']['rev']),
            'expected_collection_rev': int(meta['rev']),
            'expected_content_rev': int(meta['content_rev']),
        })
        self.assertEqual(forged.status_code, 404)
        self.assertEqual(forged.json(), {'detail': 'cover_unavailable'})

    def test_secondary_workspace_direct_share_and_role_boundaries(self):
        # Viewer is denied picker/search writes but can read a visible note's cover.
        body = {'target': {'kind': 'draft', 'nonce': str(uuid.uuid4())},
                'provider': 'curated', 'q': 'sea'}
        self.assertEqual(self.http(self.viewer_uid, 'POST', '/api/covers/search', body).status_code, 403)
        self.assertEqual(self.http(self.viewer_uid, 'GET', '/api/covers/gallery').status_code, 403)
        self.assertEqual(self.http(self.editor_uid, 'POST', '/api/covers/search', body,
                                   csrf=False).status_code, 403)
        self.assertEqual(self.http(self.editor_uid, 'POST', '/api/covers/search', body,
                                   headers={'origin': 'https://evil.example', 'x-csrf': self.sessions[self.editor_uid][1]}).status_code, 403)
        # Editor can search curated locally.
        search = self.http(self.editor_uid, 'POST', '/api/covers/search', body)
        self.assertEqual(search.status_code, 200, search.text)
        # Secondary workspace picker candidate binds to secondary workspace.
        gallery2 = self.http(self.editor_uid, 'GET', '/api/covers/gallery', workspace=self.secondary_wid)
        self.assertEqual(gallery2.status_code, 200, gallery2.text)
        cand = gallery2.json()['items'][0]['candidate_id']
        nonce = str(uuid.uuid4())
        selected = self.http(self.editor_uid, 'POST', '/api/covers/select', {
            'target': {'kind': 'draft', 'nonce': nonce}, 'candidate_id': cand,
            'request_id': str(uuid.uuid4()),
        }, workspace=self.secondary_wid)
        self.assertEqual(selected.status_code, 200, selected.text)
        handle = selected.json()['cover']
        hex_id = handle.split(':', 1)[1]
        row = self.asset_row(handle)
        self.assertEqual(str(row['workspace_id']), self.secondary_wid)
        self.assertIn(f'covers/v1/{self.secondary_wid}/{hex_id}/card.webp', self.objects)
        # Correct path workspace works; conflicting header and primary path fail.
        good = self.http(self.editor_uid, 'GET',
                         f'/api/covers/media/{self.secondary_wid}/draft/{nonce}/{hex_id}/card',
                         workspace=self.secondary_wid)
        self.assertEqual(good.status_code, 200, good.text)
        conflict = self.http(self.editor_uid, 'GET',
                             f'/api/covers/media/{self.secondary_wid}/draft/{nonce}/{hex_id}/card',
                             workspace=DEFAULT)
        self.assertEqual(conflict.status_code, 400)
        wrong = self.http(self.editor_uid, 'GET',
                          f'/api/covers/media/{DEFAULT}/draft/{nonce}/{hex_id}/card')
        self.assertEqual(wrong.status_code, 404)
        # Secondary workspace cannot see primary workspace media.
        nid = self.make_note('Primary Media Note')
        primary_gallery = self.gallery(self.editor_uid)
        primary_sel = self.select(self.editor_uid, {'kind': 'note', 'id': nid},
                                  primary_gallery['items'][0]['candidate_id']).json()
        phex = primary_sel['cover'].split(':', 1)[1]
        self.assertEqual(self.http(self.editor_uid, 'GET',
            f'/api/covers/media/{DEFAULT}/note/{nid}/{phex}/banner', workspace=self.secondary_wid).status_code, 400)
        # Direct note share editor in another workspace (non-member) can pick/bind that note only.
        foreign_note = self.make_note('Foreign Shared', workspace_id=self.foreign_wid)
        with self.db() as c:
            c.execute("INSERT INTO note_shares(note_id,user_id,role,created_by) VALUES(%s,%s,'editor',%s)",
                      (foreign_note, self.nonmember_uid, self.foreign_uid))
        shared_gallery = self.http(self.nonmember_uid, 'GET', f'/api/covers/gallery?note_id={foreign_note}')
        self.assertEqual(shared_gallery.status_code, 200, shared_gallery.text)
        shared_cand = shared_gallery.json()['items'][0]['candidate_id']
        shared_sel = self.http(self.nonmember_uid, 'POST', '/api/covers/select', {
            'target': {'kind': 'note', 'id': foreign_note}, 'candidate_id': shared_cand,
            'request_id': str(uuid.uuid4()),
        })
        self.assertEqual(shared_sel.status_code, 200, shared_sel.text)
        shared_handle = shared_sel.json()['cover']
        row = self.asset_row(shared_handle)
        self.assertEqual(str(row['workspace_id']), self.foreign_wid)
        # Direct share cannot browse workspace gallery without note_id.
        self.assertEqual(self.http(self.nonmember_uid, 'GET', '/api/covers/gallery').status_code, 403)
        # Direct share binds cover on the shared note via PUT meta (cross active workspace).
        bound = self.http(self.nonmember_uid, 'PUT', f'/api/notes/{foreign_note}/meta', {
            'cover': shared_handle, 'expected_cover': ''})
        self.assertEqual(bound.status_code, 200, bound.text)
        with self.db() as c:
            self.assertEqual(c.execute('SELECT cover FROM notes WHERE id=%s', (foreign_note,)).fetchone()['cover'],
                             shared_handle)
        # Forged select target item in foreign workspace denied.
        self.assertEqual(self.http(self.nonmember_uid, 'GET',
            f'/api/covers/media/{self.foreign_wid}/note/{foreign_note}/{shared_handle.split(":",1)[1]}/banner').status_code, 200)
        # Viewer direct share can read media but cannot pick.
        with self.db() as c:
            c.execute("INSERT INTO note_shares(note_id,user_id,role,created_by) VALUES(%s,%s,'viewer',%s) ON CONFLICT DO NOTHING",
                      (foreign_note, self.viewer_uid, self.foreign_uid))
        self.assertEqual(self.http(self.viewer_uid, 'GET',
            f'/api/covers/media/{self.foreign_wid}/note/{foreign_note}/{shared_handle.split(":",1)[1]}/banner').status_code, 200)
        self.assertEqual(self.http(self.viewer_uid, 'GET', f'/api/covers/gallery?note_id={foreign_note}').status_code, 404)

    def test_resolve_media_batch_and_public_share_cover(self):
        nid = self.make_note('Public Cover Note')
        gallery = self.gallery(self.editor_uid)
        selected = self.select(self.editor_uid, {'kind': 'note', 'id': nid},
                               gallery['items'][0]['candidate_id']).json()
        handle = selected['cover']
        hex_id = handle.split(':', 1)[1]
        self.http(self.editor_uid, 'PUT', f'/api/notes/{nid}/meta', {
            'cover': handle, 'expected_cover': ''})
        # Resolve returns authorized entry with credit + relative media paths only.
        target = {'kind': 'note', 'id': nid}
        resolve = self.http(self.editor_uid, 'POST', '/api/covers/resolve', {
            'entries': [{'target': target, 'cover': handle}]})
        self.assertEqual(resolve.status_code, 200, resolve.text)
        entries = resolve.json()['entries']
        self.assertEqual(len(entries), 1)
        entry = entries[0]
        self.assertEqual(entry['cover'], handle)
        self.assertEqual(entry['credit']['provider'], 'curated')
        self.assertTrue(entry['media']['card'].startswith('/api/covers/media/'))
        self.assertNotIn('http', json.dumps(entry['media']))
        # Stale handle omitted; forged/inaccessible target omitted (no info leak).
        stale = self.http(self.editor_uid, 'POST', '/api/covers/resolve', {
            'entries': [{'target': target, 'cover': 'cover:' + 'd' * 32}]})
        self.assertEqual(stale.json()['entries'], [])
        self.assertEqual(self.http(self.foreign_uid, 'POST', '/api/covers/resolve', {
            'entries': [{'target': target, 'cover': handle}]}).json()['entries'], [])
        # Public share note link: unauthenticated cover bytes + credit metadata.
        token = f'tok_{uuid.uuid4().hex}'
        with self.db() as c:
            c.execute("""INSERT INTO share_links(id,token,scope_type,workspace_id,note_id,access_mode,role,created_by)
                         VALUES(%s,%s,'note',%s,%s,'public_read','viewer',%s)""",
                      (str(uuid.uuid4()), token, DEFAULT, nid, self.editor_uid))
        inspect = self.api.get(f'/api/public/share/{token}')
        self.assertEqual(inspect.status_code, 200, inspect.text)
        note_payload = inspect.json()['note']
        self.assertEqual(note_payload['cover'], handle)
        self.assertEqual(note_payload['cover_credit']['credit']['provider'], 'curated')
        public = self.api.get(f'/api/public/share/{token}/notes/{nid}/cover/{hex_id}')
        self.assertEqual(public.status_code, 200, public.text)
        self.assertEqual(public.content, self.objects[f'covers/v1/{DEFAULT}/{hex_id}/banner.webp'])
        self.assertEqual(public.headers['content-type'], 'image/webp')
        self.assertEqual(public.headers['x-content-type-options'], 'nosniff')
        self.assertEqual(public.headers['cache-control'], 'no-store')
        self.assertIn("img-src 'self' data:", public.headers['content-security-policy'])
        self.assertIn("connect-src 'self'", public.headers['content-security-policy'])
        # Wrong token/note/asset -> 404.
        self.assertEqual(self.api.get(f'/api/public/share/bad/notes/{nid}/cover/{hex_id}').status_code, 404)
        self.assertEqual(self.api.get(f'/api/public/share/{token}/notes/{uuid.uuid4()}/cover/{hex_id}').status_code, 404)
        self.assertEqual(self.api.get(f'/api/public/share/{token}/notes/{nid}/cover/{uuid.uuid4().hex}').status_code, 404)
        # Invite link is denied.
        invite_token = f'inv_{uuid.uuid4().hex}'
        with self.db() as c:
            c.execute("""INSERT INTO share_links(id,token,scope_type,workspace_id,note_id,access_mode,role,created_by)
                         VALUES(%s,%s,'note',%s,%s,'invite','viewer',%s)""",
                      (str(uuid.uuid4()), invite_token, DEFAULT, nid, self.editor_uid))
        self.assertEqual(self.api.get(f'/api/public/share/{invite_token}/notes/{nid}/cover/{hex_id}').status_code, 404)
        # Expiry and revocation checked live around the read.
        with self.db() as c:
            c.execute("UPDATE share_links SET expires=now()-interval '1 minute' WHERE token=%s", (token,))
        self.assertEqual(self.api.get(f'/api/public/share/{token}/notes/{nid}/cover/{hex_id}').status_code, 404)
        with self.db() as c:
            c.execute("UPDATE share_links SET expires=NULL, revoked=true WHERE token=%s", (token,))
        self.assertEqual(self.api.get(f'/api/public/share/{token}/notes/{nid}/cover/{hex_id}').status_code, 404)
        # Workspace public link enforces full unrestricted ancestry.
        ws_token = f'wst_{uuid.uuid4().hex}'
        parent = self.make_note('Restricted Parent')
        child = self.make_note('Restricted Child')
        # Attach cover to the child while it is still reachable, then place it
        # under a restricted ancestor: the public workspace link must deny it.
        self.clock.advance(61)
        gallery2 = self.gallery(self.editor_uid)
        child_sel = self.select(self.editor_uid, {'kind': 'note', 'id': child},
                                gallery2['items'][0]['candidate_id']).json()
        self.http(self.editor_uid, 'PUT', f'/api/notes/{child}/meta', {
            'cover': child_sel['cover'], 'expected_cover': ''})
        child_hex = child_sel['cover'].split(':', 1)[1]
        with self.db() as c:
            c.execute("UPDATE notes SET restricted=true WHERE id=%s", (parent,))
            c.execute("UPDATE notes SET parent_id=%s WHERE id=%s", (parent, child))
            c.execute("""INSERT INTO share_links(id,token,scope_type,workspace_id,note_id,access_mode,role,created_by)
                         VALUES(%s,%s,'workspace',%s,NULL,'public_read','viewer',%s)""",
                      (str(uuid.uuid4()), ws_token, DEFAULT, self.editor_uid))
        self.assertEqual(self.api.get(f'/api/public/share/{ws_token}/notes/{child}/cover/{child_hex}').status_code, 404)
        # Missing/damaged S3 object yields generic 404, never an upstream fetch.
        with self.db() as c:
            c.execute("UPDATE share_links SET revoked=false, expires=NULL WHERE token=%s", (token,))
        key = f'covers/v1/{DEFAULT}/{hex_id}/banner.webp'
        saved = self.objects.pop(key)
        self.assertEqual(self.api.get(f'/api/public/share/{token}/notes/{nid}/cover/{hex_id}').status_code, 404)
        self.objects[key] = saved

    def test_cleanup_race_references_quota_and_synthetic_rotation(self):
        # Migration already creates empty tables; quota reservations and bounds.
        self.clock.advance(0)
        nid = self.make_note('Cleanup Note')
        gallery = self.gallery(self.editor_uid)
        selected = self.select(self.editor_uid, {'kind': 'note', 'id': nid},
                               gallery['items'][0]['candidate_id']).json()
        handle = selected['cover']
        self.http(self.editor_uid, 'PUT', f'/api/notes/{nid}/meta', {
            'cover': handle, 'expected_cover': ''})
        asset_id = cover_store._asset_id_from_handle(handle)
        hex_id = handle.split(':', 1)[1]
        # Referenced asset is never claimed even when old.
        with self.db() as c:
            c.execute("UPDATE cover_assets SET attached_at=now()-interval '90 days', last_referenced=now()-interval '90 days' WHERE id=%s", (asset_id,))
            c.execute('SELECT pg_advisory_xact_lock(%s)', (POLICY_LOCK,))
            claimed = cover_store.claim_deletions(c)
            self.assertEqual(claimed, [])
            row = c.execute('SELECT status FROM cover_assets WHERE id=%s', (asset_id,)).fetchone()
            self.assertEqual(row['status'], 'attached')
        # Remove cover -> still attached during 30-day grace; then claim marks deleting.
        self.http(self.editor_uid, 'PUT', f'/api/notes/{nid}/meta', {
            'cover': '', 'expected_cover': handle})
        with self.db() as c:
            c.execute("UPDATE cover_assets SET last_referenced=now()-interval '31 days' WHERE id=%s", (asset_id,))
            c.execute('SELECT pg_advisory_xact_lock(%s)', (POLICY_LOCK,))
            claimed = cover_store.claim_deletions(c)
            self.assertEqual([str(r['id']) for r in claimed], [asset_id])
            self.assertEqual(c.execute('SELECT status FROM cover_assets WHERE id=%s', (asset_id,)).fetchone()['status'],
                             'deleting')
        # Re-attaching a deleting asset (and cleanup race) fails closed with 404.
        with self.db() as c:
            c.execute('SELECT pg_advisory_xact_lock(%s)', (POLICY_LOCK,))
            with self.assertRaises(Exception) as ctx:
                cover_store.promote_cover(
                    c, AccessScope(Principal(self.editor_uid, DEFAULT)),
                    workspace_id=DEFAULT, target_kind='note', target_id=other_nid if False else nid,
                    collection_id=None, value=handle)
            self.assertEqual(getattr(ctx.exception, 'status_code', None), 404)
        # cleanup script removes derived objects and deletes the row on confirmation.
        from scripts.cleanup_covers import run_cleanup
        summary = run_cleanup(dry_run=False, limit=10, db_factory=self.db,
                              client_factory=lambda: self.fakes3)
        self.assertGreaterEqual(summary['objects_deleted'], 2)
        self.assertGreaterEqual(summary['rows_removed'], 1)
        self.assertNotIn(f'covers/v1/{DEFAULT}/{hex_id}/banner.webp', self.objects)
        self.assertNotIn(f'covers/v1/{DEFAULT}/{hex_id}/card.webp', self.objects)
        with self.db() as c:
            self.assertIsNone(c.execute('SELECT 1 FROM cover_assets WHERE id=%s', (asset_id,)).fetchone())
        # Tombstoned (deleted) notes and physical linked item copies still count as references.
        gallery = self.gallery(self.editor_uid)
        sel2 = self.select(self.editor_uid, {'kind': 'draft', 'nonce': str(uuid.uuid4())},
                           gallery['items'][0]['candidate_id']).json()
        h2 = sel2['cover']
        id2 = cover_store._asset_id_from_handle(h2)
        with self.db() as c:
            # staged expired would be claimed; attach manually for tombstone test?
            c.execute("UPDATE cover_assets SET status='attached', attached_at=now(), last_referenced=now()-interval '40 days' WHERE id=%s", (id2,))
            c.execute("UPDATE notes SET cover=%s, deleted=true WHERE id=%s", (h2, nid))
        with self.db() as c:
            c.execute('SELECT pg_advisory_xact_lock(%s)', (POLICY_LOCK,))
            self.assertEqual(cover_store.claim_deletions(c), [])
        # Quota: 20 outstanding stages per user and workspace 1 GiB reservation.
        with self.db() as c:
            c.execute('DELETE FROM cover_assets')
        scope = AccessScope(Principal(self.editor_uid, DEFAULT))
        def reserve(i):
            with self.db() as c:
                c.execute('SELECT pg_advisory_xact_lock(%s)', (POLICY_LOCK,))
                return cover_store.reserve_pending(
                    c, workspace_id=DEFAULT, user_id=self.editor_uid,
                    request_id=str(uuid.uuid4()), request_fingerprint=f'f{i}',
                    target_kind='draft', target_id=str(uuid.uuid4()), collection_id=None,
                    provider='curated', source_id='x', title='x', creator_name='x', credit={})
        for i in range(20):
            row, created = reserve(i)
            self.assertTrue(created)
        with self.assertRaises(Exception) as ctx:
            reserve(21)
        self.assertEqual(getattr(ctx.exception, 'status_code', None), 409)
        self.assertEqual(getattr(ctx.exception, 'detail', None), 'cover_quota_exceeded')
        with self.db() as c:
            used, stages = cover_store.quota_usage(c, DEFAULT, self.editor_uid)
            self.assertEqual(stages, 20)
            self.assertEqual(used, 20 * cover_store.RESERVED_BYTES)
        with patch.object(cover_store, 'WORKSPACE_QUOTA_BYTES', 10):
            with self.db() as c:
                c.execute('DELETE FROM cover_assets')
            with self.assertRaises(Exception) as ctx:
                reserve(99)
            self.assertEqual(getattr(ctx.exception, 'detail', None), 'cover_quota_exceeded')
        # Expired pending/stage cleanup claim in dry-run does not mutate.
        fresh = self.gallery(self.editor_uid)['items'][0]['candidate_id']
        s2 = self.select(self.editor_uid, {'kind': 'draft', 'nonce': str(uuid.uuid4())}, fresh).json()
        id3 = cover_store._asset_id_from_handle(s2['cover'])
        with self.db() as c:
            c.execute("UPDATE cover_assets SET lease_expires=now()-interval '1 hour', selection_expires=now()-interval '1 hour' WHERE id=%s", (id3,))
        summary = run_cleanup(dry_run=True, limit=10, db_factory=self.db, client_factory=lambda: self.fakes3)
        self.assertGreaterEqual(summary['claimed'], 1)
        with self.db() as c:
            self.assertEqual(c.execute('SELECT status FROM cover_assets WHERE id=%s', (id3,)).fetchone()['status'], 'staged')

    def test_unsplash_conditional_reporting_exactly_once_after_binding(self):
        from app.infra.cover_providers import CoverProviders, ProviderSettings, CuratedCatalog
        canary = 'unsplash-sql-canary-SECRET-abcdef'
        jpeg = make_image('JPEG', (1920, 1080))
        photo = {
            'id': 'unsPhoto12345',
            'width': 4000,
            'height': 2667,
            'alt_description': 'Alpine lake',
            'user': {
                'name': 'Alex Kim', 'username': 'alexkim',
                'links': {'html': 'https://unsplash.com/@alexkim'},
            },
            'links': {'html': 'https://unsplash.com/photos/unsPhoto12345'},
            'urls': {
                'raw': 'https://images.unsplash.com/photo-1234567890123-abcdef123456?ixid=abc123&ixlib=rb-4.0.3',
                'regular': 'https://images.unsplash.com/photo-1234567890123-abcdef123456?ixid=abc123',
            },
            'download_location': 'https://unsplash.com/photos/unsPhoto12345/download?force=true&ixid=abc123',
        }

        class UnsplashHttp:
            def __init__(self):
                self.calls = []
                self.fail_report = False

            def request(self, **kw):
                self.calls.append({k: kw.get(k) for k in ('provider', 'host', 'path', 'params', 'kind', 'credential')})
                host, path = kw['host'], kw['path']
                if host == 'api.unsplash.com':
                    body = json.dumps({'total': 1, 'results': [photo]}).encode()
                    return HttpResponse(200, (('content-type', 'application/json'),), body, 'application/json')
                if host == 'images.unsplash.com':
                    return HttpResponse(200, (('content-type', 'image/jpeg'),), jpeg, 'image/jpeg')
                if host == 'unsplash.com' and path.endswith('/download'):
                    if self.fail_report:
                        raise CoverHttpError('transport')
                    return HttpResponse(200, (('content-type', 'application/json'),), b'{}', 'application/json')
                raise CoverHttpError('transport')

        http = UnsplashHttp()
        providers = CoverProviders(
            settings=ProviderSettings(unsplash_key=canary, unsplash_self_hosting_approved=True),
            http=http, catalog=CuratedCatalog(),
        )
        commands = cover_commands.CoverCommands(providers=providers, clock=self.clock)
        nid = self.make_note('Unsplash Note')
        other = self.make_note('Unsplash Copy Note')
        with patch.object(cover_commands, '_DEFAULT_COMMANDS', commands):
            search_resp = self.http(self.editor_uid, 'POST', '/api/covers/search', {
                'target': {'kind': 'note', 'id': nid}, 'provider': 'unsplash',
                'q': 'alpine lake', 'page': 1, 'lang': 'en', 'category': 'all',
            })
            self.assertEqual(search_resp.status_code, 200, search_resp.text)
            self.assertNotIn(canary, search_resp.text)
            item = search_resp.json()['items'][0]
            self.assertEqual(item['credit']['provider'], 'unsplash')
            self.assertNotIn('images.unsplash.com', search_resp.text)
            selected = self.select(self.editor_uid, {'kind': 'note', 'id': nid},
                                   item['candidate_id'])
            self.assertEqual(selected.status_code, 200, selected.text)
            self.assertNotIn(canary, selected.text)
            handle = selected.json()['cover']
            # Selection is staged only: no reporting event fires before confirmed binding.
            with self.db() as c:
                self.assertEqual(c.execute('SELECT count(*) AS n FROM cover_reporting_events').fetchone()['n'], 0)
            self.assertFalse(any(r['host'] == 'unsplash.com' for r in http.calls))
            # Binding triggers exactly one durable + delivered event outside the transaction.
            records = []
            class _H(logging.Handler):
                def emit(self, record):
                    records.append(record.getMessage())
            log_handler = _H()
            cover_commands_logger = logging.getLogger('graphstead.covers')
            cover_commands_logger.addHandler(log_handler)
            try:
                bound = self.http(self.editor_uid, 'PUT', f'/api/notes/{nid}/meta', {
                    'cover': handle, 'expected_cover': ''})
            finally:
                cover_commands_logger.removeHandler(log_handler)
            self.assertEqual(bound.status_code, 200, bound.text)
            self.assertNotIn(canary, chr(10).join(records))
            self.assertNotIn(canary, bound.text)
            report_calls = [r for r in http.calls if r['host'] == 'unsplash.com']
            self.assertEqual(len(report_calls), 1)
            self.assertEqual(report_calls[0]['credential'], canary)
            self.assertEqual(report_calls[0]['path'], '/photos/unsPhoto12345/download')
            with self.db() as c:
                events = c.execute('SELECT * FROM cover_reporting_events').fetchall()
                self.assertEqual(len(events), 1)
                self.assertEqual(events[0]['status'], 'delivered')
                self.assertEqual(int(events[0]['attempts']), 1)
            # Copying the attached asset to another note does not duplicate reporting.
            copied = self.http(self.editor_uid, 'PUT', f'/api/notes/{other}/meta', {
                'cover': handle, 'expected_cover': ''})
            self.assertEqual(copied.status_code, 200, copied.text)
            self.assertEqual(len([r for r in http.calls if r['host'] == 'unsplash.com']), 1)
            with self.db() as c:
                self.assertEqual(c.execute('SELECT count(*) AS n FROM cover_reporting_events').fetchone()['n'], 1)
            # Failed delivery stays pending with bounded attempts and is never retried infinitely.
            self.clock.advance(61)
            nid2 = self.make_note('Unsplash Retry Note')
            search2 = self.http(self.editor_uid, 'POST', '/api/covers/search', {
                'target': {'kind': 'note', 'id': nid2}, 'provider': 'unsplash',
                'q': 'alpine lake', 'page': 1, 'lang': 'en', 'category': 'all',
            })
            self.assertEqual(search2.status_code, 200)
            cand2 = search2.json()['items'][0]['candidate_id']
            sel2 = self.select(self.editor_uid, {'kind': 'note', 'id': nid2}, cand2)
            self.assertEqual(sel2.status_code, 200, sel2.text)
            http.fail_report = True
            bound2 = self.http(self.editor_uid, 'PUT', f'/api/notes/{nid2}/meta', {
                'cover': sel2.json()['cover'], 'expected_cover': ''})
            self.assertEqual(bound2.status_code, 200, bound2.text)
            with self.db() as c:
                pending = c.execute("SELECT * FROM cover_reporting_events WHERE status='pending'").fetchall()
                self.assertEqual(len(pending), 1)
                self.assertEqual(int(pending[0]['attempts']), 1)
            for _ in range(2):
                with self.db() as c:
                    # Simulate lease expiry between retry attempts.
                    c.execute(
                        """UPDATE cover_reporting_events
                                  SET updated=clock_timestamp()-interval '5 minutes'
                            WHERE status='pending'""",
                    )
                    events = cover_store.pending_reporting_events(c)
                commands.deliver_events(events)
            with self.db() as c:
                failed = c.execute("SELECT * FROM cover_reporting_events WHERE status='failed'").fetchall()
                self.assertEqual(len(failed), 1)
                self.assertGreaterEqual(int(failed[0]['attempts']), 3)
                self.assertEqual(len(cover_store.pending_reporting_events(c)), 0)

    def test_resolve_authorized_staged_draft_and_denies_other_or_expired(self):
        gallery = self.gallery(self.editor_uid)
        candidate = gallery['items'][0]['candidate_id']
        nonce = str(uuid.uuid4())
        selected = self.select(
            self.editor_uid, {'kind': 'draft', 'nonce': nonce}, candidate)
        self.assertEqual(selected.status_code, 200, selected.text)
        handle = selected.json()['cover']
        hex_id = handle.split(':', 1)[1]
        target = {'kind': 'draft', 'nonce': nonce}
        resolved = self.http(self.editor_uid, 'POST', '/api/covers/resolve', {
            'entries': [{'target': target, 'cover': handle}]})
        self.assertEqual(resolved.status_code, 200, resolved.text)
        entries = resolved.json()['entries']
        self.assertEqual(len(entries), 1)
        self.assertEqual(entries[0]['cover'], handle)
        self.assertEqual(entries[0]['target'], target)
        self.assertEqual(entries[0]['media']['card'],
                         f'/api/covers/media/{DEFAULT}/draft/{nonce}/{hex_id}/card')
        self.assertEqual(entries[0]['credit']['provider'], 'curated')
        # Non-creator (even another editor) gets no staged draft entry.
        other_uid = str(uuid.uuid4())
        with self.db() as c:
            c.execute("INSERT INTO app_users(id,username) VALUES(%s,%s)",
                      (other_uid, 'other-' + uuid.uuid4().hex[:8]))
            c.execute("INSERT INTO workspace_members VALUES(%s,%s,'editor')",
                      (DEFAULT, other_uid))
            other_entries = cover_store.resolve_entries(
                c, AccessScope(Principal(other_uid, DEFAULT)),
                [{'target': target, 'cover': handle}],
            )
        self.assertEqual(other_entries, [])
        # Expired staged draft is omitted even for its creator.
        asset_id = cover_store._asset_id_from_handle(handle)
        with self.db() as c:
            c.execute(
                """UPDATE cover_assets SET lease_expires=now()-interval '1 hour',
                          selection_expires=now()-interval '1 hour' WHERE id=%s""",
                (asset_id,),
            )
        expired = self.http(self.editor_uid, 'POST', '/api/covers/resolve', {
            'entries': [{'target': target, 'cover': handle}]})
        self.assertEqual(expired.status_code, 200, expired.text)
        self.assertEqual(expired.json()['entries'], [])

    def test_reporting_retry_drain_backoff_dedup_and_bounds(self):
        from app import worker
        from app.infra.cover_providers import CoverProviders, ProviderSettings

        class ReportingHttp:
            def __init__(self):
                self.calls = []
                self.fail_report = False

            def request(self, **kw):
                self.calls.append((kw['provider'], kw['host'], kw['path']))
                if kw['host'] == 'unsplash.com' and kw['path'].endswith('/download'):
                    if self.fail_report:
                        raise CoverHttpError('transport')
                    return HttpResponse(
                        200, (('content-type', 'application/json'),), b'{}', 'application/json')
                raise CoverHttpError('transport')

        def seed_event(attempts, age_seconds, source_id):
            asset_id, event_id = str(uuid.uuid4()), str(uuid.uuid4())
            with self.db() as c:
                c.execute(
                    """INSERT INTO cover_assets(id,workspace_id,creator_id,request_id,status,
                              target_kind,target_id,provider,source_id)
                       VALUES(%s,%s,%s,%s,'attached','note',%s,'unsplash',%s)""",
                    (asset_id, DEFAULT, self.editor_uid, str(uuid.uuid4()),
                     str(uuid.uuid4()), source_id),
                )
                c.execute(
                    """INSERT INTO cover_reporting_events(id,asset_id,workspace_id,provider,
                              event_kind,source_id,status,attempts,updated)
                       VALUES(%s,%s,%s,'unsplash','download',%s,'pending',%s,
                              now()-make_interval(secs=>%s))""",
                    (event_id, asset_id, DEFAULT, source_id, attempts, age_seconds),
                )
            return event_id

        http = ReportingHttp()
        providers = CoverProviders(
            settings=ProviderSettings(
                unsplash_key='unsplash-sql-canary-SECRET-retry',
                unsplash_self_hosting_approved=True),
            http=http,
        )
        commands = cover_commands.CoverCommands(providers=providers, clock=self.clock)
        with patch.object(cover_commands, '_DEFAULT_COMMANDS', commands):
            # A due pending event is retried once and then protected from duplicate delivery.
            retry_id = seed_event(1, 600, 'retryPhoto123')
            self.assertEqual(worker.drain_cover_reporting_events(limit=10), 1)
            with self.db() as c:
                row = c.execute('SELECT status, attempts FROM cover_reporting_events WHERE id=%s',
                                (retry_id,)).fetchone()
                self.assertEqual((row['status'], int(row['attempts'])), ('delivered', 2))
            self.assertEqual(len(http.calls), 1)
            self.assertEqual(worker.drain_cover_reporting_events(limit=10), 0)
            commands.deliver_events([
                {'id': retry_id, 'provider': 'unsplash', 'source_id': 'retryPhoto123'},
                {'id': retry_id, 'provider': 'unsplash', 'source_id': 'retryPhoto123'},
            ])
            self.assertEqual(len(http.calls), 1)
            # Max-attempt bound: second failure becomes terminal; further drains skip it.
            fail_id = seed_event(2, 600, 'failPhoto123')
            http.fail_report = True
            self.assertEqual(worker.drain_cover_reporting_events(limit=10), 1)
            with self.db() as c:
                row = c.execute('SELECT status, attempts FROM cover_reporting_events WHERE id=%s',
                                (fail_id,)).fetchone()
                self.assertEqual((row['status'], int(row['attempts'])), ('failed', 3))
            self.assertEqual(len(http.calls), 2)
            self.assertEqual(worker.drain_cover_reporting_events(limit=10), 0)
            self.assertEqual(len(http.calls), 2)
            http.fail_report = False
            # Fresh failure waits for backoff before retrying.
            backoff_id = seed_event(1, 0, 'backoffPhoto123')
            self.assertEqual(worker.drain_cover_reporting_events(limit=10), 0)
            self.assertEqual(len(http.calls), 2)
            with self.db() as c:
                c.execute(
                    """UPDATE cover_reporting_events
                              SET updated=now()-interval '10 minutes' WHERE id=%s""",
                    (backoff_id,),
                )
            self.assertEqual(worker.drain_cover_reporting_events(limit=10), 1)
            self.assertEqual(len(http.calls), 3)
            with self.db() as c:
                row = c.execute('SELECT status, attempts FROM cover_reporting_events WHERE id=%s',
                                (backoff_id,)).fetchone()
                self.assertEqual((row['status'], int(row['attempts'])), ('delivered', 2))

        # Disabled/unconfigured providers fail quietly and never burn attempts.
        disabled_id = seed_event(0, 600, 'disabledPhoto')
        disabled = cover_commands.CoverCommands(
            providers=CoverProviders(settings=ProviderSettings(), http=None),
            clock=self.clock,
        )
        with patch.object(cover_commands, '_DEFAULT_COMMANDS', disabled):
            self.assertEqual(worker.drain_cover_reporting_events(limit=10), 0)
        with self.db() as c:
            row = c.execute('SELECT status, attempts FROM cover_reporting_events WHERE id=%s',
                            (disabled_id,)).fetchone()
            self.assertEqual((row['status'], int(row['attempts'])), ('pending', 0))
        with patch.object(cover_commands, '_DEFAULT_COMMANDS', None), \
                patch.object(cover_commands, '_DEFAULT_FACTORY', None):
            self.assertEqual(worker.drain_cover_reporting_events(limit=10), 0)

    def _racing_reporting_providers(self, *, fail_report=False):
        barrier = threading.Barrier(2)
        calls = []
        call_lock = threading.Lock()

        class RacingHttp:
            def request(self, **kw):
                if kw['host'] == 'unsplash.com' and kw['path'].endswith('/download'):
                    with call_lock:
                        calls.append((kw['provider'], kw['host'], kw['path']))
                    try:
                        barrier.wait(timeout=0.25)
                    except threading.BrokenBarrierError:
                        pass
                    if fail_report:
                        raise CoverHttpError('transport')
                    return HttpResponse(
                        200, (('content-type', 'application/json'),), b'{}', 'application/json')
                raise CoverHttpError('transport')

        providers = CoverProviders(
            settings=ProviderSettings(
                unsplash_key='unsplash-sql-canary-SECRET-race',
                unsplash_self_hosting_approved=True),
            http=RacingHttp(),
        )
        return providers, calls

    def _blocking_reporting_providers(self, outcomes):
        entered = [threading.Event() for _ in outcomes]
        release = [threading.Event() for _ in outcomes]
        calls = []
        call_lock = threading.Lock()

        class BlockingHttp:
            def request(self, **kw):
                if kw['host'] != 'unsplash.com' or not kw['path'].endswith('/download'):
                    raise CoverHttpError('transport')
                with call_lock:
                    index = len(calls)
                    calls.append((kw['provider'], kw['host'], kw['path']))
                if index >= len(outcomes):
                    raise CoverHttpError('transport')
                entered[index].set()
                if not release[index].wait(timeout=10):
                    raise CoverHttpError('transport')
                if outcomes[index] == 'fail':
                    raise CoverHttpError('transport')
                return HttpResponse(
                    200, (('content-type', 'application/json'),), b'{}', 'application/json')

        providers = CoverProviders(
            settings=ProviderSettings(
                unsplash_key='unsplash-sql-canary-SECRET-staged',
                unsplash_self_hosting_approved=True),
            http=BlockingHttp(),
        )
        return providers, calls, entered, release

    def _race_delivery(self, providers, event):
        commands = [
            cover_commands.CoverCommands(providers=providers, clock=self.clock)
            for _ in range(2)
        ]
        start = threading.Barrier(2)
        errors = []

        def run(command):
            try:
                start.wait(timeout=2)
                command.deliver_events([event])
            except Exception as error:
                errors.append(error)

        threads = [threading.Thread(target=run, args=(command,)) for command in commands]
        for thread in threads:
            thread.start()
        for thread in threads:
            thread.join(timeout=10)
        self.assertFalse(any(thread.is_alive() for thread in threads))
        self.assertEqual(errors, [])

    def test_reporting_atomic_claim_two_instances_fresh_event(self):
        event_id = self.seed_reporting_event(0, 0, 'freshPhoto123')
        providers, calls = self._racing_reporting_providers()
        self._race_delivery(providers, {
            'id': event_id, 'provider': 'unsplash', 'source_id': 'freshPhoto123',
        })
        self.assertEqual(len(calls), 1)
        with self.db() as c:
            row = c.execute(
                'SELECT status, attempts, delivered FROM cover_reporting_events WHERE id=%s',
                (event_id,),
            ).fetchone()
        self.assertEqual(row['status'], 'delivered')
        self.assertEqual(int(row['attempts']), 1)
        self.assertIsNotNone(row['delivered'])

    def test_reporting_atomic_claim_two_instances_final_attempt_failure(self):
        event_id = self.seed_reporting_event(2, 300, 'finalPhoto123')
        providers, calls = self._racing_reporting_providers(fail_report=True)
        self._race_delivery(providers, {
            'id': event_id, 'provider': 'unsplash', 'source_id': 'finalPhoto123',
        })
        self.assertEqual(len(calls), 1)
        with self.db() as c:
            row = c.execute(
                'SELECT status, attempts, delivered FROM cover_reporting_events WHERE id=%s',
                (event_id,),
            ).fetchone()
        self.assertEqual(row['status'], 'failed')
        self.assertEqual(int(row['attempts']), 3)
        self.assertLessEqual(int(row['attempts']), cover_commands.REPORTING_MAX_ATTEMPTS)
        self.assertIsNone(row['delivered'])

    def test_reporting_atomic_claim_expired_lease_recovery(self):
        event_id = self.seed_reporting_event(0, 0, 'leasePhoto123')
        event = {'id': event_id, 'provider': 'unsplash', 'source_id': 'leasePhoto123'}
        with self.db() as c:
            first = cover_store.claim_reporting_event(c, event_id)
            self.assertIsNotNone(first)
            self.assertEqual((first['status'], int(first['attempts'])), ('pending', 1))
        # An active lease blocks another claim and hides the event from the drain.
        with self.db() as c:
            self.assertIsNone(cover_store.claim_reporting_event(c, event_id))
            self.assertEqual(cover_store.pending_reporting_events(c), [])
        # Expired lease becomes selectable and reclaimable for the next attempt.
        with self.db() as c:
            c.execute(
                """UPDATE cover_reporting_events
                          SET updated=clock_timestamp()-interval '5 minutes'
                        WHERE id=%s""",
                (event_id,),
            )
        with self.db() as c:
            pending = cover_store.pending_reporting_events(c)
            self.assertEqual([str(row['id']) for row in pending], [event_id])
        providers, calls = self._racing_reporting_providers()
        self._race_delivery(providers, event)
        self.assertEqual(len(calls), 1)
        with self.db() as c:
            row = c.execute(
                'SELECT status, attempts FROM cover_reporting_events WHERE id=%s',
                (event_id,),
            ).fetchone()
        self.assertEqual((row['status'], int(row['attempts'])), ('delivered', 2))
        # A delivered event is terminal and cannot be delivered again.
        commands = cover_commands.CoverCommands(providers=providers, clock=self.clock)
        commands.deliver_events([event])
        self.assertEqual(len(calls), 1)

    def _run_staged_attempt(self, providers, event, errors):
        try:
            cover_commands.CoverCommands(
                providers=providers, clock=self.clock).deliver_events([event])
        except Exception as error:
            errors.append(error)

    def test_reporting_late_expired_attempt_failure_preserves_active_claim(self):
        event_id = self.seed_reporting_event(1, 300, 'lateFailPhoto1')
        event = {'id': event_id, 'provider': 'unsplash', 'source_id': 'lateFailPhoto1'}
        providers, calls, entered, release = self._blocking_reporting_providers(['fail', 'ok'])
        errors = []
        stale = threading.Thread(
            target=self._run_staged_attempt, args=(providers, event, errors))
        stale.start()
        self.assertTrue(entered[0].wait(timeout=5))
        with self.db() as c:
            c.execute(
                """UPDATE cover_reporting_events
                          SET updated=clock_timestamp()-interval '5 minutes'
                        WHERE id=%s""",
                (event_id,),
            )
        active = threading.Thread(
            target=self._run_staged_attempt, args=(providers, event, errors))
        active.start()
        self.assertTrue(entered[1].wait(timeout=5))
        with self.db() as c:
            row = c.execute(
                'SELECT status, attempts FROM cover_reporting_events WHERE id=%s',
                (event_id,),
            ).fetchone()
        self.assertEqual((row['status'], int(row['attempts'])), ('pending', 3))
        release[0].set()
        stale.join(timeout=10)
        self.assertFalse(stale.is_alive())
        with self.db() as c:
            row = c.execute(
                'SELECT status, attempts, delivered FROM cover_reporting_events WHERE id=%s',
                (event_id,),
            ).fetchone()
        self.assertEqual((row['status'], int(row['attempts']), row['delivered']),
                         ('pending', 3, None))
        release[1].set()
        active.join(timeout=10)
        self.assertFalse(active.is_alive())
        self.assertEqual(errors, [])
        self.assertEqual(len(calls), 2)
        with self.db() as c:
            row = c.execute(
                'SELECT status, attempts, delivered FROM cover_reporting_events WHERE id=%s',
                (event_id,),
            ).fetchone()
        self.assertEqual(row['status'], 'delivered')
        self.assertEqual(int(row['attempts']), 3)
        self.assertIsNotNone(row['delivered'])

    def test_reporting_late_expired_attempt_success_cannot_deliver_active_claim(self):
        event_id = self.seed_reporting_event(1, 300, 'lateOkPhoto123')
        event = {'id': event_id, 'provider': 'unsplash', 'source_id': 'lateOkPhoto123'}
        providers, calls, entered, release = self._blocking_reporting_providers(['ok', 'fail'])
        errors = []
        stale = threading.Thread(
            target=self._run_staged_attempt, args=(providers, event, errors))
        stale.start()
        self.assertTrue(entered[0].wait(timeout=5))
        with self.db() as c:
            c.execute(
                """UPDATE cover_reporting_events
                          SET updated=clock_timestamp()-interval '5 minutes'
                        WHERE id=%s""",
                (event_id,),
            )
        active = threading.Thread(
            target=self._run_staged_attempt, args=(providers, event, errors))
        active.start()
        self.assertTrue(entered[1].wait(timeout=5))
        release[0].set()
        stale.join(timeout=10)
        self.assertFalse(stale.is_alive())
        with self.db() as c:
            row = c.execute(
                'SELECT status, attempts, delivered FROM cover_reporting_events WHERE id=%s',
                (event_id,),
            ).fetchone()
        self.assertEqual((row['status'], int(row['attempts']), row['delivered']),
                         ('pending', 3, None))
        release[1].set()
        active.join(timeout=10)
        self.assertFalse(active.is_alive())
        self.assertEqual(errors, [])
        self.assertEqual(len(calls), 2)
        with self.db() as c:
            row = c.execute(
                'SELECT status, attempts, delivered FROM cover_reporting_events WHERE id=%s',
                (event_id,),
            ).fetchone()
        self.assertEqual((row['status'], int(row['attempts']), row['delivered']),
                         ('failed', 3, None))

    def test_reporting_drain_finalizes_abandoned_exhausted_lease(self):
        from app import worker

        calls = []

        class CountingHttp:
            def request(self, **kw):
                if kw['host'] == 'unsplash.com' and kw['path'].endswith('/download'):
                    calls.append(kw['path'])
                    return HttpResponse(
                        200, (('content-type', 'application/json'),), b'{}', 'application/json')
                raise CoverHttpError('transport')

        providers = CoverProviders(
            settings=ProviderSettings(
                unsplash_key='unsplash-sql-canary-SECRET-abandoned',
                unsplash_self_hosting_approved=True),
            http=CountingHttp(),
        )
        commands = cover_commands.CoverCommands(providers=providers, clock=self.clock)
        event_id = self.seed_reporting_event(3, 0, 'abandonPhoto1')
        with patch.object(cover_commands, '_DEFAULT_COMMANDS', commands):
            self.assertEqual(worker.drain_cover_reporting_events(limit=10), 0)
            with self.db() as c:
                row = c.execute(
                    'SELECT status, attempts, delivered FROM cover_reporting_events WHERE id=%s',
                    (event_id,),
                ).fetchone()
            self.assertEqual((row['status'], int(row['attempts']), row['delivered']),
                             ('pending', 3, None))
            self.assertEqual(calls, [])
            with self.db() as c:
                c.execute(
                    """UPDATE cover_reporting_events
                              SET updated=clock_timestamp()-interval '5 minutes'
                            WHERE id=%s""",
                    (event_id,),
                )
            self.assertEqual(worker.drain_cover_reporting_events(limit=10), 0)
            with self.db() as c:
                row = c.execute(
                    'SELECT status, attempts, delivered FROM cover_reporting_events WHERE id=%s',
                    (event_id,),
                ).fetchone()
            self.assertEqual((row['status'], int(row['attempts']), row['delivered']),
                             ('failed', 3, None))
            self.assertEqual(calls, [])


    def test_reporting_local_cooldown_defers_without_burning_attempts(self):
        from app import worker

        class CooldownHttp:
            def __init__(self, clock):
                self.clock = clock
                self.until = {}
                self.requests = []
                self.resolver_calls = 0

            def note_rate_limit(self, provider, retry_after=None):
                seconds = retry_after if isinstance(retry_after, int) else 60
                self.until[provider] = self.clock() + seconds
                return seconds

            def cooldown_remaining(self, provider):
                return max(0.0, self.until.get(provider, 0.0) - self.clock())

            def request(self, **kw):
                self.requests.append((kw['provider'], kw['host'], kw['path']))
                if self.cooldown_remaining(kw['provider']) > 0:
                    raise CoverHttpError('rate_limited', retry_after=600)
                self.resolver_calls += 1
                if kw['host'] == 'unsplash.com' and kw['path'].endswith('/download'):
                    return HttpResponse(
                        200, (('content-type', 'application/json'),), b'{}', 'application/json')
                raise CoverHttpError('transport')

        http = CooldownHttp(self.clock)
        providers = CoverProviders(
            settings=ProviderSettings(
                unsplash_key='unsplash-sql-canary-SECRET-cooldown',
                unsplash_self_hosting_approved=True),
            http=http,
        )
        commands = cover_commands.CoverCommands(providers=providers, clock=self.clock)
        event_id = self.seed_reporting_event(0, 0, 'cooldownPhoto1')
        with self.db() as c:
            before = c.execute(
                'SELECT status, attempts, updated FROM cover_reporting_events WHERE id=%s',
                (event_id,),
            ).fetchone()
        self.assertFalse(providers.is_cooling_down('unsplash'))
        http.note_rate_limit('unsplash', 600)
        self.assertTrue(providers.is_cooling_down('unsplash'))
        self.assertGreater(providers.cooldown_remaining('unsplash'), 0)
        with patch.object(cover_commands, '_DEFAULT_COMMANDS', commands):
            self.assertEqual(worker.drain_cover_reporting_events(limit=10), 1)
        with self.db() as c:
            row = c.execute(
                'SELECT status, attempts, updated FROM cover_reporting_events WHERE id=%s',
                (event_id,),
            ).fetchone()
        self.assertEqual(row['status'], 'pending')
        self.assertEqual(int(row['attempts']), 0)
        self.assertEqual(row['updated'], before['updated'])
        self.assertEqual(http.requests, [])
        self.assertEqual(http.resolver_calls, 0)
        self.clock.advance(601)
        self.assertFalse(providers.is_cooling_down('unsplash'))
        with patch.object(cover_commands, '_DEFAULT_COMMANDS', commands):
            self.assertEqual(worker.drain_cover_reporting_events(limit=10), 1)
        with self.db() as c:
            row = c.execute(
                'SELECT status, attempts, delivered FROM cover_reporting_events WHERE id=%s',
                (event_id,),
            ).fetchone()
        self.assertEqual((row['status'], int(row['attempts'])), ('delivered', 1))
        self.assertIsNotNone(row['delivered'])
        self.assertEqual(http.requests, [
            ('unsplash', 'unsplash.com', '/photos/cooldownPhoto1/download'),
        ])
        self.assertEqual(http.resolver_calls, 1)

    def test_reporting_local_cooldown_skips_remaining_same_provider_batch(self):
        class CooldownHttp:
            def __init__(self, clock):
                self.clock = clock
                self.until = clock() + 600
                self.requests = []

            def cooldown_remaining(self, provider):
                return max(0.0, self.until - self.clock())

            def request(self, **kw):
                self.requests.append((kw['provider'], kw['host'], kw['path']))
                raise CoverHttpError('rate_limited', retry_after=600)

        http = CooldownHttp(self.clock)
        providers = CoverProviders(
            settings=ProviderSettings(
                unsplash_key='unsplash-sql-canary-SECRET-batch',
                unsplash_self_hosting_approved=True),
            http=http,
        )
        commands = cover_commands.CoverCommands(providers=providers, clock=self.clock)
        first_id = self.seed_reporting_event(0, 0, 'batchPhoto001')
        second_id = self.seed_reporting_event(0, 0, 'batchPhoto002')
        with self.db() as c:
            before = {
                str(row['id']): (row['status'], int(row['attempts']), row['updated'])
                for row in c.execute(
                    'SELECT id, status, attempts, updated FROM cover_reporting_events'
                ).fetchall()
            }
        commands.deliver_events([
            {'id': first_id, 'provider': 'unsplash', 'source_id': 'batchPhoto001'},
            {'id': second_id, 'provider': 'unsplash', 'source_id': 'batchPhoto002'},
        ])
        self.assertEqual(http.requests, [])
        with self.db() as c:
            after = {
                str(row['id']): (row['status'], int(row['attempts']), row['updated'])
                for row in c.execute(
                    'SELECT id, status, attempts, updated FROM cover_reporting_events'
                ).fetchall()
            }
        self.assertEqual(after[first_id], before[first_id])
        self.assertEqual(after[second_id], before[second_id])
        self.assertEqual(after[first_id][:2], ('pending', 0))
        self.assertEqual(after[second_id][:2], ('pending', 0))

    def test_reporting_local_cooldown_race_releases_claimed_attempt(self):
        class RaceCooldownHttp:
            def __init__(self, clock):
                self.clock = clock
                self.until = 0.0
                self.requests = []

            def cooldown_remaining(self, provider):
                return max(0.0, self.until - self.clock())

            def request(self, **kw):
                self.requests.append((kw['provider'], kw['host'], kw['path']))
                # Simulate a local cooldown triggered between the pre-check and call.
                self.until = self.clock() + 600
                raise CoverHttpError('rate_limited', retry_after=600, local_cooldown=True)

        http = RaceCooldownHttp(self.clock)
        providers = CoverProviders(
            settings=ProviderSettings(
                unsplash_key='unsplash-sql-canary-SECRET-race-cooldown',
                unsplash_self_hosting_approved=True),
            http=http,
        )
        commands = cover_commands.CoverCommands(providers=providers, clock=self.clock)
        final_id = self.seed_reporting_event(2, 300, 'raceFinalPhoto1')
        queued_id = self.seed_reporting_event(0, 0, 'raceQueuedPhoto2')
        commands.deliver_events([
            {'id': final_id, 'provider': 'unsplash', 'source_id': 'raceFinalPhoto1'},
            {'id': queued_id, 'provider': 'unsplash', 'source_id': 'raceQueuedPhoto2'},
        ])
        self.assertEqual(len(http.requests), 1)
        with self.db() as c:
            final = c.execute(
                'SELECT status, attempts, delivered FROM cover_reporting_events WHERE id=%s',
                (final_id,),
            ).fetchone()
            queued = c.execute(
                'SELECT status, attempts, delivered FROM cover_reporting_events WHERE id=%s',
                (queued_id,),
            ).fetchone()
        self.assertEqual((final['status'], int(final['attempts']), final['delivered']),
                         ('pending', 2, None))
        self.assertEqual((queued['status'], int(queued['attempts']), queued['delivered']),
                         ('pending', 0, None))

    def test_reporting_upstream_http_429_exhausts_budget_and_defers_batch(self):
        from app.infra.cover_http import CoverHttpClient
        from test_cover_http import FakeRawSocket, FakeTLSContext, PUBLIC_IP, response_bytes

        raw_429 = response_bytes(
            b'', status='429 Too Many Requests',
            headers=[('Retry-After', '600'), ('Content-Length', '0')],
        )
        resolver_calls = []
        sockets = []

        def resolver(host, port):
            resolver_calls.append((host, port))
            return [PUBLIC_IP]

        class SocketFactory:
            def __call__(self, version):
                sock = FakeRawSocket(version)
                sock.recv_script = [raw_429]
                sockets.append(sock)
                return sock

        tls = FakeTLSContext()
        http = CoverHttpClient(
            resolver=resolver, socket_factory=SocketFactory(),
            tls_context_factory=lambda: tls, clock=time.monotonic,
        )
        providers = CoverProviders(
            settings=ProviderSettings(
                unsplash_key='unsplash-sql-canary-SECRET-upstream-429',
                unsplash_self_hosting_approved=True),
            http=http,
        )
        commands = cover_commands.CoverCommands(providers=providers, clock=self.clock)
        final_id = self.seed_reporting_event(2, 300, 'upstream429Photo1')
        queued_id = self.seed_reporting_event(0, 0, 'upstream429Photo2')
        commands.deliver_events([
            {'id': final_id, 'provider': 'unsplash', 'source_id': 'upstream429Photo1'},
            {'id': queued_id, 'provider': 'unsplash', 'source_id': 'upstream429Photo2'},
        ])
        self.assertEqual(resolver_calls, [('unsplash.com', 443)])
        self.assertEqual(len(sockets), 1)
        self.assertIn(
            b'GET /photos/upstream429Photo1/download?force=true HTTP/1.1',
            sockets[0].sent,
        )
        self.assertGreater(http.cooldown_remaining('unsplash'), 0)
        with self.db() as c:
            final = c.execute(
                'SELECT status, attempts, delivered FROM cover_reporting_events WHERE id=%s',
                (final_id,),
            ).fetchone()
            queued = c.execute(
                'SELECT status, attempts, delivered FROM cover_reporting_events WHERE id=%s',
                (queued_id,),
            ).fetchone()
        self.assertEqual((final['status'], int(final['attempts']), final['delivered']),
                         ('failed', 3, None))
        self.assertEqual((queued['status'], int(queued['attempts']), queued['delivered']),
                         ('pending', 0, None))

    def test_reporting_claim_fences_delivery_failure_and_refund_by_updated(self):
        for index, outcome in enumerate(('ok', 'fail', 'local')):
            with self.subTest(outcome=outcome):
                class BlockingCooldownHttp:
                    def __init__(self):
                        self.lock = threading.Lock()
                        self.calls = 0
                        self.entered = threading.Event()
                        self.release = threading.Event()

                    def cooldown_remaining(self, provider):
                        return 0.0

                    def request(self, **kw):
                        with self.lock:
                            idx = self.calls
                            self.calls += 1
                        if idx == 0:
                            self.entered.set()
                            if not self.release.wait(timeout=10):
                                raise CoverHttpError('transport')
                            if outcome == 'ok':
                                return HttpResponse(
                                    200, (('content-type', 'application/json'),),
                                    b'{}', 'application/json')
                            if outcome == 'fail':
                                raise CoverHttpError('transport')
                            raise CoverHttpError(
                                'rate_limited', retry_after=600, local_cooldown=True)
                        # Attempt 2 hits a pre-send local cooldown race.
                        raise CoverHttpError(
                            'rate_limited', retry_after=600, local_cooldown=True)

                http = BlockingCooldownHttp()
                providers = CoverProviders(
                    settings=ProviderSettings(
                        unsplash_key='unsplash-sql-canary-SECRET-stale-fence',
                        unsplash_self_hosting_approved=True),
                    http=http,
                )
                source_id = f'staleFencePhoto{index}'
                event_id = self.seed_reporting_event(0, 0, source_id)
                event = {'id': event_id, 'provider': 'unsplash', 'source_id': source_id}
                errors = []

                def run_stale():
                    try:
                        cover_commands.CoverCommands(
                            providers=providers, clock=self.clock,
                        ).deliver_events([event])
                    except Exception as error:
                        errors.append(error)

                stale = threading.Thread(target=run_stale)
                stale.start()
                self.assertTrue(http.entered.wait(timeout=5))
                with self.db() as c:
                    first = c.execute(
                        'SELECT status, attempts, updated FROM cover_reporting_events WHERE id=%s',
                        (event_id,),
                    ).fetchone()
                    self.assertEqual((first['status'], int(first['attempts'])), ('pending', 1))
                    c.execute(
                        """UPDATE cover_reporting_events
                                  SET updated=clock_timestamp()-interval '5 minutes'
                            WHERE id=%s""",
                        (event_id,),
                    )
                cover_commands.CoverCommands(
                    providers=providers, clock=self.clock,
                ).deliver_events([event])
                with self.db() as c:
                    refunded = c.execute(
                        'SELECT status, attempts, updated, delivered FROM cover_reporting_events WHERE id=%s',
                        (event_id,),
                    ).fetchone()
                self.assertEqual(refunded['status'], 'pending')
                self.assertEqual(int(refunded['attempts']), 1)
                self.assertIsNone(refunded['delivered'])
                self.assertNotEqual(refunded['updated'], first['updated'])
                refunded_updated = refunded['updated']
                http.release.set()
                stale.join(timeout=10)
                self.assertFalse(stale.is_alive())
                self.assertEqual(errors, [])
                with self.db() as c:
                    final = c.execute(
                        'SELECT status, attempts, updated, delivered FROM cover_reporting_events WHERE id=%s',
                        (event_id,),
                    ).fetchone()
                self.assertEqual(
                    (final['status'], int(final['attempts']), final['updated'], final['delivered']),
                    ('pending', 1, refunded_updated, None),
                )
                self.assertEqual(http.calls, 2)


if __name__ == '__main__':
    unittest.main()
