"""Explicit diff-bound create/append protocol; never an automatic content writer."""
import difflib
import hashlib
import secrets
from fastapi import HTTPException
from psycopg.types.json import Jsonb
from . import artifact_service as artifacts
from .store import save,title_ok
from .access import version

PHRASE='adopt the reviewed diff'


def session(scope):
    token=(scope.state or {}).get('auth_session')
    if not token:raise HTTPException(401,'Login required')
    return token


def throttle(scope,action):
    # Separate committed admission ensures a rejected confirmation still counts.
    # This is not a persisted authorization grant for the later write transaction.
    with artifacts.transaction(scope,True) as c:
        args=(scope.principal.workspace_id,scope.principal.user_id)
        c.execute("DELETE FROM artifact_action_attempts WHERE workspace_id=%s AND user_id=%s AND created<clock_timestamp()-interval '10 minutes'",args)
        count=c.execute("SELECT count(*) AS n FROM artifact_action_attempts WHERE workspace_id=%s AND user_id=%s AND action=%s",args+(action,)).fetchone()['n']
        if count>=(10 if action=='preview' else 30):raise HTTPException(429,'Adoption request budget exceeded')
        c.execute('INSERT INTO artifact_action_attempts(workspace_id,user_id,action) VALUES(%s,%s,%s)',args+(action,))


def target(c,scope,intent):
    operation=intent['operation']
    if operation=='create':
        scope.can_create(c)
        if not isinstance(intent['title'],str):raise ValueError('Create requires a canonical title')
        if intent['target_id'] is not None or intent['expected_revision'] is not None:raise ValueError('Create requires a new target')
        if intent['parent_id']:
            parent=artifacts.identifier(intent['parent_id']);scope.require(parent,'write',c)
            row=c.execute('SELECT rev FROM notes WHERE id=%s AND workspace_id=%s AND NOT deleted',
                          (parent,scope.principal.workspace_id)).fetchone()
            if not row or row['rev']!=intent['expected_parent_revision']:raise HTTPException(409,'Adoption target changed; preview again')
        elif intent['expected_parent_revision'] is not None:raise ValueError('Unexpected parent revision')
        return '',title_ok(intent['title'])
    if operation!='append':raise ValueError('Only create and append adoption are supported')
    nid=artifacts.identifier(intent['target_id']);scope.require(nid,'write',c)
    row=c.execute('SELECT * FROM notes WHERE id=%s AND workspace_id=%s AND NOT deleted FOR UPDATE',
                  (nid,scope.principal.workspace_id)).fetchone()
    if not row or row['rev']!=intent['expected_revision']:raise HTTPException(409,'Adoption target changed; preview again')
    if intent['parent_id'] is not None or intent['expected_parent_revision'] is not None or intent['title'] is not None:raise ValueError('Append cannot move or rename a target')
    if title_ok(row['title'])!=row['title']:raise HTTPException(409,'Target title requires an explicit canonical edit')
    if c.execute('SELECT 1 FROM collaboration_documents WHERE note_id=%s',(nid,)).fetchone():raise HTTPException(409,'collaboration_required')
    return row['body'],row['title']


def proposal(c,scope,body,artifact):
    original,title=target(c,scope,body)
    markdown=artifact['payload']['markdown']
    result=original+('\n\n' if original else '')+markdown
    if len(result.encode())>262144:raise ValueError('Adoption exceeds canonical note capacity')
    diff=''.join(difflib.unified_diff(original.splitlines(keepends=True),result.splitlines(keepends=True),
                                     fromfile='current',tofile='proposed'))
    # Exact before/after byte hashes supplement a line-oriented display diff,
    # which cannot alone express missing-newline/BOM details unambiguously.
    return {'title':title,'body':result,'diff':diff,'before_sha256':hashlib.sha256(original.encode()).hexdigest(),
            'after_sha256':hashlib.sha256(result.encode()).hexdigest()}


def preview(body,scope):
    required={'artifact_id','version','operation','target_id','expected_revision','title','parent_id','expected_parent_revision'}
    if not isinstance(body,dict) or set(body)!=required:raise ValueError('Exact adoption preview fields required')
    if type(body['version']) is not int or body['version']<1:raise ValueError('Exact artifact version required')
    for key in ('expected_revision','expected_parent_revision'):
        if body[key] is not None and (type(body[key]) is not int or body[key]<1):raise ValueError('Exact target revisions required')
    aid=artifacts.identifier(body['artifact_id']);auth=session(scope);throttle(scope,'preview')
    try:
        with artifacts.transaction(scope,True) as c:
            count=c.execute("SELECT count(*) AS n FROM artifact_adoptions WHERE workspace_id=%s AND user_id=%s AND created>clock_timestamp()-interval '10 minutes'",
                            (scope.principal.workspace_id,scope.principal.user_id)).fetchone()['n']
            if count>=10:raise HTTPException(429,'Adoption preview budget exceeded')
            # Bound durable receipts, including already-consumed ones. Never
            # silently discard an old receipt to manufacture a fresh grant.
            if c.execute('SELECT count(*) AS n FROM artifact_adoptions WHERE workspace_id=%s',
                         (scope.principal.workspace_id,)).fetchone()['n']>=512:raise HTTPException(409,'Adoption receipt capacity exceeded')
            row,sources,nodes=artifacts.closure(c,scope,aid,body['version'])
            artifact=artifacts.view(row,sources,nodes,c)
            proposed=proposal(c,scope,body,artifact)
            intent={'request':body,'proposal':proposed,'source_closure_sha256':artifacts.digest(artifact['sources'])}
            diff_hash=artifacts.digest(intent)
            token=secrets.token_urlsafe(32)
            c.execute('''INSERT INTO artifact_adoptions(token_sha256,workspace_id,user_id,session_sha256,artifact_id,version,
              observed_epoch,intent,diff_sha256,expires) VALUES(%s,%s,%s,%s,%s,%s,%s,%s,%s,clock_timestamp()+interval '5 minutes')''',
                      (hashlib.sha256(token.encode()).hexdigest(),scope.principal.workspace_id,scope.principal.user_id,auth,aid,
                       body['version'],version(c),Jsonb(intent),diff_hash))
            return {'token':token,'diff_sha256':diff_hash,'expires_in_seconds':300,'operation':body['operation'],
                    'artifact_id':aid,'version':body['version'],'proposed':proposed,'confirmation_phrase':PHRASE,
                    'human_presence_attested':False,'untrusted_data':True}
    except artifacts.Unavailable:raise HTTPException(404,'Artifact unavailable') from None


def confirm(body,scope):
    if not isinstance(body,dict) or set(body)!={'token','diff_sha256','confirmation'}:raise ValueError('Exact adoption confirmation fields required')
    if not isinstance(body['token'],str) or not 20<=len(body['token'])<=128 or body['confirmation']!=PHRASE or not isinstance(body['confirmation'],str):
        raise ValueError('Explicit reviewed-diff confirmation required')
    auth=session(scope);throttle(scope,'confirm');token_hash=hashlib.sha256(body['token'].encode()).hexdigest()
    try:
        with artifacts.transaction(scope,True) as c:
            receipt=c.execute('SELECT * FROM artifact_adoptions WHERE token_sha256=%s AND workspace_id=%s AND user_id=%s FOR UPDATE',
                              (token_hash,scope.principal.workspace_id,scope.principal.user_id)).fetchone()
            if not receipt or receipt['session_sha256']!=auth:raise HTTPException(404,'Adoption unavailable')
            if receipt['diff_sha256']!=body['diff_sha256']:raise HTTPException(409,'Adoption diff changed; preview again')
            if not c.execute('SELECT 1 FROM artifact_adoptions WHERE token_sha256=%s AND expires>clock_timestamp()',
                             (token_hash,)).fetchone():raise HTTPException(409,'Adoption expired; preview again')
            if receipt['consumed']:
                # Receipt replay cannot write. Reauthorize every original leaf
                # and result before returning only the prior canonical receipt.
                sources=c.execute('SELECT note_id FROM artifact_sources WHERE workspace_id=%s AND artifact_id=%s AND version=%s',
                                  (scope.principal.workspace_id,receipt['artifact_id'],receipt['version'])).fetchall()
                if not sources or not {str(s['note_id']) for s in sources}<=set(scope.ids(c)):raise artifacts.Unavailable()
                scope.require(receipt['result']['id'],'write',c)
                return receipt['result']
            if receipt['observed_epoch']!=version(c):raise HTTPException(409,'Adoption policy changed; preview again')
            row,sources,nodes=artifacts.closure(c,scope,str(receipt['artifact_id']),receipt['version'])
            artifact=artifacts.view(row,sources,nodes,c)
            intent=receipt['intent'];request=intent['request']
            proposed=proposal(c,scope,request,artifact)
            current={'request':request,'proposal':proposed,'source_closure_sha256':artifacts.digest(artifact['sources'])}
            if artifacts.digest(current)!=receipt['diff_sha256']:raise HTTPException(409,'Adoption changed; preview again')
            nid=save(proposed['title'],proposed['body'],request['target_id'],request['expected_revision'],connection=c,
                     scope=scope,parent_id=request['parent_id'],_bounded_io=True)
            result={'id':nid,'revision':(request['expected_revision']+1 if request['operation']=='append' else 1)}
            c.execute('UPDATE artifact_adoptions SET consumed=true,result=%s WHERE token_sha256=%s',(Jsonb(result),token_hash))
            # Reauthenticate at the final wall-time boundary. The enclosing
            # transaction also checks this; no persisted write grant is reused.
            artifacts.live(scope,c,True)
            return result
    except artifacts.Unavailable:raise HTTPException(404,'Artifact unavailable') from None
