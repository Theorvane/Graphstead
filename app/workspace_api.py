"""Workspace-owner management endpoints; no global directory or admin bypass."""
import contextlib
import hashlib
import secrets
import uuid

from fastapi import Depends, HTTPException

from .infra.storage import db
from .workspace_migration import POLICY_LOCK


def identifier(value):return str(uuid.UUID(str(value)))


def name(value):
    if not isinstance(value,str) or not value.strip() or len(value)>100:raise ValueError('Name requires 1–100 characters')
    return value.strip()


@contextlib.contextmanager
def mutation(scope, admin=True):
    with db() as c:
        c.execute('SELECT pg_advisory_xact_lock(%s)',(POLICY_LOCK,))
        scope.authenticate(c)
        if admin:scope.admin(c)
        yield c
        scope.stamp(c)


def issue_token(c,scope,body):
    ids=body.get('note_ids',[]);scopes=body.get('scopes',['read']);days=body.get('days',30)
    if not isinstance(ids,list) or not 1<=len(ids)<=1000:raise ValueError('Explicit bounded note allowlist required')
    ids=[identifier(nid) for nid in ids]
    if len(set(ids))!=len(ids) or not set(ids)<=set(scope.ids(c)):raise HTTPException(404,'Note not found or outside permitted scope')
    if not isinstance(scopes,list) or not scopes or len(set(scopes))!=len(scopes) or set(scopes)-{'read','search','links'}:raise ValueError('Only read, search and links scopes are supported')
    if type(days) is not int or not 1<=days<=90:raise ValueError('Expiry requires 1–90 days')
    token=secrets.token_urlsafe(32);tid=str(uuid.uuid4());p=scope.principal
    c.execute('''INSERT INTO mcp_tokens(id,label,token_hash,note_ids,scopes,expires,workspace_id,issuer_id)
      VALUES(%s,%s,%s,%s::uuid[],%s,now()+make_interval(days=>%s),%s,%s)''',
      (tid,name(body.get('label','MCP client')),hashlib.sha256(token.encode()).hexdigest(),ids,scopes,days,p.workspace_id,p.user_id))
    return {'id':tid,'token':token,'note_ids':ids,'scopes':scopes,'workspace_id':p.workspace_id}


def register_workspace_api(app,current,write_guard,ph):
    @app.get('/api/workspaces')
    def workspaces(row=Depends(current)):
        with db() as c:return c.execute('''SELECT w.id,w.name,m.role FROM workspaces w JOIN workspace_members m ON m.workspace_id=w.id
          WHERE m.user_id=%s ORDER BY w.name''',(row['user_id'],)).fetchall()

    @app.post('/api/workspaces')
    def create_workspace(body:dict,row=Depends(write_guard)):
        scope=row['scope'];wid=str(uuid.uuid4())
        with mutation(scope,False) as c:
            c.execute('INSERT INTO workspaces(id,name) VALUES(%s,%s)',(wid,name(body.get('name'))))
            c.execute('INSERT INTO workspace_members VALUES(%s,%s,%s)',(wid,row['user_id'],'owner'))
        return {'id':wid,'name':name(body.get('name'))}

    @app.get('/api/workspace/members')
    def members(row=Depends(current)):
        scope=row['scope'];scope.admin()
        with db() as c:return c.execute('''SELECT u.id,u.username,u.display_name,u.disabled,m.role FROM workspace_members m
          JOIN app_users u ON u.id=m.user_id WHERE m.workspace_id=%s ORDER BY u.username''',(scope.principal.workspace_id,)).fetchall()

    @app.post('/api/workspace/users')
    def create_user(body:dict,row=Depends(write_guard)):
        scope=row['scope'];uid=str(uuid.uuid4());display_name=name(body.get('username'));username='member-'+uid;password=body.get('password')
        role=body.get('role','viewer')
        if role not in {'owner','editor','viewer'}:raise ValueError('Unknown workspace role')
        if not isinstance(password,str) or not 12<=len(password)<=1024:raise ValueError('Password requires 12–1024 characters')
        # Hash before taking policy locks; never return or log password/hash.
        hashed=ph.hash(password)
        with mutation(scope) as c:
            # Opaque unique login names avoid a cross-workspace account-name
            # collision oracle. The supplied human label may duplicate freely.
            c.execute('INSERT INTO app_users(id,username,display_name,password_hash) VALUES(%s,%s,%s,%s)',(uid,username,display_name,hashed))
            c.execute('INSERT INTO workspace_members VALUES(%s,%s,%s)',(scope.principal.workspace_id,uid,role))
        return {'id':uid,'username':username,'display_name':display_name,'role':role}

    @app.put('/api/workspace/members/{uid}')
    def set_member(uid:str,body:dict,row=Depends(write_guard)):
        uid=identifier(uid);role=body.get('role');scope=row['scope'];wid=scope.principal.workspace_id
        if role not in {'owner','editor','viewer',None}:raise ValueError('Unknown workspace role')
        with mutation(scope) as c:
            member=c.execute('SELECT role FROM workspace_members WHERE workspace_id=%s AND user_id=%s',(wid,uid)).fetchone()
            if not member:
                # Adding existing users requires their known identifier; no directory lookup.
                if role is None or not c.execute('SELECT 1 FROM app_users WHERE id=%s AND NOT disabled',(uid,)).fetchone():raise HTTPException(404,'Member not found')
            if member and member['role']=='owner' and role!='owner':
                if c.execute("SELECT count(*) AS n FROM workspace_members WHERE workspace_id=%s AND role='owner'",(wid,)).fetchone()['n']<=1:raise ValueError('Workspace requires an owner')
            if role is None:
                c.execute('DELETE FROM workspace_members WHERE workspace_id=%s AND user_id=%s',(wid,uid))
            else:c.execute('INSERT INTO workspace_members VALUES(%s,%s,%s) ON CONFLICT(workspace_id,user_id) DO UPDATE SET role=excluded.role',(wid,uid,role))
        return {'ok':True}

    @app.get('/api/workspace/groups')
    def groups(row=Depends(current)):
        scope=row['scope'];scope.admin()
        with db() as c:
            groups=c.execute('SELECT id,name FROM workspace_groups WHERE workspace_id=%s ORDER BY name',(scope.principal.workspace_id,)).fetchall()
            for group in groups:group['user_ids']=[r['user_id'] for r in c.execute('SELECT user_id FROM group_members WHERE group_id=%s',(group['id'],))]
        return groups

    @app.post('/api/workspace/groups')
    def create_group(body:dict,row=Depends(write_guard)):
        gid=str(uuid.uuid4());scope=row['scope']
        with mutation(scope) as c:c.execute('INSERT INTO workspace_groups VALUES(%s,%s,%s)',(gid,scope.principal.workspace_id,name(body.get('name'))))
        return {'id':gid}

    @app.put('/api/workspace/groups/{gid}')
    def group_members(gid:str,body:dict,row=Depends(write_guard)):
        gid=identifier(gid);scope=row['scope'];wid=scope.principal.workspace_id;ids=body.get('user_ids',[])
        if not isinstance(ids,list) or len(ids)>1000:raise ValueError('Bounded user list required')
        ids=[identifier(uid) for uid in ids]
        with mutation(scope) as c:
            if not c.execute('SELECT 1 FROM workspace_groups WHERE id=%s AND workspace_id=%s',(gid,wid)).fetchone():raise HTTPException(404,'Group not found')
            if not set(ids)<={str(r['user_id']) for r in c.execute('SELECT user_id FROM workspace_members WHERE workspace_id=%s',(wid,))}:raise HTTPException(404,'Member not found')
            c.execute('DELETE FROM group_members WHERE group_id=%s',(gid,))
            for uid in set(ids):c.execute('INSERT INTO group_members VALUES(%s,%s,%s)',(wid,gid,uid))
        return {'ok':True}

    @app.get('/api/notes/{nid}/permissions')
    def effective(nid:str,row=Depends(current)):
        scope=row['scope'];nid=scope.require(nid)
        writable=nid in scope.ids(action='write')
        result={'id':nid,'read':True,'write':writable,'admin':False}
        try:scope.admin();result['admin']=True
        except HTTPException:return result
        with db() as c:
            note=c.execute('SELECT parent_id,restricted FROM notes WHERE id=%s',(nid,)).fetchone()
            result.update(note)
            result['grants']=c.execute('SELECT subject_kind,subject_id FROM note_grants WHERE note_id=%s',(nid,)).fetchall()
        return result

    @app.put('/api/notes/{nid}/permissions')
    def permissions(nid:str,body:dict,row=Depends(write_guard)):
        nid=identifier(nid);scope=row['scope'];restricted=body.get('restricted');parent=body.get('parent_id');grants=body.get('grants',[])
        if type(restricted) is not bool or not isinstance(grants,list) or len(grants)>1000:raise ValueError('Explicit restriction and bounded grants required')
        parent=identifier(parent) if parent else None
        with mutation(scope) as c:
            scope.require(nid,connection=c)
            if parent:scope.require(parent,connection=c)
            # Check ancestry under the global policy lock; DB also guards direct writes.
            ancestors=set();cursor=parent
            while cursor:
                if cursor==nid or cursor in ancestors:raise ValueError('Invalid note ancestry')
                ancestors.add(cursor)
                cursor=c.execute('SELECT parent_id FROM notes WHERE id=%s',(cursor,)).fetchone()['parent_id']
                cursor=str(cursor) if cursor else None
            validated=set()
            for grant in grants:
                kind=grant.get('subject_kind');sid=identifier(grant.get('subject_id'))
                if kind=='user':valid=c.execute('SELECT 1 FROM workspace_members WHERE workspace_id=%s AND user_id=%s',(scope.principal.workspace_id,sid)).fetchone()
                elif kind=='group':valid=c.execute('SELECT 1 FROM workspace_groups WHERE workspace_id=%s AND id=%s',(scope.principal.workspace_id,sid)).fetchone()
                else:raise ValueError('Unknown grant subject')
                if not valid:raise HTTPException(404,'Subject not found')
                validated.add((kind,sid))
            c.execute('UPDATE notes SET parent_id=%s,restricted=%s WHERE id=%s',(parent,restricted,nid))
            c.execute('DELETE FROM note_grants WHERE note_id=%s',(nid,))
            for kind,sid in validated:c.execute('INSERT INTO note_grants VALUES(%s,%s,%s)',(nid,kind,sid))
        return {'ok':True}

    @app.post('/api/mcp-tokens')
    def token_issue(body:dict,row=Depends(write_guard)):
        with mutation(row['scope'],False) as c:return issue_token(c,row['scope'],body)

    @app.get('/api/mcp-tokens')
    def tokens(row=Depends(current)):
        scope=row['scope'];p=scope.principal
        with db() as c:
            visible=set(scope.ids(c))
            tokens=c.execute('SELECT id,label,note_ids,scopes,expires,revoked FROM mcp_tokens WHERE workspace_id=%s AND issuer_id=%s ORDER BY created',(p.workspace_id,p.user_id)).fetchall()
            for token in tokens:token['note_ids']=[nid for nid in token['note_ids'] if str(nid) in visible]
            return tokens

    @app.delete('/api/mcp-tokens/{tid}')
    def token_revoke(tid:str,row=Depends(write_guard)):
        tid=identifier(tid);scope=row['scope'];p=scope.principal
        with mutation(scope,False) as c:
            token=c.execute('SELECT issuer_id FROM mcp_tokens WHERE id=%s AND workspace_id=%s',(tid,p.workspace_id)).fetchone()
            if not token:raise HTTPException(404,'Token not found')
            if str(token['issuer_id'])!=p.user_id:scope.admin(c)
            c.execute('UPDATE mcp_tokens SET revoked=true WHERE id=%s',(tid,))
        return {'ok':True}
