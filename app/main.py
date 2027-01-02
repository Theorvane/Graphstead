import asyncio, base64, contextlib, hashlib, html, io, json, logging, os, re, secrets, threading, time, uuid, zipfile
from datetime import datetime, timezone
from urllib.parse import quote
from argon2 import PasswordHasher
from fastapi import FastAPI, Request, HTTPException, Depends, UploadFile, File
from fastapi.responses import HTMLResponse, JSONResponse, Response
from fastapi.staticfiles import StaticFiles
from fastapi.exceptions import RequestValidationError
from fastapi.exception_handlers import request_validation_exception_handler
from .domain.preview import render_preview
from .application.notes import NoteService
from . import read_service
from .mcp_surface import mcp, surface, initialize_tokens
from . import organization
from . import jev
from . import owner_setup
from . import auth_settings
from . import share_links
from . import plugins_api
from . import agent_actions
from . import agent_api
from . import chat_outbox
from . import collections_api
from . import properties_api
from . import note_templates_api
from . import covers_api
from . import cover_store
from .application import cover_commands
from .domain import cover_rules
from . import embedding_api
from .infra import embedding_provider as provider
from .llm.security import SecurityError
from . import voice_api
from . import meetings_api
from . import awareness_api
from . import saved_searches_api
from . import heading_anchors_api
from . import knowledge_service
from . import knowledge_adoption
from .knowledge_artifacts import AdoptionPolicyError, DerivedArtifactError
from . import generation_service
from . import artifact_service
from .access import AccessScope,PolicyBoundary,workspace,version
from .domain.access import Principal
from .workspace_migration import OWNER,DEFAULT,POLICY_LOCK
from .workspace_api import mutation
from psycopg.errors import UniqueViolation
from .store import (
    db, graph, initialize, save, reindex, embed, vector, normalize, s3, title_ok,
    s3_client, upload_note_object, commit_uploaded_note, cleanup_note_objects,
    log_storage_timing, log_ambiguous_commit, REQUEUE_IF_UNCLAIMED,
)

@contextlib.asynccontextmanager
async def lifespan(app):
    if not chat_outbox.key_ready():
        logging.getLogger('graphstead.chat').warning(
            'CHAT_OUTBOX_KEY is missing or invalid; chat history and pending turns fail closed with 503.'
        )
    # Startup waits for all stores, including Neo4j, without exposing errors.
    for _ in range(90):
        try:
            initialize(); initialize_tokens(); break
        except Exception: time.sleep(2)
    else: raise RuntimeError('Storage initialization failed')
    async with mcp.session_manager.run():
        yield

app=FastAPI(lifespan=lifespan,docs_url=None,redoc_url=None,openapi_url=None)
app.mount('/mcp',surface)
app.mount('/static',StaticFiles(directory='app/static'),name='static')
ph=PasswordHasher()
ORIGIN=os.environ['ORIGIN']
from .collaboration_awareness_ws import create_awareness_runtime, register_awareness_ws
awareness_runtime=create_awareness_runtime()
OWNER_HASH=owner_setup.environment_hash()

def digest(token): return hashlib.sha256(token.encode()).hexdigest()
def _session_row(request:Request, workspace_override=None):
    token=request.cookies.get('__Host-wiki','')
    with db() as c:
        row=c.execute('SELECT s.*, u.username, u.display_name FROM sessions s JOIN app_users u ON u.id=s.user_id WHERE s.token=%s AND s.expires>now() AND NOT u.disabled',(digest(token),)).fetchone()
        if not row: raise HTTPException(401,'Login required')
        header_wid=request.headers.get('x-workspace-id')
        if workspace_override is not None:
            # Media path workspace is a selector only; reject conflicting headers.
            try:
                path_wid=workspace(workspace_override)
            except (ValueError, TypeError):
                raise HTTPException(400,'cover_unavailable')
            if str(path_wid)!=str(workspace_override):
                raise HTTPException(400,'cover_unavailable')
            if header_wid:
                try:
                    header_canonical=workspace(header_wid)
                except (ValueError, TypeError):
                    raise HTTPException(400,'cover_unavailable')
                if header_canonical!=path_wid:
                    raise HTTPException(400,'cover_unavailable')
            wid=path_wid
        else:
            if request.url.path == '/api/export' and request.query_params.get('workspace'):
                header_wid = request.query_params['workspace']
            if header_wid:
                wid=workspace(header_wid)
            else:
                mem=c.execute('''SELECT workspace_id FROM workspace_members WHERE user_id=%s
                  ORDER BY (workspace_id=%s) DESC, (role='owner') DESC, workspace_id LIMIT 1''',
                  (row['user_id'],DEFAULT)).fetchone()
                wid=str(mem['workspace_id']) if mem else DEFAULT
        role_row=c.execute('SELECT role FROM workspace_members WHERE workspace_id=%s AND user_id=%s',(wid,row['user_id'])).fetchone()
    row['workspace_id']=wid
    row['role']=role_row['role'] if role_row else None
    row['scope']=AccessScope(Principal(str(row['user_id']),wid),state=request.scope.setdefault('state',{}))
    request.state.auth_session=row['token']
    return row


def current(request:Request):
    return _session_row(request)


def session_for_workspace(request:Request,workspace_override):
    return _session_row(request,workspace_override)
def write_guard(request:Request,session=Depends(current)):
    if request.headers.get('origin')!=ORIGIN or not secrets.compare_digest(request.headers.get('x-csrf',''),session['csrf']):
        raise HTTPException(403,'CSRF validation failed')
    return session

def _security_headers(style_nonce, microphone='()'):
    return {
        'Content-Security-Policy':f"default-src 'self'; script-src 'self'; style-src 'self' 'nonce-{style_nonce}'; style-src-attr 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'",
        'X-Content-Type-Options':'nosniff','Referrer-Policy':'no-referrer',
        'Cache-Control':'no-store','Strict-Transport-Security':'max-age=31536000',
        'Permissions-Policy':f'camera=(),microphone={microphone},geolocation=()'}

@app.middleware('http')
async def security(request,call_next):
    # Reject unknown hosts even when the app is reached on an internal network.
    if request.headers.get('host')!=ORIGIN.split('://',1)[1]:
        return Response('Unknown host',status_code=400,headers={'Cache-Control':'no-store'})
    request.state.style_nonce=secrets.token_urlsafe(24)
    response=await call_next(request)
    microphone='(self)' if request.method=='GET' and request.url.path=='/' else '()'
    response.headers.update(_security_headers(request.state.style_nonce,microphone))
    return response

def credential_route(request):
    return request.url.path in ('/api/login','/api/signup') or request.url.path.startswith('/api/setup/')

def voice_route(request):
    return (
        request.url.path == '/api/settings/voice'
        or (request.url.path.startswith('/api/notes/') and request.url.path.endswith('/transcribe'))
    )

def meeting_route(request):
    path = request.url.path
    return (
        path == '/api/settings/meetings'
        or path.startswith('/api/meetings/')
        or (path.startswith('/api/notes/') and '/meetings' in path)
    )

@app.exception_handler(RequestValidationError)
async def invalid_request(request,error):
    # Framework errors include raw input/body by default. Never serialize or log
    # those error objects on credential routes, even before route admission.
    is_agent_path = (
        request.url.path in ('/api/agent/settings','/api/agent/test','/api/agent/models','/api/agent/selection','/api/agent/run','/api/agent/desktop-oauth')
        or request.url.path.startswith('/api/agent/sessions')
    )
    is_embedding_path = request.url.path == '/api/settings/embedding'
    is_awareness_path = request.url.path == '/api/settings/awareness'
    is_voice_path = voice_route(request)
    is_cover_path = request.url.path.startswith('/api/covers/') or (
        request.url.path.startswith('/api/public/share/') and '/cover/' in request.url.path
    )
    if is_cover_path:
        return JSONResponse({'detail':'cover_unavailable'},400)
    is_meeting_path = meeting_route(request)
    if credential_route(request) or is_agent_path or is_embedding_path or is_awareness_path or is_voice_path or is_meeting_path:
        detail = (
            'Invalid meeting request' if is_meeting_path else (
                'Invalid voice request' if is_voice_path else (
                    'Invalid embedding settings request' if is_embedding_path else (
                        'Invalid awareness settings request' if is_awareness_path else 'Invalid authentication request'
                    )
                )
            )
        )
        return JSONResponse({'detail':detail},422)
    return await request_validation_exception_handler(request,error)

@app.exception_handler(ValueError)
async def bad_value(r,e):
    is_agent_path = (
        r.url.path in ('/api/agent/settings','/api/agent/test','/api/agent/models','/api/agent/selection','/api/agent/run','/api/agent/desktop-oauth')
        or r.url.path.startswith('/api/agent/sessions')
    )
    is_cover_path = r.url.path.startswith('/api/covers/') or (
        r.url.path.startswith('/api/public/share/') and '/cover/' in r.url.path
    )
    safe_msg = 'cover_unavailable' if is_cover_path else 'Invalid authentication request' if credential_route(r) else (
        'Invalid meeting request' if meeting_route(r) else (
            'Invalid voice request' if voice_route(r) else (
                'Invalid embedding settings request' if r.url.path == '/api/settings/embedding' else (
                    'Invalid awareness settings request' if r.url.path == '/api/settings/awareness' else (
                        'Invalid agent request' if is_agent_path else str(e)
                    )
                )
            )
        )
    )
    return JSONResponse({'detail': safe_msg}, 400)
@app.exception_handler(UnicodeDecodeError)
async def invalid_encoding(r,e): return JSONResponse({'detail':'Import must be UTF-8 Markdown'},400)
@app.exception_handler(LookupError)
async def missing(r,e): return JSONResponse({'detail':'Note not found'},404)
@app.exception_handler(RuntimeError)
async def conflict(r,e): return JSONResponse({'detail':str(e)},409)
@app.exception_handler(UniqueViolation)
async def duplicate(r,e): return JSONResponse({'detail':'Title already exists'},409)

@app.get('/',response_class=HTMLResponse)
def home(request:Request): return open('app/static/index.html').read().replace('__STYLE_NONCE__',request.state.style_nonce)

@app.get('/s/{token}',response_class=HTMLResponse)
def shared_page_shell(token:str,request:Request):
    return open('app/static/index.html').read().replace('__STYLE_NONCE__',request.state.style_nonce)

@app.post('/api/login')
def login(request:Request,body:dict):
    # JSON-only + exact Origin prevents login CSRF. No cross-origin policy.
    if request.headers.get('origin')!=ORIGIN: raise HTTPException(403,'Origin denied')
    owner_setup.throttle(request)
    with db() as c:
        user=c.execute('SELECT * FROM app_users WHERE username=%s AND NOT disabled',(str(body.get('username','')),)).fetchone()
    encoded=user['password_hash'] if user else None
    if user and str(user['id'])==OWNER and encoded is None:encoded=OWNER_HASH
    try: valid=bool(encoded) and ph.verify(encoded,str(body.get('password','')))
    except Exception: valid=False
    if not valid:
        raise HTTPException(401,'Invalid login')
    token=secrets.token_urlsafe(32); csrf=secrets.token_urlsafe(32)
    with db() as c:
        c.execute('DELETE FROM sessions WHERE expires<now()')
        c.execute("INSERT INTO sessions(token,csrf,expires,user_id) VALUES(%s,%s,now()+interval '12 hours',%s)",(digest(token),csrf,user['id']))
        mem=c.execute('''SELECT workspace_id,role FROM workspace_members WHERE user_id=%s
          ORDER BY (workspace_id=%s) DESC, (role='owner') DESC, workspace_id LIMIT 1''',(user['id'],DEFAULT)).fetchone()
        request.state.policy_version=version(c)
        request.state.auth_session=digest(token)
    res=JSONResponse({
        'csrf':csrf,
        'user':{'id':str(user['id']),'username':user['username'],'display_name':user['display_name'],'is_admin':str(user['id'])==OWNER},
        'workspace_id':str(mem['workspace_id']) if mem else DEFAULT,
        'role':mem['role'] if mem else None,
    })
    res.set_cookie('__Host-wiki',token,secure=True,httponly=True,samesite='strict',max_age=43200,path='/')
    return res

@app.get('/api/session')
def session(row=Depends(current)):
    return {
        'csrf':row['csrf'],
        'user':{'id':str(row['user_id']),'username':row['username'],'display_name':row['display_name'],'is_admin':str(row['user_id'])==OWNER},
        'workspace_id':row['workspace_id'],
        'role':row['role'],
    }
@app.post('/api/logout')
def logout(request:Request,row=Depends(write_guard)):
    with db() as c:
        c.execute('DELETE FROM sessions WHERE token=%s',(row['token'],))
        row['scope'].stamp(c)
        request.state.auth_session=None
    r=JSONResponse({'ok':True}); r.delete_cookie('__Host-wiki',path='/',secure=True,httponly=True,samesite='strict'); return r

note_service=NoteService(save,read_service.read_note)

@app.get('/api/notes')
def notes(row=Depends(current)):
    suffix,params=read_service.allowed_sql(row['scope'],'n.id')
    with db() as c:
        return c.execute("SELECT n.id,n.title,n.rev,n.indexed,n.updated,n.workspace_id,n.parent_id,n.restricted,n.icon,n.cover,CASE WHEN cardinality(m.categories)>0 THEN m.categories[1] WHEN position(': ' in n.title)>0 THEN split_part(n.title,': ',1) ELSE '문서' END AS notebook FROM notes n LEFT JOIN manual_annotations m ON m.note_id=n.id WHERE NOT n.deleted AND n.workspace_id=%s"+suffix+" ORDER BY n.title LIMIT 5000",[row['scope'].principal.workspace_id]+params).fetchall()
@app.get('/api/notes/{nid}')
def note(nid:str,row=Depends(current)):
    n=read_service.read_note(nid,row['scope'])
    if n['parent_id'] and str(n['parent_id']) not in row['scope'].ids():n['parent_id']=None
    return n
@app.post('/api/notes')
def create(body:dict,row=Depends(write_guard)):
    return {'id':save(str(body.get('title','')),str(body.get('body','')),scope=row['scope'],parent_id=body.get('parent_id'))}
@app.put('/api/notes/{nid}')
def update(nid:str,body:dict,row=Depends(write_guard)):
    return {'id':save(str(body.get('title','')),str(body.get('body','')),nid,body.get('rev'),scope=row['scope'])}
@app.delete('/api/notes/{nid}')
def delete(nid:str,body:dict,row=Depends(write_guard)):
    scope=row['scope']
    n=read_service.read_note(nid,scope)
    if str(n['workspace_id'])!=scope.principal.workspace_id:
        raise HTTPException(403,'Only workspace members may delete this note')
    expected_rev=body.get('rev')
    if type(expected_rev) is not int or expected_rev!=int(n['rev']):
        raise RuntimeError('Revision conflict; reload before saving')
    expected_int=expected_rev
    # Upload tombstone outside POLICY_LOCK (SQL-only lock lifetime per #67).
    uploaded_ledger=[]
    commit_attempted=False
    try:
        _uploaded_client,uploaded_key=upload_note_object(
            n['id'],expected_int+1,n['body'],ledger=uploaded_ledger
        )
        lock_started=None
        try:
            with db() as c:
                c.execute('SELECT pg_advisory_xact_lock(%s)',(POLICY_LOCK,))
                lock_started=time.monotonic()
                scope.authenticate(c)
                scope.require(n['id'],'write',c)
                commit_uploaded_note(
                    n['title'],n['body'],uploaded_key,
                    connection=c,note_id=n['id'],expected=expected_int,deleted=True,
                    scope=scope,acquire_lock=False,verify_scope=False,stamp_scope=False,
                    has_external_connection=False,
                )
                # Trash metadata and link revocation commit atomically with the soft delete.
                c.execute('UPDATE notes SET deleted_at=now(),deleted_by=%s WHERE id=%s',(scope.principal.user_id,n['id']))
                c.execute('UPDATE share_links SET revoked=true WHERE note_id=%s AND NOT revoked',(n['id'],))
                scope.stamp(c)
                commit_attempted=True
        finally:
            if lock_started is not None:
                log_storage_timing('policy_lock_delete',lock_started)
    except BaseException:
        if commit_attempted:
            log_ambiguous_commit('policy_lock_delete')
        else:
            cleanup_note_objects(uploaded_ledger)
        raise
    return {'ok':True}

@app.put('/api/notes/{nid}/meta')
def update_note_meta(nid:str,body:dict,row=Depends(write_guard)):
    if not isinstance(body,dict): raise ValueError('Invalid cover')
    scope=row['scope']
    icon=body.get('icon')
    raw_cover=body.get('cover')
    if icon is not None and (not isinstance(icon,str) or '\x00' in icon or len(icon)>16):
        raise ValueError('Invalid icon')
    cover_requested = raw_cover is not None
    new_cover = ''
    if cover_requested:
        new_cover = cover_rules.strict_cover(raw_cover)
    expected_present = 'expected_cover' in body
    expected_cover = None
    if expected_present:
        expected_cover = cover_rules.legacy_cover_value(body.get('expected_cover'))
    draft_nonce = body.get('draft_nonce') if 'draft_nonce' in body else None
    if draft_nonce is not None:
        if not isinstance(draft_nonce,str) or len(draft_nonce)!=36:
            raise ValueError('Invalid cover')
        try:
            parsed_nonce=uuid.UUID(draft_nonce)
        except ValueError:
            raise ValueError('Invalid cover') from None
        if str(parsed_nonce)!=draft_nonce:
            raise ValueError('Invalid cover')
    events=[]
    with mutation(scope,False) as c:
        nid=scope.require(nid,'write',c)
        cur=c.execute('SELECT icon,cover,workspace_id FROM notes WHERE id=%s AND NOT deleted FOR UPDATE',(nid,)).fetchone()
        if not cur: raise LookupError('Note not found')
        if expected_present and (cur['cover'] or '') != expected_cover:
            raise HTTPException(409,'cover_changed')
        next_icon=cur['icon'] if icon is None else icon
        if cover_requested:
            if cover_rules.is_cover_handle(new_cover):
                if draft_nonce is not None and (cur['cover'] or '')!='':
                    raise HTTPException(409,'cover_changed')
                bound,event=cover_store.promote_cover(
                    c,scope,workspace_id=str(cur['workspace_id']),
                    target_kind='note',target_id=nid,collection_id=None,
                    value=new_cover,draft_nonce=draft_nonce,
                    current_cover=(cur['cover'] or ''),
                )
                if event: events.append(event)
                next_cover=bound
            else:
                next_cover=new_cover
                cover_store.touch_release(c,str(cur['workspace_id']),cur['cover'] or '')
        else:
            next_cover=cur['cover']
        c.execute('UPDATE notes SET icon=%s,cover=%s WHERE id=%s',(next_icon,next_cover,nid))
    cover_commands.deliver_events_safely(events)
    return {'id':nid,'icon':next_icon,'cover':next_cover}

@app.post('/api/notes/{nid}/duplicate')
def duplicate_note(nid:str,body:dict,row=Depends(write_guard)):
    scope=row['scope']
    suffix=str(body.get('suffix',' (Copy)') if isinstance(body,dict) else ' (Copy)')[:24]
    with db() as c:
        scope.authenticate(c)
        scope.can_create(c)
        scope.require(nid,'read',c)
        source=c.execute('SELECT id,title,body,parent_id,icon,cover,restricted FROM notes WHERE id=%s AND workspace_id=%s AND NOT deleted',
                         (nid,scope.principal.workspace_id)).fetchone()
        if not source:
            raise HTTPException(404,'Page not found in this workspace')
        if source['parent_id']:
            scope.require(source['parent_id'],'write',c)
    title_ok(source['title'][:200-len(suffix)]+suffix)
    new_id=str(uuid.uuid4())
    uploaded_ledger=[]
    commit_attempted=False
    try:
        _uploaded_client,uploaded_key=upload_note_object(new_id,1,source['body'],ledger=uploaded_ledger)
        lock_started=None
        try:
            with mutation(scope,False) as c:
                lock_started=time.monotonic()
                scope.can_create(c)
                scope.require(nid,'read',c)
                live_source=c.execute('SELECT * FROM notes WHERE id=%s AND workspace_id=%s AND NOT deleted',
                                      (nid,scope.principal.workspace_id)).fetchone()
                if not live_source:
                    raise HTTPException(404,'Page not found in this workspace')
                if live_source['body']!=source['body']:
                    raise RuntimeError('Revision conflict; reload before saving')
                for attempt in range(1,20):
                    ending=suffix if attempt==1 else f'{suffix} {attempt}'
                    candidate=live_source['title'][:200-len(ending)]+ending
                    try:
                        with c.transaction():
                            new_id=commit_uploaded_note(
                                candidate,live_source['body'],uploaded_key,
                                connection=c,scope=scope,parent_id=live_source['parent_id'],
                                new_note_id=new_id,acquire_lock=False,stamp_scope=False,
                            )
                        break
                    except UniqueViolation:
                        continue
                else:
                    raise HTTPException(409,'Could not choose a unique copy title')
                copied_cover=live_source['cover'] or ''
                if cover_rules.is_cover_handle(copied_cover):
                    cover_store.verify_copyable(
                        c,scope,str(live_source['workspace_id']),copied_cover,extra_note_id=nid)
                c.execute('UPDATE notes SET icon=%s,cover=%s,restricted=%s WHERE id=%s',
                          (live_source['icon'],copied_cover,live_source['restricted'],new_id))
                c.execute("""INSERT INTO note_grants(note_id,subject_kind,subject_id)
                             SELECT %s,subject_kind,subject_id FROM note_grants WHERE note_id=%s""",(new_id,nid))
                commit_attempted=True
        finally:
            if lock_started is not None:
                log_storage_timing('policy_lock_duplicate',lock_started)
    except BaseException:
        if commit_attempted:
            log_ambiguous_commit('policy_lock_duplicate')
        else:
            cleanup_note_objects(uploaded_ledger)
        raise
    return {'id':new_id}
@app.post('/api/preview')
def preview(body:dict,row=Depends(write_guard)):
    return render_preview(body,lambda target:read_service.resolve_note(target,row['scope']))
@app.post('/api/preview-blocks')
def preview_blocks(body:dict,row=Depends(write_guard)):
    blocks=body.get('blocks',[])
    if not isinstance(blocks,list) or len(blocks)>300 or any(not isinstance(b,str) for b in blocks) or sum(len(b.encode()) for b in blocks)>262144:raise ValueError('Invalid bounded Markdown block list')
    return {'html':[preview({'body':b},row)['html'] for b in blocks]}
@app.get('/api/graph')
def graph_view(row=Depends(current)):
    return read_service.graph_data(row['scope'])
@app.get('/api/backlinks/{nid}')
def backlinks(nid:str,row=Depends(current)):
    return read_service.backlinks(nid,row['scope'])
@app.get('/api/search')
def search(request:Request,response:Response,q:str='',mode:str='keyword',updated_after:str='',updated_before:str='',source:str='',parent_id:str='',collection_id:str='',row=Depends(current)):
    if any(key not in {'q','mode','updated_after','updated_before','source','parent_id','collection_id'} for key in request.query_params.keys()):
        raise HTTPException(400,'Invalid search filter')
    try:
        filters=read_service.parse_search_filters({key:request.query_params[key] for key in read_service.SEARCH_FILTER_KEYS if key in request.query_params})
    except ValueError:
        raise HTTPException(400,'Invalid search filter') from None
    result=read_service.search_notes(q,mode,row['scope'],filters=filters)
    response.headers['X-Semantic-Available']='true' if result.semantic_available else 'false'
    return result

_SEARCH_FIELDS = frozenset({'q','mode','expected_active','approval_id','model','external_query_confirmed'})
_SEARCH_FILTER_FIELDS = frozenset(read_service.SEARCH_FILTER_KEYS)
_SEARCH_MAX_BODY_BYTES = 8192
_SEARCH_MODEL_RE = re.compile(r'^[A-Za-z0-9_./:-]{1,128}$')

async def _read_search_json(request:Request) -> dict:
    if request.headers.get('content-encoding'):
        raise HTTPException(400, 'Invalid search request')
    raw = bytearray()
    async for chunk in request.stream():
        if not chunk:
            continue
        if len(raw) + len(chunk) > _SEARCH_MAX_BODY_BYTES:
            raise HTTPException(400, 'Invalid search request')
        raw.extend(chunk)
    if not raw:
        raise HTTPException(400, 'Invalid search request')
    try:
        body = json.loads(
            raw.decode('utf-8'),
            parse_constant=_reject_json_constant,
            object_pairs_hook=_unique_json_object,
        )
    except (UnicodeDecodeError, ValueError, TypeError):
        raise HTTPException(400, 'Invalid search request') from None
    if type(body) is not dict:
        raise HTTPException(400, 'Invalid search request')
    return body

def _canonical_search_uuid(value):
    if type(value) is not str or len(value) > 64:
        return None
    try:
        return str(uuid.UUID(value))
    except (ValueError, TypeError, AttributeError):
        return None

def _parse_external_search_body(body:dict):
    if type(body) is not dict or not _SEARCH_FIELDS.issubset(body) or not set(body).issubset(_SEARCH_FIELDS | _SEARCH_FILTER_FIELDS):
        raise HTTPException(400, 'Invalid search request')
    confirmed = body['external_query_confirmed']
    if type(confirmed) is not bool:
        raise HTTPException(400, 'Invalid search request')
    q = body['q']
    if type(q) is not str:
        raise HTTPException(400, 'Invalid search request')
    q = normalize(q)
    if not q or len(q) > 500:
        raise HTTPException(400, 'Invalid search request')
    mode = body['mode']
    if type(mode) is not str or mode not in ('keyword', 'semantic', 'hybrid'):
        raise HTTPException(400, 'Invalid search request')
    expected_active = _canonical_search_uuid(body['expected_active'])
    approval_id = _canonical_search_uuid(body['approval_id'])
    model = body['model']
    if expected_active is None or approval_id is None or type(model) is not str or _SEARCH_MODEL_RE.fullmatch(model) is None:
        raise HTTPException(400, 'Invalid search request')
    raw_filters = {}
    for key in read_service.SEARCH_FILTER_KEYS:
        if key in body:
            if type(body[key]) is not str:
                raise HTTPException(400, 'Invalid search filter')
            raw_filters[key] = body[key]
    try:
        filters = read_service.parse_search_filters(raw_filters)
    except ValueError:
        raise HTTPException(400, 'Invalid search filter') from None
    if confirmed is not True:
        raise HTTPException(403, 'External query confirmation required')
    return q, mode, expected_active, approval_id, model, filters

def _search_workspace_ids(c, scope, wid):
    scope.member(c)
    ids = scope.ids(c, 'read')
    if ids and c.execute(
        'SELECT 1 FROM notes WHERE id=ANY(%s::uuid[]) AND workspace_id<>%s LIMIT 1',
        (ids, wid),
    ).fetchone():
        raise HTTPException(403, 'External search scope unavailable')
    return ids

def _active_search_head(c, wid):
    return c.execute(
        '''SELECT g.id,g.model_version,g.status FROM index_generation_heads h
           JOIN index_generations g ON g.id=h.generation_id WHERE h.workspace_id=%s''',
        (wid,),
    ).fetchone()

def _check_external_search_binding(state, head, expected_active, approval_id, model):
    if (not state.external or state.model_version is None or state.approval_id is None
            or not provider.is_external_generation_model(state.model_version)
            or head is None or head['status'] != 'published'
            or str(head['id']) != expected_active
            or head['model_version'] != state.model_version
            or str(state.approval_id) != approval_id
            or state.config.model != model):
        raise HTTPException(409, 'External query changed; retry')

def _rank_external_search(q, mode, scope, query_vector, model_version, expected_active, policy_epoch, filters=None):
    wid = scope.principal.workspace_id
    query_text = vector(query_vector)
    q_norm = read_service._norm(q).strip()
    tokens = read_service._search_tokens(q_norm)
    filter_suffix, filter_params = read_service._search_filter_sql(filters)
    nfilter_suffix, nfilter_params = read_service._search_filter_sql(filters, 'n')
    with db() as c:
        ids = _search_workspace_ids(c, scope, wid)
        live_map = read_service._live_allowed_map(c, ids)
    fallback_candidates = (
        read_service._canonical_candidates(q, ids, live=live_map, filters=filters)
        if mode == 'hybrid' else []
    )
    heads = {wid: expected_active} if ids else {}
    with db() as c:
        live_map = read_service._live_allowed_map(c, ids)
        suffix, params = read_service.allowed_sql(ids, 'n.id')
        if (read_service.published_heads(c, ids) != heads
                or not read_service.generation_ready(c, ids, model_version)
                or read_service._policy_epoch(c) != policy_epoch):
            raise HTTPException(409, 'External query changed; retry')
        indexed_lexical = (
            read_service._indexed_lexical_candidates(
                q, scope, suffix, params, query_text, model_version, heads, c, live=live_map, filters=filters,
            ) if mode == 'hybrid' else []
        )
        rows = c.execute(
            'SELECT r.*, n.title, n.workspace_id FROM retrieval_chunks r JOIN notes n ON n.id=r.note_id '
            "WHERE NOT n.deleted AND r.rev=n.rev AND r.model_version=%s" + suffix + nfilter_suffix +
            ' ORDER BY r.embedding <=> %s::vector LIMIT 50',
            [model_version] + params + nfilter_params + [query_text],
        ).fetchall()
        rows = [row for row in rows if live_map.get(str(row['note_id'])) == row['rev']]
        lexical_merged = {}
        for key, hit in fallback_candidates:
            lexical_merged[hit['citation_id']] = (key, hit, 'canonical')
        for key, hit in indexed_lexical:
            lexical_merged[hit['citation_id']] = (key, hit, 'indexed')
        ordered_lexical = read_service._cap_with_note_diversity(sorted(
            lexical_merged.values(),
            key=lambda item: (
                -item[0][0], -item[0][1], -item[0][2],
                item[1]['id'], item[1].get('start_line', 0), item[1]['citation_id'],
            ),
        ), 50)
        ranked = {}
        for rank, (key, hit, provenance) in enumerate(ordered_lexical):
            score = 1 / (61 + rank)
            if key[0] >= 4:
                score += 0.01
            elif key[0] == 3:
                score += 0.002
            ranked[hit['citation_id']] = {
                'hit': dict(hit), 'score': score, 'methods': ['lexical'], 'provenance': provenance,
            }
        for rank, row in enumerate(rows):
            key = row['citation_id']
            score = 1 / (61 + rank)
            if key in ranked:
                entry = ranked[key]
                entry['score'] += score
                if 'vector' not in entry['methods']:
                    entry['methods'].append('vector')
                if entry['provenance'] == 'canonical':
                    entry['hit'] = read_service._make_indexed_hit(row, q_norm, tokens, scope, heads)
                    entry['provenance'] = 'indexed'
            else:
                ranked[key] = {
                    'hit': read_service._make_indexed_hit(row, q_norm, tokens, scope, heads),
                    'score': score, 'methods': ['vector'], 'provenance': 'indexed',
                }
    with db() as c:
        final_ids = _search_workspace_ids(c, scope, wid)
        final_heads = {wid: expected_active} if final_ids else {}
        if (read_service.published_heads(c, final_ids) != final_heads
                or not read_service.generation_ready(c, final_ids, model_version)
                or read_service._policy_epoch(c) != policy_epoch):
            raise HTTPException(409, 'External query changed; retry')
        suffix, params = read_service.allowed_sql(final_ids)
        live = {
            str(n['id']): n['rev']
            for n in c.execute('SELECT id,rev FROM notes WHERE NOT deleted' + suffix + filter_suffix, params + filter_params)
        }
    result = read_service.SearchResults()
    result.semantic_available = True
    hits = []
    for _citation_id, entry in sorted(ranked.items(), key=lambda kv: kv[1]['score'], reverse=True):
        hit = dict(entry['hit'])
        if live.get(str(hit['id'])) != hit['revision']:
            continue
        hit['score'] = entry['score']
        hit['retrieval'] = list(entry['methods'])
        hits.append(hit)
    result.extend(read_service._diversify(hits, 20))
    return result

def _run_consented_search(q, mode, row, expected_active, approval_id, model, cancel_event=None, filters=None):
    scope = row['scope']
    wid = scope.principal.workspace_id
    with db() as c:
        ids = _search_workspace_ids(c, scope, wid)
        state = provider.load_workspace_state(c, wid)
        head = _active_search_head(c, wid)
        _check_external_search_binding(state, head, expected_active, approval_id, model)
        model_version = state.model_version
        policy_epoch = read_service._policy_epoch(c)
        if not read_service.generation_ready(c, ids, model_version):
            raise HTTPException(409, 'External query changed; retry')
    filters = read_service.authorize_search_filters(scope, filters)
    if mode == 'keyword':
        return read_service.search_notes(q, 'keyword', scope, filters=filters)
    query_vector = provider.embed_query_text(
        wid, q,
        user_id=scope.principal.user_id,
        session_token=row['token'],
        approval_id=approval_id,
        model=model,
        expected_active=expected_active,
        connection_factory=db,
        cancel_event=cancel_event,
    )
    if cancel_event is not None and cancel_event.is_set():
        raise SecurityError('transport')
    return _rank_external_search(
        q, mode, scope, query_vector, model_version, expected_active, policy_epoch, filters=filters,
    )

@app.post('/api/search')
async def search_external(request:Request,row=Depends(write_guard)):
    if os.getenv('LIVE_EMBEDDING_HTTP_ENABLED') != '1':
        raise HTTPException(403, 'External query unavailable')
    try:
        body = await _read_search_json(request)
        q, mode, expected_active, approval_id, model, filters = _parse_external_search_body(body)
    except HTTPException:
        raise
    except Exception:
        raise HTTPException(400, 'Invalid search request') from None
    cancel_event = threading.Event()
    try:
        result = await asyncio.to_thread(
            _run_consented_search, q, mode, row, expected_active, approval_id, model, cancel_event, filters=filters,
        )
    except asyncio.CancelledError:
        cancel_event.set()
        raise
    except HTTPException:
        raise
    except SecurityError as error:
        if error.code in ('transport', 'dimension', 'custody', 'dialect', 'capability', 'callback_error', 'audit'):
            raise HTTPException(502, 'External query failed') from None
        raise HTTPException(403, 'External query unavailable') from None
    except Exception:
        raise HTTPException(502, 'External query failed') from None
    response = JSONResponse(result)
    response.headers['X-Semantic-Available'] = 'true' if result.semantic_available else 'false'
    return response

@app.get('/api/resolve-note')
def resolve_note(target:str='',row=Depends(current)):
    if not target or len(target)>252:raise ValueError('Bounded link target required')
    return {'id':read_service.resolve_note(target,row['scope'])}

@app.get('/api/organization/settings')
def organization_settings(row=Depends(current)):
    global_owner(row)
    return organization.settings()
@app.post('/api/organization/settings')
def organization_enable(body:dict,row=Depends(write_guard)):
    global_owner(row)
    with mutation(row['scope']):return organization.set_settings(body.get('enabled'),body.get('rev'))
@app.get('/api/notes/{nid}/annotations')
def note_annotations(nid:str,row=Depends(current)):return organization.annotations(nid,row['scope'])
@app.put('/api/notes/{nid}/annotations')
def note_annotations_update(nid:str,body:dict,row=Depends(write_guard)):return organization.manual_update(nid,body,row['scope'])
@app.get('/api/jev/settings')
def jev_status(row=Depends(current)):
    global_owner(row)
    return jev.status()
@app.post('/api/jev/settings')
def jev_settings(body:dict,row=Depends(write_guard)):
    global_owner(row)
    with mutation(row['scope']):return jev.settings(body)
@app.post('/api/jev/sources/{source_id}')
def jev_source(source_id:str,body:dict,row=Depends(write_guard)):
    global_owner(row)
    with mutation(row['scope']):return jev.consent(source_id,body)

def global_owner(row):
    if row['scope'].principal.user_id!=OWNER or row['scope'].principal.workspace_id!=DEFAULT:raise HTTPException(403,'Legacy owner required')
    row['scope'].admin()

@app.get('/api/status')
def status(row=Depends(current)):
    ids=row['scope'].ids()
    with db() as c:
        jobs=c.execute("SELECT note_id,wanted,attempts,CASE WHEN error IS NOT NULL AND NOT starts_with(error,'claim:') THEN 'projection_failed' END AS error,next_try,cancelled,attempts>=6 AS dead_letter FROM jobs WHERE note_id=ANY(%s::uuid[]) ORDER BY next_try LIMIT 100",(ids,)).fetchall()
        n=c.execute('SELECT count(*) AS total,count(*) FILTER(WHERE indexed=rev) AS indexed FROM notes WHERE NOT deleted AND id=ANY(%s::uuid[])',(ids,)).fetchone()
    return {**n,'jobs':jobs,'embedding':'sentence-transformers/paraphrase-multilingual-MiniLM-L12-v2 (local CPU)','revision':os.getenv('SOURCE_REVISION','development')}
@app.post('/api/reindex')
def rebuild(row=Depends(write_guard)):
    with mutation(row['scope'],False) as c:
        row['scope'].can_create(c)
        c.execute("INSERT INTO jobs(note_id,wanted) SELECT id,rev FROM notes WHERE id=ANY(%s::uuid[]) ON CONFLICT(note_id) DO UPDATE SET wanted=excluded.wanted,attempts=0,next_try=now(),error=NULL" + REQUEUE_IF_UNCLAIMED,(row['scope'].ids(c,'write'),))
    return {'ok':True}

@app.get('/api/notes/{nid}/knowledge')
def knowledge_status(nid:str,row=Depends(current)):
    return knowledge_service.status(nid,row['scope'])

@app.post('/api/notes/{nid}/knowledge')
def knowledge_control(nid:str,body:dict,row=Depends(write_guard)):
    return knowledge_service.control(nid,body.get('action'),body.get('rev'),row['scope'])

@app.get('/api/workspace/index-generations')
def index_generation_status(row=Depends(current)):
    return generation_service.status(row['scope'])

@app.post('/api/workspace/index-generations')
def index_generation_control(body:dict,row=Depends(write_guard)):
    return generation_service.control(body,row['scope'])

def derived_gate():
    if os.getenv('DERIVED_ARTIFACTS_ENABLED')!='1':raise HTTPException(404,'Not found')

@app.get('/api/knowledge/artifacts')
def artifact_search(q:str='',row=Depends(current)):
    derived_gate()
    return artifact_service.search(q,row['scope'])

@app.get('/api/knowledge/artifacts/{aid}')
def artifact_read(aid:str,row=Depends(current)):
    derived_gate()
    return artifact_service.read(aid,row['scope'])

@app.post('/api/knowledge/artifacts')
def artifact_publish(body:dict,row=Depends(write_guard)):
    derived_gate()
    return artifact_service.publish(body,row['scope'])

_ADOPTION_MAX_BODY_BYTES = 65536

def _adoption_gate():
    if os.getenv('KNOWLEDGE_ADOPTION_ENABLED') != '1' or os.getenv('DERIVED_ARTIFACTS_ENABLED') != '1':
        raise HTTPException(404, 'Adoption unavailable')

def _adoption_fail(code, detail, status):
    error = AdoptionPolicyError(code, detail, status_code=status)
    try:
        raise error from None
    except AdoptionPolicyError:
        error.__context__ = None
        error.__cause__ = None
        error.__suppress_context__ = True
        raise

def _reject_json_constant(_value):
    raise ValueError('non-finite JSON constant')

def _unique_json_object(pairs):
    result = {}
    for key, value in pairs:
        if key in result:
            raise ValueError('duplicate JSON key')
        result[key] = value
    return result

async def _read_adoption_json(request: Request) -> dict:
    if request.headers.get('content-encoding'):
        _adoption_fail('invalid_adoption_request', 'Invalid adoption request', 400)
    raw = bytearray()
    async for chunk in request.stream():
        if not chunk:
            continue
        if len(raw) + len(chunk) > _ADOPTION_MAX_BODY_BYTES:
            _adoption_fail('invalid_adoption_request', 'Invalid adoption request', 400)
        raw.extend(chunk)
    if not raw:
        _adoption_fail('invalid_adoption_request', 'Invalid adoption request', 400)
    try:
        decoded = raw.decode('utf-8')
        body = json.loads(
            decoded,
            parse_constant=_reject_json_constant,
            object_pairs_hook=_unique_json_object,
        )
    except (UnicodeDecodeError, ValueError, TypeError):
        _adoption_fail('invalid_adoption_request', 'Invalid adoption request', 400)
    if type(body) is not dict:
        _adoption_fail('invalid_adoption_request', 'Invalid adoption request', 400)
    return body

def _adoption_error_response(error: DerivedArtifactError) -> JSONResponse:
    return JSONResponse(
        {'code': error.code, 'detail': error.detail},
        status_code=error.status_code,
        headers={'Cache-Control': 'no-store'},
    )

_ADOPTION_PATHS = frozenset({
    '/api/knowledge/adoptions/preview',
    '/api/knowledge/adoptions/confirm',
})

class AdoptionDisabledBoundary:
    """Short-circuit disabled adoption POSTs before PolicyBoundary touches DB."""

    def __init__(self, app):
        self.app = app

    async def __call__(self, scope, receive, send):
        if (
            scope['type'] == 'http'
            and scope.get('method') == 'POST'
            and scope.get('path') in _ADOPTION_PATHS
            and (
                os.getenv('KNOWLEDGE_ADOPTION_ENABLED') != '1'
                or os.getenv('DERIVED_ARTIFACTS_ENABLED') != '1'
            )
        ):
            headers = {
                key.decode('latin-1').lower(): value.decode('latin-1')
                for key, value in scope.get('headers', [])
            }
            nonce = secrets.token_urlsafe(24)
            if headers.get('host') != ORIGIN.split('://', 1)[1]:
                response = Response(
                    'Unknown host',
                    status_code=400,
                    headers=_security_headers(nonce),
                )
            else:
                response = JSONResponse(
                    {'detail': 'Adoption unavailable'},
                    status_code=404,
                    headers=_security_headers(nonce),
                )
            return await response(scope, receive, send)
        return await self.app(scope, receive, send)

@app.post('/api/knowledge/adoptions/preview')
async def artifact_preview(
    request: Request,
    _gate=Depends(_adoption_gate),
    row=Depends(write_guard),
):
    try:
        body = await _read_adoption_json(request)
        knowledge_adoption.attach_final_access_check(row['scope'], body)
        return await asyncio.to_thread(knowledge_adoption.preview, body, row['scope'])
    except DerivedArtifactError as error:
        return _adoption_error_response(error)

@app.post('/api/knowledge/adoptions/confirm')
async def artifact_confirm(
    request: Request,
    _gate=Depends(_adoption_gate),
    row=Depends(write_guard),
):
    try:
        body = await _read_adoption_json(request)
        knowledge_adoption.attach_final_access_check(row['scope'], body)
        return await asyncio.to_thread(knowledge_adoption.confirm, body, row['scope'])
    except DerivedArtifactError as error:
        return _adoption_error_response(error)

@app.get('/api/export')
def export(row=Depends(current)):
    scope=row['scope']
    with db() as c:
        scope.member(c)
        ns=c.execute('SELECT id,title,body FROM notes WHERE workspace_id=%s AND NOT deleted AND id=ANY(%s::uuid[]) ORDER BY title,id',
                     (scope.principal.workspace_id,scope.ids(c))).fetchall()
    from collections import Counter
    counts=Counter(n['title'] for n in ns)
    names=[n['title']+(' -- '+str(n['id']) if counts[n['title']]>1 else '')+'.md' for n in ns]
    # A literal user title may itself imitate a generated filename. In that case
    # suffix every authorized entry; unique UUID endings cannot collide.
    if len(set(names))!=len(names):names=[n['title']+' -- '+str(n['id'])+'.md' for n in ns]
    buf=io.BytesIO()
    with zipfile.ZipFile(buf,'w',zipfile.ZIP_DEFLATED) as z:
        for n,filename in zip(ns,names):z.writestr(filename,n['body'])
    return Response(buf.getvalue(),media_type='application/zip',headers={'Content-Disposition':'attachment; filename="wiki-markdown.zip"'})
@app.post('/api/import')
async def import_notes(file:UploadFile=File(...),row=Depends(write_guard)):
    raw=await file.read(5*1024*1024+1)
    if len(raw)>5*1024*1024: raise ValueError('Upload exceeds 5 MiB')
    docs=[]
    if (file.filename or '').endswith('.md'):
        docs=[(file.filename[:-3],raw.decode('utf-8'))]
    elif (file.filename or '').endswith('.zip'):
        try:
            with zipfile.ZipFile(io.BytesIO(raw)) as z:
                if len(z.infolist())>200: raise ValueError('Archive exceeds 200 entries')
                total=0
                for entry in z.infolist():
                    name=entry.filename
                    # Flat Markdown exports only: no extraction, symlinks,
                    # absolute paths, traversal, encrypted or nested archives.
                    if entry.is_dir() or '/' in name or '\\' in name or name.startswith('.') or not name.endswith('.md') or (entry.external_attr>>16)&0o170000==0o120000 or entry.flag_bits&1:
                        raise ValueError('Archive must contain flat Markdown files only')
                    total+=entry.file_size
                    if entry.file_size>262144 or total>5*1024*1024: raise ValueError('Expanded archive is too large')
                    docs.append((name[:-3],z.read(entry).decode('utf-8')))
        except (zipfile.BadZipFile,UnicodeDecodeError): raise ValueError('Invalid UTF-8 Markdown archive')
    else: raise ValueError('Choose .md or .zip')
    names=[title_ok(t) for t,b in docs]
    if not docs or len(set(names))!=len(names): raise ValueError('Empty import or duplicate titles')
    if any('\x00' in t or '\x00' in b for t,b in docs): raise ValueError('Invalid character in note')
    if any(len(b.encode())>262144 for t,b in docs): raise ValueError('Note exceeds 256 KiB')
    # Import always appends fresh UUIDs. Display titles never identify a write
    # target, and neither visible nor hidden title collisions are queried.
    scope=row['scope']
    with db() as c:
        scope.authenticate(c)
        scope.can_create(c)
    client=s3_client()
    uploaded_ledger=[]
    staged=[]
    commit_attempted=False
    try:
        for t,b in docs:
            note_id=str(uuid.uuid4())
            uploaded_client,key=upload_note_object(note_id,1,b,client=client,ledger=uploaded_ledger)
            staged.append((note_id,t,b,uploaded_client,key))
        lock_started=None
        try:
            with db() as c:
                c.execute('SELECT pg_advisory_xact_lock(%s)',(POLICY_LOCK,))
                lock_started=time.monotonic()
                scope.authenticate(c)
                scope.can_create(c)
                ids=[
                    commit_uploaded_note(
                        t,b,key,connection=c,scope=scope,new_note_id=note_id,
                        acquire_lock=False,verify_scope=False,run_org_fanout=False,stamp_scope=False,
                    )
                    for note_id,t,b,_client,key in staged
                ]
                if c.execute('SELECT enabled FROM organization_settings WHERE id=1').fetchone()['enabled']:
                    c.execute('INSERT INTO jobs(note_id,wanted) SELECT id,rev FROM notes WHERE NOT deleted ON CONFLICT(note_id) DO UPDATE SET wanted=excluded.wanted,next_try=now(),error=NULL' + REQUEUE_IF_UNCLAIMED)
                scope.stamp(c)
                commit_attempted=True
        finally:
            if lock_started is not None:
                log_storage_timing('policy_lock_import',lock_started)
    except BaseException:
        if commit_attempted:
            log_ambiguous_commit('policy_lock_import')
        else:
            cleanup_note_objects(uploaded_ledger)
        raise
    return {'created':ids}

from .workspace_api import register_workspace_api
register_workspace_api(app,current,write_guard,ph)
share_links.register_share_links(app,ORIGIN,current,write_guard)
plugins_api.register_plugins_api(app,current,write_guard)
agent_api.register_agent_api(app,current,write_guard)
agent_actions.register_agent_actions(app,current,write_guard)
from . import chat_api
chat_api.register_chat_api(app,current,write_guard)
collections_api.register_collections_api(app,current,write_guard)
properties_api.register_properties_api(app,current,write_guard)
note_templates_api.register_note_templates_api(app,current,write_guard)
covers_api.register_covers_api(app,current,write_guard,workspace_current=session_for_workspace)
embedding_api.register_embedding_api(app,current,write_guard)
voice_api.register_voice_api(app,current,write_guard)
meetings_api.register_meetings_api(app,current,write_guard)
awareness_api.register_awareness_api(app,current,write_guard,registry=awareness_runtime.registry)
saved_searches_api.register_saved_searches_api(app,current,write_guard)
heading_anchors_api.register_heading_anchors_api(app,current,write_guard)
from .trash_api import register_trash_api
register_trash_api(app,current,write_guard)
from .version_api import register_version_api
register_version_api(app,current,write_guard)
owner_setup.register(app,ORIGIN,OWNER_HASH,digest,version)
auth_settings.register_signup(app,ORIGIN,OWNER_HASH,ph,digest,version)

@app.get('/api/health/chat')
def chat_health():
    ready=chat_outbox.key_ready()
    return JSONResponse({'ready':ready},status_code=200 if ready else 503,headers={'Cache-Control':'no-store'})
# Add last so the exposure lock surrounds security middleware's body iterator
# and the actual outer ASGI send, not an internal middleware memory channel.
app.add_middleware(PolicyBoundary)
# Disabled default-OFF adoption POSTs must not reach PolicyBoundary DB reads.
app.add_middleware(AdoptionDisabledBoundary)

from .collaboration_transport import install as install_collaboration
install_collaboration(app,ORIGIN,current,write_guard)
register_awareness_ws(app,ORIGIN,runtime=awareness_runtime)
