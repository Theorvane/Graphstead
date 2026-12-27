"""Workspace-owner management endpoints; no global directory or admin bypass."""
import contextlib
import hashlib
import secrets
import uuid

from fastapi import Depends, HTTPException

from .infra.storage import db
from .workspace_migration import OWNER, POLICY_LOCK
from . import auth_settings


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
    scope_type=body.get('scope_type','notes')
    if scope_type not in {'notes','workspace'}:raise ValueError('scope_type must be notes or workspace')
    ids=body.get('note_ids',[]);scopes=body.get('scopes',['read']);days=body.get('days',30)
    if scope_type=='notes':
        if not isinstance(ids,list) or not 1<=len(ids)<=1000:raise ValueError('Explicit bounded note allowlist required')
        ids=[identifier(nid) for nid in ids]
        if len(set(ids))!=len(ids) or not set(ids)<=set(scope.ids(c)):raise HTTPException(404,'Note not found or outside permitted scope')
    else:
        ids=[]
        # Ensure caller is an active member of the target workspace.
        if not c.execute('SELECT 1 FROM workspace_members WHERE workspace_id=%s AND user_id=%s',(scope.principal.workspace_id,scope.principal.user_id)).fetchone():
            raise HTTPException(403,'Workspace membership required')
    if not isinstance(scopes,list) or not scopes or len(set(scopes))!=len(scopes) or set(scopes)-{'read','search','links'}:raise ValueError('Only read, search and links scopes are supported')
    if type(days) is not int or not 1<=days<=90:raise ValueError('Expiry requires 1–90 days')
    token=secrets.token_urlsafe(32);tid=str(uuid.uuid4());p=scope.principal
    c.execute('''INSERT INTO mcp_tokens(id,label,token_hash,note_ids,scopes,scope_type,expires,workspace_id,issuer_id)
      VALUES(%s,%s,%s,%s::uuid[],%s,%s,now()+make_interval(days=>%s),%s,%s)''',
      (tid,name(body.get('label','MCP client')),hashlib.sha256(token.encode()).hexdigest(),ids,scopes,scope_type,days,p.workspace_id,p.user_id))
    return {'id':tid,'token':token,'note_ids':ids,'scopes':scopes,'scope_type':scope_type,'workspace_id':p.workspace_id}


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

    @app.post('/api/workspace/members')
    def add_member_by_username(body:dict,row=Depends(write_guard)):
        scope=row['scope'];wid=scope.principal.workspace_id
        username=name(body.get('username'))
        role=body.get('role','viewer')
        if role not in {'owner','editor','viewer'}:raise ValueError('Unknown workspace role')
        with mutation(scope) as c:
            target=c.execute('SELECT id,username,display_name FROM app_users WHERE lower(username)=lower(%s) AND NOT disabled',(username,)).fetchone()
            if not target:raise HTTPException(404,'User not found')
            uid=str(target['id'])
            c.execute('INSERT INTO workspace_members VALUES(%s,%s,%s) ON CONFLICT(workspace_id,user_id) DO UPDATE SET role=excluded.role',(wid,uid,role))
        return {'id':uid,'username':target['username'],'display_name':target['display_name'],'role':role}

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

    @app.get('/api/shared-notes')
    def shared_notes(row=Depends(current)):
        uid=str(row['user_id'])
        with db() as c:
            return c.execute('''SELECT n.id,n.title,n.rev,n.indexed,n.updated,n.workspace_id,n.parent_id,n.restricted,n.icon,n.cover,
              w.name AS workspace_name, s.role AS share_role,
              CASE WHEN cardinality(m.categories)>0 THEN m.categories[1] WHEN position(': ' in n.title)>0 THEN split_part(n.title,': ',1) ELSE '문서' END AS notebook
              FROM note_shares s
              JOIN notes n ON n.id=s.note_id
              JOIN workspaces w ON w.id=n.workspace_id
              LEFT JOIN manual_annotations m ON m.note_id=n.id
              WHERE s.user_id=%s AND NOT n.deleted
              ORDER BY n.updated DESC, n.title LIMIT 1000''',(uid,)).fetchall()

    @app.get('/api/notes/{nid}/shares')
    def note_shares_list(nid:str,row=Depends(current)):
        nid=identifier(nid);scope=row['scope'];scope.admin()
        with db() as c:
            note=c.execute('SELECT workspace_id FROM notes WHERE id=%s AND NOT deleted',(nid,)).fetchone()
            if not note or str(note['workspace_id'])!=scope.principal.workspace_id:raise HTTPException(404,'Note not found')
            return c.execute('''SELECT s.user_id AS id,u.username,u.display_name,s.role,s.created
              FROM note_shares s JOIN app_users u ON u.id=s.user_id
              WHERE s.note_id=%s AND NOT u.disabled ORDER BY u.username''',(nid,)).fetchall()

    @app.post('/api/notes/{nid}/shares')
    def note_share_upsert(nid:str,body:dict,row=Depends(write_guard)):
        nid=identifier(nid);scope=row['scope']
        username=name(body.get('username'))
        role=body.get('role','viewer')
        if role not in {'viewer','editor'}:raise ValueError('Share role must be viewer or editor')
        with mutation(scope) as c:
            note=c.execute('SELECT workspace_id FROM notes WHERE id=%s AND NOT deleted',(nid,)).fetchone()
            if not note or str(note['workspace_id'])!=scope.principal.workspace_id:raise HTTPException(404,'Note not found')
            target=c.execute('SELECT id,username,display_name FROM app_users WHERE lower(username)=lower(%s) AND NOT disabled',(username,)).fetchone()
            if not target:raise HTTPException(404,'User not found')
            uid=str(target['id'])
            c.execute('''INSERT INTO note_shares(note_id,user_id,role,created_by) VALUES(%s,%s,%s,%s)
              ON CONFLICT(note_id,user_id) DO UPDATE SET role=excluded.role''',(nid,uid,role,scope.principal.user_id))
        return {'id':uid,'username':target['username'],'display_name':target['display_name'],'role':role}

    @app.delete('/api/notes/{nid}/shares/{uid}')
    def note_share_delete(nid:str,uid:str,row=Depends(write_guard)):
        nid=identifier(nid);uid=identifier(uid);scope=row['scope']
        with mutation(scope) as c:
            note=c.execute('SELECT workspace_id FROM notes WHERE id=%s AND NOT deleted',(nid,)).fetchone()
            if not note or str(note['workspace_id'])!=scope.principal.workspace_id:raise HTTPException(404,'Note not found')
            c.execute('DELETE FROM note_shares WHERE note_id=%s AND user_id=%s',(nid,uid))
        return {'ok':True}

    def require_global_admin(row):
        if str(row['user_id'])!=OWNER:raise HTTPException(403,'Administrator required')

    @app.get('/api/admin/auth-settings')
    def admin_auth_settings_get(row=Depends(current)):
        require_global_admin(row)
        return auth_settings.get_auth_settings()

    @app.post('/api/admin/auth-settings')
    def admin_auth_settings_set(body:dict,row=Depends(write_guard)):
        require_global_admin(row)
        with mutation(row['scope'],False) as c:
            return auth_settings.update_auth_settings(c,body.get('signup_enabled'),body.get('rev'))

    @app.get('/api/admin/users')
    def admin_users_list(row=Depends(current)):
        require_global_admin(row)
        with db() as c:
            return c.execute('SELECT id,username,display_name,disabled FROM app_users ORDER BY username LIMIT 1000').fetchall()

    @app.post('/api/admin/users/{uid}/disabled')
    def admin_user_toggle(uid:str,body:dict,row=Depends(write_guard)):
        require_global_admin(row)
        uid=identifier(uid);disabled=body.get('disabled')
        if type(disabled) is not bool:raise ValueError('disabled must be a boolean')
        if uid==OWNER and disabled:raise ValueError('Cannot disable administrator account')
        with mutation(row['scope'],False) as c:
            updated=c.execute('UPDATE app_users SET disabled=%s WHERE id=%s RETURNING id',(disabled,uid)).fetchone()
            if not updated:raise HTTPException(404,'User not found')
            if disabled:c.execute('DELETE FROM sessions WHERE user_id=%s',(uid,))
        return {'ok':True}

    @app.get('/api/notes/{nid}/permissions')
    def effective(nid:str,row=Depends(current)):
        scope=row['scope'];nid=scope.require(nid)
        writable=nid in scope.ids(action='write')
        result={'id':nid,'read':True,'write':writable,'admin':False}
        with db() as c:
            note=c.execute('SELECT workspace_id,parent_id,restricted FROM notes WHERE id=%s',(nid,)).fetchone()
            if str(note['workspace_id'])!=scope.principal.workspace_id:
                return result
            try:scope.admin(c);result['admin']=True
            except HTTPException:return result
            result.update({'parent_id':note['parent_id'],'restricted':note['restricted']})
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

    @app.put('/api/notes/{nid}/parent')
    def move_note(nid:str,body:dict,row=Depends(write_guard)):
        nid=identifier(nid);scope=row['scope'];parent=body.get('parent_id')
        parent=identifier(parent) if parent else None
        with mutation(scope,False) as c:
            scope.require(nid,'write',c)
            note=c.execute('SELECT workspace_id FROM notes WHERE id=%s AND NOT deleted',(nid,)).fetchone()
            if not note or str(note['workspace_id'])!=scope.principal.workspace_id:
                raise HTTPException(403,'Only workspace members may move this note')
            if parent:
                scope.require(parent,'write',c)
                pnote=c.execute('SELECT workspace_id FROM notes WHERE id=%s AND NOT deleted',(parent,)).fetchone()
                if not pnote or str(pnote['workspace_id'])!=scope.principal.workspace_id:
                    raise HTTPException(404,'Target parent not found in workspace')
            ancestors=set();cursor=parent
            while cursor:
                if cursor==nid or cursor in ancestors:raise ValueError('Invalid note ancestry')
                ancestors.add(cursor)
                prow=c.execute('SELECT parent_id FROM notes WHERE id=%s',(cursor,)).fetchone()
                cursor=str(prow['parent_id']) if prow and prow['parent_id'] else None
            c.execute('UPDATE notes SET parent_id=%s WHERE id=%s',(parent,nid))
        return {'ok':True,'id':nid,'parent_id':parent}

    @app.post('/api/mcp-tokens')
    def token_issue(body:dict,row=Depends(write_guard)):
        with mutation(row['scope'],False) as c:return issue_token(c,row['scope'],body)

    @app.get('/api/mcp-tokens')
    def tokens(row=Depends(current)):
        scope=row['scope'];p=scope.principal
        with db() as c:
            visible=set(scope.ids(c))
            tokens=c.execute('SELECT id,label,note_ids,scopes,scope_type,expires,revoked FROM mcp_tokens WHERE workspace_id=%s AND issuer_id=%s ORDER BY created',(p.workspace_id,p.user_id)).fetchall()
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
