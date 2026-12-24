import base64, contextlib, hashlib, html, io, json, os, re, secrets, time, zipfile
from datetime import datetime, timezone
from urllib.parse import quote
from argon2 import PasswordHasher
from fastapi import FastAPI, Request, HTTPException, Depends, UploadFile, File
from fastapi.responses import HTMLResponse, JSONResponse, Response
from fastapi.staticfiles import StaticFiles
from .domain.preview import render_preview
from .application.notes import NoteService
from . import read_service
from .mcp_surface import mcp, surface, initialize_tokens
from . import organization
from . import jev
from psycopg.errors import UniqueViolation
from .store import db, graph, initialize, save, reindex, embed, vector, normalize, s3

@contextlib.asynccontextmanager
async def lifespan(app):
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

def digest(token): return hashlib.sha256(token.encode()).hexdigest()
def current(request:Request):
    token=request.cookies.get('__Host-wiki','')
    with db() as c:
        row=c.execute('SELECT * FROM sessions WHERE token=%s AND expires>now()',(digest(token),)).fetchone()
    if not row: raise HTTPException(401,'Login required')
    return row
def write_guard(request:Request,session=Depends(current)):
    if request.headers.get('origin')!=ORIGIN or not secrets.compare_digest(request.headers.get('x-csrf',''),session['csrf']):
        raise HTTPException(403,'CSRF validation failed')
    return session

@app.middleware('http')
async def security(request,call_next):
    # Reject unknown hosts even when the app is reached on an internal network.
    if request.headers.get('host')!=ORIGIN.split('://',1)[1]:
        return Response('Unknown host',status_code=400)
    request.state.style_nonce=secrets.token_urlsafe(24)
    response=await call_next(request)
    response.headers.update({
        'Content-Security-Policy':f"default-src 'self'; script-src 'self'; style-src 'self' 'nonce-{request.state.style_nonce}'; style-src-attr 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'",
        'X-Content-Type-Options':'nosniff','Referrer-Policy':'no-referrer',
        'Cache-Control':'no-store','Strict-Transport-Security':'max-age=31536000',
        'Permissions-Policy':'camera=(),microphone=(),geolocation=()'})
    return response

@app.exception_handler(ValueError)
async def bad_value(r,e): return JSONResponse({'detail':str(e)},400)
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

@app.post('/api/login')
def login(request:Request,body:dict):
    # JSON-only + exact Origin prevents login CSRF. No cross-origin policy.
    if request.headers.get('origin')!=ORIGIN: raise HTTPException(403,'Origin denied')
    ip=request.headers.get('x-real-ip',request.client.host)
    with db() as c:
        c.execute("DELETE FROM attempts WHERE at<now()-interval '10 minutes'")
        count=c.execute("SELECT count(*) AS n FROM attempts WHERE ip=%s",(ip,)).fetchone()['n']
        if count>=10: raise HTTPException(429,'Try again after ten minutes')
        c.execute('INSERT INTO attempts(ip) VALUES(%s)',(ip,))
    try: valid=ph.verify(base64.b64decode(os.environ['OWNER_PASSWORD_HASH_B64']).decode(),str(body.get('password','')))
    except Exception: valid=False
    if not valid or body.get('username')!=os.environ.get('OWNER_USERNAME','owner'):
        raise HTTPException(401,'Invalid login')
    token=secrets.token_urlsafe(32); csrf=secrets.token_urlsafe(32)
    with db() as c:
        c.execute('DELETE FROM sessions WHERE expires<now()')
        c.execute("INSERT INTO sessions VALUES(%s,%s,now()+interval '12 hours')",(digest(token),csrf))
    res=JSONResponse({'csrf':csrf})
    res.set_cookie('__Host-wiki',token,secure=True,httponly=True,samesite='strict',max_age=43200,path='/')
    return res

@app.get('/api/session')
def session(row=Depends(current)): return {'csrf':row['csrf']}
@app.post('/api/logout')
def logout(row=Depends(write_guard)):
    with db() as c: c.execute('DELETE FROM sessions WHERE token=%s',(row['token'],))
    r=JSONResponse({'ok':True}); r.delete_cookie('__Host-wiki',path='/',secure=True,httponly=True,samesite='strict'); return r

note_service=NoteService(save,read_service.read_note)

@app.get('/api/notes')
def notes(row=Depends(current)):
    with db() as c:
        return c.execute("SELECT n.id,n.title,n.rev,n.indexed,n.updated,CASE WHEN cardinality(m.categories)>0 THEN m.categories[1] WHEN position(': ' in n.title)>0 THEN split_part(n.title,': ',1) ELSE '문서' END AS notebook FROM notes n LEFT JOIN manual_annotations m ON m.note_id=n.id WHERE NOT n.deleted ORDER BY n.title LIMIT 5000").fetchall()
@app.get('/api/notes/{nid}')
def note(nid:str,row=Depends(current)):
    return read_service.read_note(nid)
@app.post('/api/notes')
def create(body:dict,row=Depends(write_guard)):
    return note_service.create(body)
@app.put('/api/notes/{nid}')
def update(nid:str,body:dict,row=Depends(write_guard)):
    return note_service.update(nid,body)
@app.delete('/api/notes/{nid}')
def delete(nid:str,body:dict,row=Depends(write_guard)):
    return note_service.delete(nid,body)
@app.post('/api/preview')
def preview(body:dict,row=Depends(write_guard)):
    return render_preview(body)
@app.post('/api/preview-blocks')
def preview_blocks(body:dict,row=Depends(write_guard)):
    blocks=body.get('blocks',[])
    if not isinstance(blocks,list) or len(blocks)>300 or any(not isinstance(b,str) for b in blocks) or sum(len(b.encode()) for b in blocks)>262144:raise ValueError('Invalid bounded Markdown block list')
    return {'html':[preview({'body':b},row)['html'] for b in blocks]}
@app.get('/api/graph')
def graph_view(row=Depends(current)):
    return read_service.graph_data()
@app.get('/api/backlinks/{nid}')
def backlinks(nid:str,row=Depends(current)):
    return read_service.backlinks(nid)
@app.get('/api/search')
def search(response:Response,q:str='',mode:str='keyword',row=Depends(current)):
    result=read_service.search_notes(q,mode)
    response.headers['X-Semantic-Available']='true' if result.semantic_available else 'false'
    return result

@app.get('/api/organization/settings')
def organization_settings(row=Depends(current)):return organization.settings()
@app.post('/api/organization/settings')
def organization_enable(body:dict,row=Depends(write_guard)):
    return organization.set_settings(body.get('enabled'),body.get('rev'))
@app.get('/api/notes/{nid}/annotations')
def note_annotations(nid:str,row=Depends(current)):return organization.annotations(nid)
@app.put('/api/notes/{nid}/annotations')
def note_annotations_update(nid:str,body:dict,row=Depends(write_guard)):return organization.manual_update(nid,body)
@app.get('/api/jev/settings')
def jev_status(row=Depends(current)):return jev.status()
@app.post('/api/jev/settings')
def jev_settings(body:dict,row=Depends(write_guard)):return jev.settings(body)
@app.post('/api/jev/sources/{source_id}')
def jev_source(source_id:str,body:dict,row=Depends(write_guard)):return jev.consent(source_id,body)

@app.get('/api/status')
def status(row=Depends(current)):
    with db() as c:
        jobs=c.execute('SELECT note_id,wanted,attempts,error,next_try FROM jobs ORDER BY next_try LIMIT 100').fetchall()
        n=c.execute('SELECT count(*) AS total,count(*) FILTER(WHERE indexed=rev) AS indexed FROM notes WHERE NOT deleted').fetchone()
    return {**n,'jobs':jobs,'embedding':'sentence-transformers/paraphrase-multilingual-MiniLM-L12-v2 (local CPU)','revision':os.getenv('SOURCE_REVISION','development')}
@app.post('/api/reindex')
def rebuild(row=Depends(write_guard)): reindex(); return {'ok':True}
@app.get('/api/export')
def export(row=Depends(current)):
    with db() as c: ns=c.execute('SELECT title,body FROM notes WHERE NOT deleted ORDER BY title').fetchall()
    buf=io.BytesIO()
    with zipfile.ZipFile(buf,'w',zipfile.ZIP_DEFLATED) as z:
        for n in ns: z.writestr(n['title']+'.md',n['body'])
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
    from .store import title_ok
    names=[title_ok(t) for t,b in docs]
    if not docs or len(set(names))!=len(names): raise ValueError('Empty import or duplicate titles')
    if any(len(b.encode())>262144 for t,b in docs): raise ValueError('Note exceeds 256 KiB')
    # Preflight all collisions; import never overwrites an existing note.
    with db() as c:
        if c.execute('SELECT 1 FROM notes WHERE title=ANY(%s)',(names,)).fetchone(): raise HTTPException(409,'Import title already exists')
    with db() as c:
        ids=[save(t,b,connection=c) for t,b in docs]
    return {'created':ids}
