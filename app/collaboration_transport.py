"""Default-off WebSocket adapter; each message and outgoing chunk has a live gate."""
import asyncio
import hashlib
import json
import os
import secrets
import sys
import time
import uuid

from fastapi import Depends, HTTPException, WebSocket, WebSocketDisconnect

from . import collaboration_store as store
from .access import AccessScope, workspace
from .domain.access import Principal
from .domain.collaboration import MAX_FRAME, MAX_STATE, PROTOCOL, SyncError, decode, encode, fields, identifier
from .collaboration_store import db
from .workspace_migration import POLICY_LOCK

# Only the bounded server entry point sets this. A feature environment variable
# alone cannot enable sockets on an ASGI server with unbounded frame queues.
LIMITED_SERVER = False
pending_connections = 0


def enabled():
    return os.getenv('COLLABORATION_ENABLED') == '1' and LIMITED_SERVER and sys.platform == 'linux'


async def blocking(function, *args):
    task = asyncio.create_task(asyncio.to_thread(function, *args))
    try:
        return await asyncio.shield(task)
    except asyncio.CancelledError:
        # A DB command may still commit after disconnect. Finish it before
        # teardown; it cannot be interrupted by cancelling a Python thread.
        try:
            await task
        finally:
            raise


def session_scope(cookie, workspace_id, csrf):
    digest = hashlib.sha256(cookie.encode()).hexdigest()
    with db() as c:
        session = c.execute('''SELECT s.* FROM sessions s JOIN app_users u ON u.id=s.user_id
          WHERE s.token=%s AND s.expires>clock_timestamp() AND NOT u.disabled''', (digest,)).fetchone()
    if not session or not isinstance(csrf, str) or len(csrf) > 256 or not secrets.compare_digest(csrf, session['csrf']):
        raise SyncError('unauthorized')
    return AccessScope(Principal(str(session['user_id']), workspace_id), state={'auth_session': digest})


def send_gate(scope, note_id):
    connection = db()
    try:
        connection.execute("SET LOCAL lock_timeout='3s'")
        connection.execute('SELECT pg_advisory_xact_lock_shared(%s)', (POLICY_LOCK,))
        deadline = store.authorize(connection, scope, note_id)
        return connection, deadline
    except BaseException:
        connection.close()
        raise


async def gated_send(socket, scope, note_id, value):
    # Serialize before obtaining the short-lived grant. The only await after
    # the event-loop deadline check is the actual ASGI send/backpressure wait.
    message = {'type': 'websocket.send', 'text': json.dumps(value, separators=(',', ':'), ensure_ascii=False)}
    pending = asyncio.create_task(asyncio.to_thread(send_gate, scope, note_id))
    try:
        connection, deadline = await asyncio.shield(pending)
    except asyncio.CancelledError:
        connection, _ = await pending
        await asyncio.to_thread(connection.close)
        raise
    try:
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            raise SyncError('unauthorized')
        async with asyncio.timeout(min(2, remaining)):
            await socket.send(message)
    finally:
        await asyncio.to_thread(connection.close)


async def read_message(socket, limit=MAX_FRAME):
    message = await socket.receive()
    if message['type'] == 'websocket.disconnect':
        raise WebSocketDisconnect(message.get('code', 1000))
    raw = message.get('text')
    if raw is None or len(raw.encode()) > limit:
        raise SyncError('capacity')
    try:
        value = json.loads(raw)
    except (ValueError, RecursionError):
        raise SyncError('invalid_message') from None
    if not isinstance(value, dict):
        raise SyncError('invalid_message')
    return value, len(raw.encode())


def install(app, origin, current, write_guard):
    @app.get('/api/notes/{nid}/collaboration')
    def capabilities(nid: str, row=Depends(current)):
        try:
            return {**store.capability(row['scope'], identifier(nid)), 'available': enabled()}
        except SyncError as error:
            raise HTTPException(409, error.code) from None

    @app.post('/api/notes/{nid}/collaboration')
    def opt_in(nid: str, body: dict, row=Depends(write_guard)):
        if not enabled():
            raise HTTPException(404, 'Not found')
        try:
            fields(body, ('rev', 'consent'))
            if type(body['rev']) is not int or body['consent'] != 'enable-source-sync-v1':
                raise SyncError('invalid_message')
            return store.enable(row['scope'], identifier(nid), body['rev'])
        except SyncError as error:
            raise HTTPException(409, error.code) from None

    @app.websocket('/api/collaboration/{workspace_id}/{note_id}/ws')
    async def synchronize(socket: WebSocket, workspace_id: str, note_id: str):
        global pending_connections
        if (not enabled() or socket.headers.get('origin') != origin
                or socket.headers.get('host') != origin.split('://', 1)[1]
                or PROTOCOL not in socket.scope.get('subprotocols', [])
                or pending_connections >= 32 or socket.query_params):
            await socket.close(code=1008)
            return
        pending_connections += 1
        lease, scope, incoming = None, None, None
        try:
            workspace_id, note_id = workspace(workspace_id), identifier(note_id)
            await socket.accept(subprotocol=PROTOCOL)
            async with asyncio.timeout(5):
                hello, _ = await read_message(socket, 16384)
                fields(hello, ('type', 'protocol', 'epoch', 'csrf'))
                if hello['type'] != 'hello' or hello['protocol'] != 1:
                    raise SyncError('protocol_mismatch')
                epoch = identifier(hello['epoch'])
                scope = await blocking(session_scope, socket.cookies.get('__Host-wiki', ''), workspace_id, hello['csrf'])
                lease = str(uuid.uuid4())
                await blocking(store.reserve, scope, note_id, epoch, lease)
            known = -1
            incoming = asyncio.create_task(read_message(socket))
            while True:
                # Polling the durable head also actively kicks idle revoked
                # sessions without depending on a process-local notification bus.
                state = await blocking(store.snapshot, scope, note_id, epoch, lease, known)
                if state is not None:
                    raw = decode(state.pop('state'), MAX_STATE)
                    chunks = [raw[i:i + 256 * 1024] for i in range(0, len(raw), 256 * 1024)]
                    async with asyncio.timeout(4):
                        for part, chunk in enumerate(chunks):
                            await gated_send(socket, scope, note_id, {'type': 'snapshot', 'epoch': epoch,
                                'head': state['head'], 'part': part, 'parts': len(chunks), 'data': encode(chunk)})
                        await gated_send(socket, scope, note_id, {'type': 'ready', 'epoch': epoch, **state})
                    known = state['head']
                done, _ = await asyncio.wait({incoming}, timeout=1)
                if not done:
                    continue
                message, size = incoming.result()
                incoming = None
                await blocking(store.receive, scope, note_id, epoch, lease, size)
                kind = message.get('type')
                if kind == 'update':
                    fields(message, ('type', 'epoch', 'operation', 'data'))
                    if identifier(message['epoch']) != epoch:
                        raise SyncError('epoch_changed')
                    ack = await blocking(store.append, scope, note_id, epoch, lease,
                                         identifier(message['operation']), decode(message['data']))
                    await gated_send(socket, scope, note_id, ack)
                elif kind == 'ping':
                    fields(message, ('type',))
                    await gated_send(socket, scope, note_id, {'type': 'pong'})
                else:
                    raise SyncError('invalid_message')
                incoming = asyncio.create_task(read_message(socket))
        except WebSocketDisconnect:
            pass
        except (SyncError, HTTPException, ValueError, TimeoutError) as error:
            if scope is not None:
                try:
                    code = error.code if isinstance(error, SyncError) else 'unauthorized'
                    await gated_send(socket, scope, note_id, {'type': 'error', 'code': code})
                except Exception:
                    pass
            try:
                await socket.close(code=1008)
            except Exception:
                pass
        except Exception:
            try:
                await socket.close(code=1011)
            except Exception:
                pass
        finally:
            if incoming is not None:
                incoming.cancel()
                await asyncio.gather(incoming, return_exceptions=True)
            if lease is not None:
                try:
                    await blocking(store.release, lease)
                except Exception:
                    pass  # Expiring lease is the crash-safe cleanup fallback.
            pending_connections -= 1
