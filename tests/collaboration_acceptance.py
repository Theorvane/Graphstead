"""Synthetic real PostgreSQL/S3/worker/WSS tests, run only by acceptance.py.

No fixture credentials, updates or note bodies enter the public report. The
protected /tmp restart receipt stays in the disposable container and is removed
by the harness with its project. Fault-injection checks are labeled explicitly.
"""
import asyncio
import concurrent.futures
import hashlib
import json
import os
import pathlib
import secrets
import socket
import ssl
import sys
import time
import uuid
from unittest.mock import patch
from urllib.parse import urlsplit

import httpx
from pycrdt import Doc, Text
from websockets.exceptions import ConnectionClosed, InvalidStatus
from websockets.sync.client import connect

from app import collaboration_store as store
from app.collaboration_transport import session_scope
from app.access import AccessScope
from app.domain.collaboration import PROTOCOL, SyncError, decode, encode
from app.infra.storage import db, s3
from app.store import save
from app.workspace_migration import DEFAULT

access = json.load(sys.stdin)
origin = access['url']
ctx = ssl.create_default_context(cafile='/tmp/wiki-ca.crt')
receipt_path = pathlib.Path('/tmp/collaboration-restart.json')
checks = []


def check(name, value):
    assert value, name
    checks.append(name)


def client(username, password):
    def route(request):
        request.extensions['sni_hostname'] = '127.0.0.1'
    c = httpx.Client(base_url='https://tls', verify=ctx, headers={
        'Host': urlsplit(origin).netloc, 'Origin': origin}, event_hooks={'request': [route]}, timeout=120)
    result = c.post('/api/login', json={'username': username, 'password': password})
    result.raise_for_status()
    c.headers['Cookie'] = '__Host-wiki=' + result.cookies['__Host-wiki']
    c.headers['X-CSRF'] = result.json()['csrf']
    return c


def api(c, method, path, **kwargs):
    result = c.request(method, '/api' + path, **kwargs)
    result.raise_for_status()
    return result.json()


def scope(c):
    return session_scope(c.headers['Cookie'].split('=', 1)[1], DEFAULT, c.headers['X-CSRF'])


def raw_peer(c, nid, epoch, *, foreign_origin=None, csrf=None, workspace_id=DEFAULT,
             foreign_host=False, omit_origin=False, omit_protocol=False):
    tcp = socket.create_connection(('tls', 443), timeout=10)
    try:
        destination = 'https://foreign.invalid' if foreign_host else origin
        ws = connect(destination.replace('https:', 'wss:') + '/api/collaboration/' + workspace_id + '/' + nid + '/ws',
                     sock=tcp, ssl=ctx, server_hostname='127.0.0.1',
                     origin=None if omit_origin else (foreign_origin or origin), subprotocols=[] if omit_protocol else [PROTOCOL],
                     additional_headers={'Cookie': c.headers['Cookie']},
                     compression=None, proxy=None, close_timeout=2, max_size=524288, legacy=True)
    except BaseException:
        tcp.close()
        raise
    ws.send(json.dumps({'type': 'hello', 'protocol': 1, 'epoch': epoch, 'csrf': csrf or c.headers['X-CSRF']}))
    return ws


class Peer:
    def __init__(self, c, nid, epoch, client_id):
        self.ws = raw_peer(c, nid, epoch)
        self.parts = {}
        self.doc = Doc({'body': Text(), 'title': Text()}, client_id=client_id, skip_gc=True)
        self.ready = self.until('ready')

    def until(self, kind):
        for _ in range(100):
            message = json.loads(self.ws.recv(timeout=10))
            if message['type'] == 'snapshot':
                self.parts[message['part']] = decode(message['data'])
                if len(self.parts) == message['parts']:
                    self.doc.apply_update(b''.join(self.parts[i] for i in range(message['parts'])))
                    self.parts.clear()
            if message['type'] == kind:
                return message
            if message['type'] == 'error':
                raise AssertionError('Unexpected sync code ' + message['code'])
        raise AssertionError('No bounded response')

    def send(self, raw, epoch, operation=None):
        operation = operation or str(uuid.uuid4())
        self.ws.send(json.dumps({'type': 'update', 'epoch': epoch, 'operation': operation, 'data': encode(raw)}))
        return self.until('ack')

    def close(self):
        self.ws.close()


def edit(state, text, client_id):
    doc = Doc({'body': Text(), 'title': Text()}, client_id=client_id, skip_gc=True)
    doc.apply_update(state)
    before = doc.get_state()
    # pycrdt text offsets are UTF-8 bytes; this is after the preserved BOM.
    doc['body'].insert(3, text)
    return doc, doc.get_update(before)


def closed(ws, no_content=False):
    try:
        for _ in range(64):
            message = json.loads(ws.recv(timeout=3))
            if no_content:
                assert message['type'] not in ('snapshot', 'ready'), 'Unauthorized document bytes'
    except ConnectionClosed:
        return True
    return False


owner = client(access['username'], access['password'])
if '--resume' in sys.argv:
    receipt = json.loads(receipt_path.read_text())
    checks = receipt['checks']
    nid, epoch = receipt['note'], receipt['epoch']
    peer = Peer(owner, nid, epoch, 9001)
    check('real_app_restart_reconstructs_committed_checkpoint', peer.ready['head'] == receipt['head'])
    ack = peer.send(decode(receipt['committed_update']), epoch, receipt['committed_operation'])
    check('lost_ack_retry_after_restart_is_exactly_once', ack['seq'] == receipt['head'])
    offline = peer.send(decode(receipt['offline_update']), epoch)
    check('offline_old_replica_merges_after_restart_compaction', offline['seq'] == receipt['head'] + 1)
    current = api(owner, 'GET', '/notes/' + nid)
    check('restart_merge_keeps_all_edits', all(text in current['body'] for text in ('Alice', 'Bob', 'Offline', 'Online')))
    peer.close()
    # Wait for the real index worker; retrieval uses canonical current revision.
    for _ in range(120):
        note = api(owner, 'GET', '/notes/' + nid)
        if note['indexed'] == note['rev']:
            break
        time.sleep(1)
    else:
        raise AssertionError('Collaboration materialization indexing did not converge')
    hits = api(owner, 'GET', '/search', params={'q': 'Offline', 'mode': 'keyword'})
    check('real_worker_search_indexes_materialized_revision', any(r['id'] == nid and r['revision'] == note['rev'] for r in hits))
    graph = api(owner, 'GET', '/graph')
    check('real_neo4j_materialization_keeps_note_identity', any(r['id'] == nid for r in graph['nodes']))
    pathlib.Path('/tmp/collaboration-report.json').write_text(json.dumps({'checks': checks, 'count': len(checks)}, indent=2))
    receipt_path.unlink()
    print('Synthetic collaboration checks passed: ' + str(len(checks)))
    raise SystemExit(0)

password = secrets.token_urlsafe(24)
suffix = uuid.uuid4().hex[:8]
alice = api(owner, 'POST', '/workspace/users', json={'username': 'sync-alice-' + suffix, 'password': password, 'role': 'editor'})
viewer = api(owner, 'POST', '/workspace/users', json={'username': 'sync-viewer-' + suffix, 'password': password, 'role': 'viewer'})
a, v = client(alice['username'], password), client(viewer['username'], password)
body = '\ufeff---\r\ntag: e\u0301\r\n---\r\n\r\n# Synthetic sync\r\n[[Missing]]\r\n<custom />\r\n'
nid = api(owner, 'POST', '/notes', json={'title': 'Synthetic collaboration ' + suffix, 'body': body})['id']
check('new_note_remains_http_default', api(owner, 'GET', '/notes/' + nid + '/collaboration')['mode'] == 'http')
opt_in = api(owner, 'POST', '/notes/' + nid + '/collaboration', json={'rev': 1, 'consent': 'enable-source-sync-v1'})
epoch = opt_in['epoch']
check('opt_in_preserves_id_revision_and_source_bytes', api(owner, 'GET', '/notes/' + nid)['rev'] == 1 and api(owner, 'GET', '/notes/' + nid)['body'].encode() == body.encode())
check('opt_in_requires_owner', a.post('/api/notes/' + nid + '/collaboration', json={'rev': 1, 'consent': 'enable-source-sync-v1'}).status_code == 403)
for method, data in [('PUT', {'rev': 1, 'title': 'Stale', 'body': 'overwrite'}), ('DELETE', {'rev': 1})]:
    response = owner.request(method, '/api/notes/' + nid, json=data)
    check('legacy_' + method.lower() + '_fenced', response.status_code == 409 and response.json()['detail'] == 'collaboration_required')
try:
    with db() as c:
        c.execute('UPDATE notes SET body=%s WHERE id=%s', ('older binary overwrite', nid))
except Exception as error:
    check('database_fences_older_binary', getattr(error, 'sqlstate', None) == '55000')
else:
    raise AssertionError('DB fence absent')
with patch.dict(os.environ, {'COLLABORATION_ENABLED': '0'}):
    try:
        save('Stale', 'overwrite', nid, 1, scope=scope(owner))
    except RuntimeError as error:
        check('transport_disabled_does_not_unfence_note', str(error) == 'collaboration_required')

os_ = scope(owner)
as_ = scope(a)
leases = [str(uuid.uuid4()), str(uuid.uuid4())]
store.reserve(os_, nid, epoch, leases[0])
store.reserve(as_, nid, epoch, leases[1])
snapshot = store.snapshot(os_, nid, epoch, leases[0], -1)
state = decode(snapshot['state'], 8 * 1024 * 1024)
da, ua = edit(state, 'Alice ', 1001)
db_, ub = edit(state, 'Bob ', 1002)
operation = str(uuid.uuid4())
with concurrent.futures.ThreadPoolExecutor(2) as pool:
    futures = [pool.submit(store.append, os_, nid, epoch, leases[0], operation, ua),
               pool.submit(store.append, as_, nid, epoch, leases[1], str(uuid.uuid4()), ub)]
    results = [f.result(timeout=20) for f in futures]
check('concurrent_transactions_merge_without_overwrite', {r['seq'] for r in results} == {1, 2})
current = api(owner, 'GET', '/notes/' + nid)
check('concurrent_materialization_preserves_untouched_bytes', current['body'].replace('Alice ', '').replace('Bob ', '').encode() == body.encode())
again = store.append(os_, nid, epoch, leases[0], operation, ua)
check('duplicate_operation_has_original_receipt_no_new_revision', again == results[0] and api(owner, 'GET', '/notes/' + nid)['rev'] == current['rev'])
try:
    store.append(os_, nid, epoch, leases[0], operation, ub)
except SyncError as error:
    check('same_operation_different_payload_rejected', error.code == 'operation_conflict')
else:
    raise AssertionError('Operation collision accepted')

with db() as c:
    versions = c.execute('SELECT * FROM versions WHERE note_id=%s ORDER BY rev', (nid,)).fetchall()
check('immutable_original_s3_revision_survives', s3().get_object(Bucket='wiki', Key=versions[0]['object_key'])['Body'].read() == body.encode())
check('materialized_s3_revision_matches_postgres', s3().get_object(Bucket='wiki', Key=versions[-1]['object_key'])['Body'].read() == current['body'].encode())
for statement, label in [('UPDATE collaboration_updates SET revision=revision WHERE note_id=%s', 'update'),
                         ('DELETE FROM collaboration_updates WHERE note_id=%s', 'delete')]:
    try:
        with db() as c:
            c.execute(statement, (nid,))
    except Exception as error:
        check('append_only_database_rejects_' + label, getattr(error, 'sqlstate', None) == '55000')
    else:
        raise AssertionError('Immutable log mutation accepted')

# Inject a real PostgreSQL failure after the immutable S3 write and before log
# commit. The orphan object is harmless; note, revision, log and job roll back.
failed_operation = str(uuid.uuid4())
with db() as c:
    c.execute('''CREATE FUNCTION synthetic_sync_failure() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN IF NEW.operation=''' + "'" + failed_operation + "'::uuid" + ''' THEN RAISE EXCEPTION 'synthetic fault'; END IF; RETURN NEW; END $$''')
    c.execute('CREATE TRIGGER synthetic_sync_failure BEFORE INSERT ON collaboration_updates FOR EACH ROW EXECUTE FUNCTION synthetic_sync_failure()')
try:
    snapshot = store.snapshot(os_, nid, epoch, leases[0], -1)
    _, failing = edit(decode(snapshot['state'], 8 * 1024 * 1024), 'Rollback ', 1003)
    try:
        store.append(os_, nid, epoch, leases[0], failed_operation, failing)
    except Exception:
        pass
    else:
        raise AssertionError('Injected DB failure did not fail')
    restored = api(owner, 'GET', '/notes/' + nid)
    check('injected_db_failure_rolls_back_materialization_and_log',
          (restored['body'], restored['rev']) == (current['body'], current['rev'])
          and store.snapshot(os_, nid, epoch, leases[0], -1)['head'] == 2)
finally:
    with db() as c:
        c.execute('DROP TRIGGER synthetic_sync_failure ON collaboration_updates')
        c.execute('DROP FUNCTION synthetic_sync_failure()')
with patch('app.store.s3', side_effect=OSError('synthetic storage fault')):
    try:
        store.append(os_, nid, epoch, leases[0], str(uuid.uuid4()), failing)
    except OSError:
        check('injected_s3_failure_does_not_ack_or_advance', store.snapshot(os_, nid, epoch, leases[0], -1)['head'] == 2)

# A short-lived synthetic DB session tests expiry during native work, without
# changing the owner's real fixture session or bypassing the public login budget.
ephemeral_token, ephemeral_csrf = secrets.token_urlsafe(32), secrets.token_urlsafe(32)
ephemeral_hash = hashlib.sha256(ephemeral_token.encode()).hexdigest()
with db() as c:
    c.execute("INSERT INTO sessions VALUES(%s,%s,clock_timestamp()+interval '1 minute',%s)",
              (ephemeral_hash, ephemeral_csrf, os_.principal.user_id))
expiring = session_scope(ephemeral_token, DEFAULT, ephemeral_csrf)
expiring_lease = str(uuid.uuid4())
store.reserve(expiring, nid, epoch, expiring_lease)
with db() as c:
    c.execute("UPDATE sessions SET expires=clock_timestamp()+interval '0.5 seconds' WHERE token=%s", (ephemeral_hash,))
codec = store.run_codec


def delayed_codec(payload):
    result = codec(payload)
    time.sleep(0.75)
    return result


try:
    with patch('app.collaboration_store.run_codec', side_effect=delayed_codec):
        store.append(expiring, nid, epoch, expiring_lease, str(uuid.uuid4()), failing)
except Exception as error:
    check('session_expiry_during_decode_is_a_commit_barrier',
          (getattr(error, 'code', None) == 'unauthorized' or getattr(error, 'status_code', None) == 401)
          and store.snapshot(os_, nid, epoch, leases[0], -1)['head'] == 2)
else:
    raise AssertionError('Expired session committed')
finally:
    store.release(expiring_lease)
    with db() as c:
        c.execute('DELETE FROM sessions WHERE token=%s', (ephemeral_hash,))


def expiry_boundary_regressions():
    """Real PostgreSQL authorization with controlled SQL/ASGI delay injection."""
    from app import collaboration_transport as transport
    token, csrf = secrets.token_urlsafe(32), secrets.token_urlsafe(32)
    digest = hashlib.sha256(token.encode()).hexdigest()
    with db() as c:
        c.execute("INSERT INTO sessions VALUES(%s,%s,clock_timestamp()+interval '1 minute',%s)",
                  (digest, csrf, os_.principal.user_id))
    short = session_scope(token, DEFAULT, csrf)
    lease = str(uuid.uuid4())
    store.reserve(short, nid, epoch, lease)

    def reset(seconds):
        with db() as c:
            c.execute("UPDATE sessions SET expires=clock_timestamp()+(%s * interval '1 second') WHERE token=%s", (seconds, digest))

    def canonical():
        with db() as c:
            note = c.execute('SELECT title,body,rev FROM notes WHERE id=%s', (nid,)).fetchone()
            doc = c.execute('SELECT head,materialized_rev FROM collaboration_documents WHERE note_id=%s', (nid,)).fetchone()
            versions = c.execute('SELECT count(*) AS n FROM versions WHERE note_id=%s', (nid,)).fetchone()['n']
            log = c.execute('SELECT count(*) AS n FROM collaboration_updates WHERE note_id=%s', (nid,)).fetchone()['n']
            return note, doc, versions, log

    class CaptureSocket:
        def __init__(self, delay=0):
            self.delay, self.frames = delay, []

        async def send(self, message):
            if self.delay:
                await asyncio.sleep(self.delay)  # Controlled ASGI backpressure.
            self.frames.append(message)

    original_require, original_stamp = AccessScope.require, AccessScope.stamp
    try:
        def slow_read(self, note_id, action='read', connection=None):
            if self is short:
                connection.execute('SELECT pg_sleep(0.4)')
            return original_require(self, note_id, action, connection)

        reset(0.25)
        output = CaptureSocket()
        try:
            with patch.object(AccessScope, 'require', slow_read):
                asyncio.run(transport.gated_send(output, short, nid, {'synthetic': 'private'}))
        except SyncError as error:
            check('expiry_after_slow_permission_sql_sends_no_bytes', error.code == 'unauthorized' and not output.frames)
        else:
            raise AssertionError('Expired permission lookup exposed bytes')

        reset(0.25)
        output = CaptureSocket(delay=0.4)
        try:
            asyncio.run(transport.gated_send(output, short, nid, {'synthetic': 'private'}))
        except (TimeoutError, SyncError):
            check('session_deadline_cancels_injected_asgi_backpressure_before_bytes', not output.frames)
        else:
            raise AssertionError('Backpressure outlived the session grant')

        actual_gate = transport.send_gate

        def delayed_handoff(*args):
            grant = actual_gate(*args)
            time.sleep(0.4)
            return grant

        reset(0.25)
        output = CaptureSocket()
        try:
            with patch.object(transport, 'send_gate', delayed_handoff):
                asyncio.run(transport.gated_send(output, short, nid, {'synthetic': 'private'}))
        except SyncError as error:
            check('expired_thread_to_event_loop_grant_sends_no_bytes', error.code == 'unauthorized' and not output.frames)
        else:
            raise AssertionError('Expired handoff exposed bytes')

        # Delay only the LAST permission lookup, after canonical save/log/stamp.
        # Both the real permission SQL and the final wall-clock SQL still run.
        for delay_location in ('permission', 'stamp_query'):
            final = {'stamped': False, 'delayed': False}

            def stamp(self, connection):
                original_stamp(self, connection)
                if self is short:
                    final['stamped'] = True
                    if delay_location == 'stamp_query':
                        connection.execute('SELECT pg_sleep(1.25)')
                        final['delayed'] = True

            def require(self, note_id, action='read', connection=None):
                if self is short and final['stamped'] and delay_location == 'permission':
                    connection.execute('SELECT pg_sleep(1.25)')
                    final['delayed'] = True
                return original_require(self, note_id, action, connection)

            reset(1)
            before = canonical()
            try:
                with patch.object(AccessScope, 'stamp', stamp), patch.object(AccessScope, 'require', require):
                    store.append(short, nid, epoch, lease, str(uuid.uuid4()), failing)
            except Exception as error:
                check('expiry_at_final_' + delay_location + '_rolls_back_revision_versions_and_log',
                      final['delayed'] and (getattr(error, 'code', None) == 'unauthorized'
                      or getattr(error, 'status_code', None) == 401) and canonical() == before)
            else:
                raise AssertionError('Expired final edit boundary committed')
    finally:
        store.release(lease)
        with db() as c:
            c.execute('DELETE FROM sessions WHERE token=%s', (digest,))


expiry_boundary_regressions()
store.compact(os_, nid, epoch)
with db() as c:
    row = c.execute('SELECT head,checkpoint_seq FROM collaboration_documents WHERE note_id=%s', (nid,)).fetchone()
    retained = c.execute('SELECT count(*) AS n FROM collaboration_updates WHERE note_id=%s AND payload IS NOT NULL', (nid,)).fetchone()['n']
check('checkpoint_verified_and_append_only_payloads_retained', row['head'] == row['checkpoint_seq'] == 2 and retained == 2)
for lease in leases:
    store.release(lease)

for kwargs, label in [({'foreign_origin': 'https://foreign.invalid'}, 'origin'), ({'csrf': 'wrong'}, 'csrf'),
                      ({'workspace_id': str(uuid.uuid4())}, 'workspace'),
                      ({'epoch': str(uuid.uuid4())}, 'epoch'),
                      ({'foreign_host': True}, 'host'), ({'omit_origin': True}, 'missing_origin'),
                      ({'omit_protocol': True}, 'missing_protocol')]:
    try:
        candidate_epoch = kwargs.pop('epoch', epoch)
        ws = raw_peer(owner, nid, candidate_epoch, **kwargs)
        denied = closed(ws, no_content=True)
        ws.close()
    except (InvalidStatus, ConnectionClosed):
        denied = True
    check('wss_' + label + '_denied_before_content', denied)

p = Peer(owner, nid, epoch, 2001)
extra = [Peer(owner, nid, epoch, 2100 + i) for i in range(3)]
ws = raw_peer(owner, nid, epoch)
check('database_user_socket_quota_rejects_fifth_connection', closed(ws, no_content=True))
ws.close()
for peer in extra:
    peer.close()
malformed = Peer(owner, nid, epoch, 2150)
malformed.ws.send('{')
check('malformed_json_returns_bounded_error', malformed.until('error')['code'] == 'invalid_message')
check('malformed_json_closes_connection', closed(malformed.ws))
malformed.close()
oversize = Peer(owner, nid, epoch, 2151)
oversize.ws.send('x' * 524289)
check('asgi_frame_limit_closes_oversized_input', closed(oversize.ws))
oversize.close()
pv = Peer(v, nid, epoch, 2002)
check('viewer_catches_up_read_only_without_presence_metadata', pv.ready['writable'] is False and set(pv.ready) == {'type', 'epoch', 'head', 'revision', 'writable'})
pv.ws.send(json.dumps({'type': 'update', 'epoch': epoch, 'operation': str(uuid.uuid4()), 'data': encode(ua)}))
check('viewer_write_denied_and_closed', closed(pv.ws))
pv.close()
pv = Peer(v, nid, epoch, 2200)
with db() as c:
    c.execute('UPDATE collaboration_rates SET frames=30,start_time=clock_timestamp() WHERE user_id=%s', (viewer['id'],))
pv.ws.send(json.dumps({'type': 'ping'}))
check('db_backed_rate_limit_is_enforced_on_message', pv.until('error')['code'] == 'rate_limited')
check('rate_limit_closes_connection', closed(pv.ws))
pv.close()
before = p.doc.get_state()
p.doc['body'].insert(3, 'Online ')
committed = p.doc.get_update(before)
committed_operation = str(uuid.uuid4())
ack = p.send(committed, epoch, committed_operation)
check('real_wss_ack_maps_committed_revision', ack['seq'] == 3 and ack['revision'] == current['rev'] + 1)
p.close()

# Active idle revocation and post-revocation write barrier.
pa = Peer(a, nid, epoch, 2003)
api(owner, 'PUT', '/workspace/members/' + alice['id'], json={'role': None})
check('membership_revocation_actively_kicks_idle_socket', closed(pa.ws))
try:
    store.append(as_, nid, epoch, str(uuid.uuid4()), str(uuid.uuid4()), ua)
except Exception:
    check('revoked_membership_cannot_commit_with_old_scope', api(owner, 'GET', '/notes/' + nid)['rev'] == ack['revision'])
pa.close()
api(owner, 'PUT', '/workspace/members/' + alice['id'], json={'role': 'editor'})
pa = Peer(a, nid, epoch, 2300)
api(owner, 'PUT', '/notes/' + nid + '/permissions', json={'restricted': True, 'parent_id': None, 'grants': []})
check('note_grant_revocation_kicks_idle_socket', closed(pa.ws, no_content=True))
pa.close()
api(owner, 'PUT', '/notes/' + nid + '/permissions', json={'restricted': False, 'parent_id': None, 'grants': []})
parent = api(owner, 'POST', '/notes', json={'title': 'Synthetic sync parent ' + suffix, 'body': 'synthetic parent'})['id']
api(owner, 'PUT', '/notes/' + nid + '/permissions', json={'restricted': False, 'parent_id': parent, 'grants': []})
pa = Peer(a, nid, epoch, 2301)
api(owner, 'PUT', '/notes/' + parent + '/permissions', json={'restricted': True, 'parent_id': None, 'grants': []})
check('ancestor_restriction_kicks_idle_socket', closed(pa.ws, no_content=True))
pa.close()
group = api(owner, 'POST', '/workspace/groups', json={'name': 'Synthetic sync group ' + suffix})['id']
api(owner, 'PUT', '/workspace/groups/' + group, json={'user_ids': [alice['id']]})
api(owner, 'PUT', '/notes/' + parent + '/permissions', json={'restricted': True, 'parent_id': None,
    'grants': [{'subject_kind': 'group', 'subject_id': group}]})
pa = Peer(a, nid, epoch, 2302)
api(owner, 'PUT', '/workspace/groups/' + group, json={'user_ids': []})
check('group_membership_revocation_kicks_idle_socket', closed(pa.ws, no_content=True))
pa.close()
api(owner, 'PUT', '/notes/' + parent + '/permissions', json={'restricted': False, 'parent_id': None, 'grants': []})
pa = Peer(a, nid, epoch, 2303)
api(owner, 'PUT', '/workspace/members/' + alice['id'], json={'role': 'viewer'})
pa.ws.send(json.dumps({'type': 'update', 'epoch': epoch, 'operation': str(uuid.uuid4()), 'data': encode(ua)}))
check('live_editor_downgrade_blocks_write_and_closes', closed(pa.ws))
pa.close()
pa = Peer(a, nid, epoch, 2004)
api(a, 'POST', '/logout')
check('logout_actively_kicks_idle_socket', closed(pa.ws))
pa.close()
a = client(alice['username'], password)
pa = Peer(a, nid, epoch, 2005)
with db() as c:
    c.execute('DELETE FROM sessions WHERE user_id=%s', (alice['id'],))
check('password_rotation_session_invalidation_kicks_socket', closed(pa.ws))
pa.close()

# Old offline replica still references the initial seed, across a checkpoint and
# real app restart. No client body snapshot is used as the canonical writer.
_, offline = edit(state, 'Offline ', 3001)
lease = str(uuid.uuid4())
store.reserve(os_, nid, epoch, lease)
with db() as c:
    target = c.execute('SELECT checkpoint_seq FROM collaboration_documents WHERE note_id=%s', (nid,)).fetchone()['checkpoint_seq'] + 64
for _ in range(target - ack['seq']):
    store.append(os_, nid, epoch, lease, str(uuid.uuid4()), b'\x00\x00')
with db() as c:
    row = c.execute('SELECT head,checkpoint_seq FROM collaboration_documents WHERE note_id=%s', (nid,)).fetchone()
check('automatic_64_operation_checkpoint_retains_log', row['head'] == row['checkpoint_seq'] == target)
store.release(lease)
p = Peer(owner, nid, epoch, 3100)
before = p.doc.get_state()
p.doc['body'].insert(3, 'LostAck ')
lost_update, lost_operation = p.doc.get_update(before), str(uuid.uuid4())
p.ws.send(json.dumps({'type': 'update', 'epoch': epoch, 'operation': lost_operation, 'data': encode(lost_update)}))
for _ in range(100):
    with db() as c:
        committed_row = c.execute('SELECT head FROM collaboration_documents WHERE note_id=%s', (nid,)).fetchone()
    if committed_row['head'] == target + 1:
        break
    time.sleep(0.05)
else:
    raise AssertionError('No committed update before simulated lost ack')
p.close()  # Deliberately never receive its ack; keep the local outbox receipt.
check('commit_survives_client_disconnect_before_ack_consumption', committed_row['head'] == target + 1)
store.compact(os_, nid, epoch)
receipt = {'checks': checks, 'note': nid, 'epoch': epoch, 'head': target + 1,
           'committed_update': encode(lost_update), 'committed_operation': lost_operation,
           'offline_update': encode(offline)}
receipt_path.write_text(json.dumps(receipt))
receipt_path.chmod(0o600)
print('Synthetic collaboration pre-restart checks passed: ' + str(len(checks)))
