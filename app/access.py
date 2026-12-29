"""Live, uncached authorization and response exposure serialization.

Every response is buffered and its policy version checked under a shared lock.
Policy/content/session/token mutations take the exclusive transaction lock through
database triggers. A revocation committed before this final boundary denies the
entire buffered response. A response already holding the shared lock linearizes
before the revocation; revocation waits until its ASGI send completes. Bytes
already handed to the server/network cannot be recalled. There is no application
result cache; HTTP responses forbid storage. An old result must never be replayed
without the same final version check, including after an allow-then-revoke cycle.
"""
import asyncio
from dataclasses import dataclass, field
import math
import time
from uuid import UUID

from fastapi import HTTPException
from psycopg import OperationalError
from psycopg.errors import LockNotAvailable, QueryCanceled
from starlette.responses import JSONResponse

from . import agent_stream
from .domain.access import Principal, permits
from .infra.storage import db
from .adoption_audience import (
    filter_adopted_targets,
    validate_continuing_mutation,
)
from .workspace_migration import DEFAULT, POLICY_LOCK

SEND_TIMEOUT_SECONDS = 30

_STREAM_ENFORCED_HEADERS = frozenset({
    b'content-type', b'cache-control', b'x-accel-buffering', b'vary',
    b'content-length',
})


def _stream_placeholder(messages):
    """Return final stream start headers only for an empty 200 NDJSON start."""
    starts = [m for m in messages if m.get('type') == 'http.response.start']
    if len(starts) != 1 or messages[0].get('type') != 'http.response.start':
        return None
    start = starts[0]
    if start.get('status') != 200:
        return None
    headers = list(start.get('headers') or [])
    content_types = [
        value for key, value in headers if bytes(key).lower() == b'content-type'
    ]
    if (
        len(content_types) != 1
        or bytes(content_types[0]).decode('latin-1').strip().lower()
        != agent_stream.NDJSON_CONTENT_TYPE.lower()
    ):
        return None
    for message in messages[1:]:
        if message.get('type') != 'http.response.body':
            return None
        if message.get('body', b''):
            return None
    final = [
        (key, value) for key, value in headers
        if bytes(key).lower() not in _STREAM_ENFORCED_HEADERS
    ]
    final.extend((key.lower().encode('ascii'), value.encode('ascii'))
                 for key, value in agent_stream.STREAM_HEADERS.items())
    return {
        'type': 'http.response.start',
        'status': 200,
        'headers': final,
    }


def version(c):
    return c.execute('SELECT version FROM access_version WHERE id=1').fetchone()['version']


@dataclass(frozen=True)
class AccessScope:
    principal: Principal
    permission: str = 'read'
    state: dict | None = field(default=None,compare=False)

    def stamp(self,c):
        validate_continuing_mutation(self,c,db)
        if self.state is not None:self.state['policy_version']=version(c)

    def authenticate(self,c):
        if self.principal.token_id:raise HTTPException(403,'Read-only principal')
        if not c.execute('SELECT 1 FROM app_users WHERE id=%s AND NOT disabled',(self.principal.user_id,)).fetchone():raise HTTPException(401,'Login required')
        if self.state and self.state.get('auth_session'):
            if not c.execute('SELECT 1 FROM sessions WHERE token=%s AND user_id=%s AND expires>now()',(self.state['auth_session'],self.principal.user_id)).fetchone():raise HTTPException(401,'Login required')
        try:c._graphstead_policy_managed=True
        except AttributeError:pass

    def ids(self, connection=None, action='read'):
        if connection is None:
            with db() as c:
                return self.ids(c, action)
        c=connection;p=self.principal
        user=c.execute('SELECT 1 FROM app_users WHERE id=%s AND NOT disabled',(p.user_id,)).fetchone()
        if not user:return []
        member=c.execute('''SELECT m.role FROM workspace_members m
          WHERE m.workspace_id=%s AND m.user_id=%s''',(p.workspace_id,p.user_id)).fetchone()
        token=None
        if p.token_id:
            token=c.execute('''SELECT note_ids,scopes,scope_type FROM mcp_tokens WHERE id=%s AND issuer_id=%s
              AND workspace_id=%s AND NOT revoked AND expires>now()''',(p.token_id,p.user_id,p.workspace_id)).fetchone()
            if not token or self.permission not in token['scopes'] or action!='read':return []
        allowlist=None
        if token and token['scope_type']=='notes':
            allowlist={str(n) for n in token['note_ids']}
        result=set()
        if member:
            groups={str(r['group_id']) for r in c.execute('SELECT group_id FROM group_members WHERE workspace_id=%s AND user_id=%s',(p.workspace_id,p.user_id))}
            notes={str(r['id']):r for r in c.execute('SELECT id,parent_id,restricted,deleted FROM notes WHERE workspace_id=%s',(p.workspace_id,))}
            grants={}
            for r in c.execute('SELECT g.* FROM note_grants g JOIN notes n ON n.id=g.note_id WHERE n.workspace_id=%s',(p.workspace_id,)):
                grants.setdefault(str(r['note_id']),set()).add((r['subject_kind'],str(r['subject_id'])))
            for nid,note in notes.items():
                if note['deleted'] or (allowlist is not None and nid not in allowlist):continue
                if member['role']=='owner' and permits('owner',p.user_id,groups,[],action):
                    result.add(nid)
                    continue
                chain=[];seen=set();node=note
                while node:
                    key=str(node['id'])
                    if key in seen or node['deleted']:break
                    seen.add(key);chain.append({'restricted':node['restricted'],'subjects':grants.get(key,set())})
                    if node['parent_id'] is None:
                        if permits(member['role'],p.user_id,groups,chain,action):result.add(nid)
                        break
                    node=notes.get(str(node['parent_id']))
        # Direct note-level shares (viewer -> read, editor -> read + write).
        # Workspace-scoped MCP tokens remain strictly bounded to token.workspace_id.
        if action in ('read','write'):
            share_rows=c.execute('''SELECT s.note_id, s.role, n.workspace_id FROM note_shares s
              JOIN notes n ON n.id=s.note_id
              WHERE s.user_id=%s AND NOT n.deleted''',(p.user_id,)).fetchall()
            for s in share_rows:
                nid=str(s['note_id'])
                if action=='write' and s['role']!='editor':continue
                if token and token['scope_type']=='workspace' and str(s['workspace_id'])!=p.workspace_id:continue
                if allowlist is not None and nid not in allowlist:continue
                result.add(nid)
        if result and action in ('read','write'):
            result=set(filter_adopted_targets(c,p,sorted(result),action))
        return sorted(result)

    def require(self, nid, action='read', connection=None):
        nid=str(UUID(str(nid)))
        if nid not in self.ids(connection,action):raise HTTPException(404,'Note not found or outside permitted scope')
        return nid

    def member(self, c):
        self.authenticate(c)
        if not c.execute('SELECT 1 FROM workspace_members WHERE workspace_id=%s AND user_id=%s',
                         (self.principal.workspace_id,self.principal.user_id)).fetchone():
            raise HTTPException(403,'Workspace membership required')

    def admin(self, connection=None):
        if connection is None:
            with db() as c:return self.admin(c)
        p=self.principal
        row=connection.execute('''SELECT 1 FROM workspace_members m JOIN app_users u ON u.id=m.user_id
          WHERE m.workspace_id=%s AND m.user_id=%s AND m.role='owner' AND NOT u.disabled''',(p.workspace_id,p.user_id)).fetchone()
        if not row or p.token_id:raise HTTPException(403,'Workspace owner required')

    def can_create(self, connection):
        p=self.principal
        row=connection.execute('''SELECT 1 FROM workspace_members m JOIN app_users u ON u.id=m.user_id
          WHERE m.workspace_id=%s AND m.user_id=%s AND m.role IN ('owner','editor') AND NOT u.disabled''',(p.workspace_id,p.user_id)).fetchone()
        if not row or p.token_id:raise HTTPException(403,'Workspace write access required')


def workspace(value):
    return str(UUID(str(value or DEFAULT)))


class PolicyBoundary:
    """Bounded private response gate, with one typed deferred NDJSON exception.

    All API/MCP responses are buffered and rechecked under a shared transaction
    lock.  The sole exception is an exact ``POST /api/agent/run`` with the exact
    single ``Accept: application/x-ndjson`` value: the route may install one
    typed ``AgentRunStream`` plus an empty 200 NDJSON placeholder for the private
    capability issued here.  Only that exact capability/instance/placeholder is
    consumed; the stream's writer then authorizes each immutable frame in its
    own short transaction (closing before the outer send) and owns the real
    response start/body sends.  Dependency failures, buffered JSON, MCP and
    every malformed or unmarked response stay on the existing buffered gate.
    """
    def __init__(self, app):self.app=app

    async def __call__(self, scope, receive, send):
        if scope['type']!='http' or not scope['path'].startswith(('/api/','/mcp')):
            return await self.app(scope,receive,send)
        def snapshot():
            with db() as c:return version(c)
        initial=await asyncio.to_thread(snapshot)
        state=scope.setdefault('state',{});state['policy_version']=initial
        if agent_stream.is_ndjson_request(scope):
            state[agent_stream.CAPABILITY_KEY]=agent_stream.CAPABILITY
        messages=[];size=0
        async def buffer(message):
            nonlocal size
            if message['type']=='http.response.body':size+=len(message.get('body',b''))
            if size>64*1024*1024:raise RuntimeError('Private response exceeds bounded buffer')
            messages.append(message)
        await self.app(scope,receive,buffer)
        capability=state.pop(agent_stream.CAPABILITY_KEY,None)
        stream=state.pop(agent_stream.STREAM_KEY,None)
        if stream is not None:
            start_msg=None
            if (
                capability is agent_stream.CAPABILITY
                and isinstance(stream,agent_stream.AgentRunStream)
                and scope.get('method')=='POST'
                and scope.get('path')=='/api/agent/run'
                and agent_stream.is_ndjson_request(scope)
            ):
                start_msg=_stream_placeholder(messages)
            if start_msg is None:
                # Marked but malformed: fail closed before starting any work.
                await JSONResponse(
                    {'detail':'chat_unavailable'},503,headers={'Cache-Control':'no-store'}
                )(scope,receive,send)
                return
            await stream.serve(receive,send,start_msg)
            return
        def gate():
            deadline = state.get('policy_lock_deadline')
            flagged = isinstance(deadline, (int, float))
            c=db()
            try:
                if flagged:
                    remaining_ms = math.floor((deadline - time.monotonic()) * 1000)
                    if remaining_ms <= 0:
                        state['policy_lock_deadline'] = 0.0
                        c.close()
                        return None,503,'Service temporarily unavailable'
                    lock_ms = max(1, min(3000, remaining_ms))
                    statement_ms = max(1, min(30000, remaining_ms))
                    c.execute(f"SET LOCAL lock_timeout='{int(lock_ms)}ms'")
                    c.execute(f"SET LOCAL statement_timeout='{int(statement_ms)}ms'")
                else:
                    c.execute("SET LOCAL lock_timeout='30000ms'")
                c.execute('SELECT pg_advisory_xact_lock_shared(%s)',(POLICY_LOCK,))
                if flagged:
                    remaining_ms = math.floor((deadline - time.monotonic()) * 1000)
                    if remaining_ms <= 0:
                        state['policy_lock_deadline'] = 0.0
                        c.close()
                        return None,503,'Service temporarily unavailable'
                    statement_ms = max(1, min(30000, remaining_ms))
                    c.execute(f"SET LOCAL statement_timeout='{int(statement_ms)}ms'")
                if state.get('policy_version')!=version(c):
                    check = state.get('agent_check')
                    if check is None:
                        return c,409,'Access changed; retry request'
                    try:
                        check(c)
                    except HTTPException as exc:
                        return c,exc.status_code,exc.detail
                if state.get('auth_session') and not c.execute('SELECT 1 FROM sessions s JOIN app_users u ON u.id=s.user_id WHERE s.token=%s AND s.expires>clock_timestamp() AND NOT u.disabled',(state['auth_session'],)).fetchone():return c,401,'Login required'
                if state.get('auth_token') and not c.execute('SELECT 1 FROM mcp_tokens t JOIN app_users u ON u.id=t.issuer_id JOIN workspace_members m ON m.workspace_id=t.workspace_id AND m.user_id=t.issuer_id WHERE t.id=%s AND NOT t.revoked AND t.expires>clock_timestamp() AND NOT u.disabled',(state['auth_token'],)).fetchone():return c,401,'MCP permission denied'
                if flagged and time.monotonic() >= deadline:
                    state['policy_lock_deadline'] = 0.0
                    c.close()
                    return None,503,'Service temporarily unavailable'
                return c,None,None
            except (LockNotAvailable, QueryCanceled, OperationalError):
                if flagged:
                    state['policy_lock_deadline'] = 0.0
                c.close()
                return None,503,'Service temporarily unavailable'
            except BaseException:
                c.close()
                raise
        # Database waits must not block the event loop: another response can be
        # holding the shared lock while awaiting ASGI backpressure on this loop.
        pending=asyncio.create_task(asyncio.to_thread(gate))
        try:c,status,detail=await asyncio.shield(pending)
        except asyncio.CancelledError:
            c,_,_=await pending
            if c is not None:
                await asyncio.to_thread(c.close)
            raise
        try:
            async with asyncio.timeout(SEND_TIMEOUT_SECONDS):
                if status:
                    return await JSONResponse({'detail':detail},status,headers={'Cache-Control':'no-store'})(scope,receive,send)
                for message in messages:
                    if message['type']=='http.response.start':
                        message['headers']=[(k,v) for k,v in message.get('headers',[]) if k.lower()!=b'cache-control']+[(b'cache-control',b'no-store')]
                    await send(message)
        finally:
            if c is not None:
                await asyncio.to_thread(c.close)
