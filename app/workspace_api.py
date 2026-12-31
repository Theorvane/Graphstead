"""Workspace-owner management endpoints; no global directory or admin bypass."""
import contextlib
import hashlib
import secrets
import uuid

from fastapi import Depends, HTTPException
from fastapi.responses import JSONResponse

from .infra.storage import db
from .workspace_migration import OWNER, POLICY_LOCK
from . import auth_settings


def identifier(value):return str(uuid.UUID(str(value)))


def name(value):
    if not isinstance(value,str) or not value.strip() or '\x00' in value or len(value)>100:raise ValueError('Name requires 1–100 characters')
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

    @app.put('/api/workspaces/{wid}')
    def rename_workspace(wid:str,body:dict,row=Depends(write_guard)):
        # Only the active (header-selected) workspace; owners only via mutation().
        wid=identifier(wid);scope=row['scope'];label=name(body.get('name'))
        if wid!=scope.principal.workspace_id:raise HTTPException(404,'Workspace not found')
        with mutation(scope) as c:
            if not c.execute('UPDATE workspaces SET name=%s WHERE id=%s RETURNING id',(label,wid)).fetchone():
                raise HTTPException(404,'Workspace not found')
        return {'id':wid,'name':label}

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

    # New users join through explicit invite acceptance. No username lookup or upsert.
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
        uid=str(row['user_id']);scope=row['scope']
        with db() as c:
            visible=scope.ids(c)
            if not visible:return []
            return c.execute('''SELECT n.id,n.title,n.rev,n.indexed,n.updated,n.workspace_id,n.parent_id,n.restricted,n.icon,n.cover,
              w.name AS workspace_name, s.role AS share_role,
              CASE WHEN cardinality(m.categories)>0 THEN m.categories[1] WHEN position(': ' in n.title)>0 THEN split_part(n.title,': ',1) ELSE '문서' END AS notebook
              FROM note_shares s
              JOIN notes n ON n.id=s.note_id
              JOIN workspaces w ON w.id=n.workspace_id
              LEFT JOIN manual_annotations m ON m.note_id=n.id
              WHERE s.user_id=%s AND NOT n.deleted AND s.note_id=ANY(%s::uuid[])
              ORDER BY n.updated DESC, n.title LIMIT 1000''',(uid,visible)).fetchall()

    @app.get('/api/notes/{nid}/shares')
    def note_shares_list(nid:str,row=Depends(current)):
        nid=identifier(nid);scope=row['scope'];scope.admin()
        with db() as c:
            note=c.execute('SELECT workspace_id FROM notes WHERE id=%s AND NOT deleted',(nid,)).fetchone()
            if not note or str(note['workspace_id'])!=scope.principal.workspace_id:raise HTTPException(404,'Note not found')
            return c.execute('''SELECT s.user_id AS id,u.username,u.display_name,s.role,s.created
              FROM note_shares s JOIN app_users u ON u.id=s.user_id
              WHERE s.note_id=%s AND NOT u.disabled ORDER BY u.username''',(nid,)).fetchall()

    @app.put('/api/notes/{nid}/shares/{uid}')
    def update_note_share(nid:str,uid:str,body:dict,row=Depends(write_guard)):
        nid=identifier(nid);uid=identifier(uid);scope=row['scope']
        role=body.get('role')
        if role not in {'viewer','editor'}:raise ValueError('Share role must be viewer or editor')
        with mutation(scope) as c:
            existing=c.execute('''UPDATE note_shares AS s SET role=%s FROM notes AS n
              WHERE s.user_id=%s AND s.note_id=%s AND n.id=s.note_id
                AND n.workspace_id=%s AND NOT n.deleted RETURNING s.user_id''',
              (role,uid,nid,scope.principal.workspace_id)).fetchone()
            if not existing:raise HTTPException(404,'Share not found')
        return {'id':uid,'role':role}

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
        with mutation(scope) as c:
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

    NAV_SECTIONS=('favorites','recent','shared','collections','pages')
    NAV_SECTION_SET=set(NAV_SECTIONS)
    NAV_MAX_REV=9007199254740991
    NAV_EDITABLE={'pinned_note_ids','recent_enabled','section_order','section_collapsed','section_hidden','landing_note_id','visit_note_id','clear_recent'}

    def _nav_uuid(value,label='note_id'):
        if not isinstance(value,str) or not value.strip():
            raise HTTPException(400,f'Invalid {label}')
        try:
            u=uuid.UUID(value)
        except (ValueError,TypeError):
            raise HTTPException(400,f'Invalid {label}') from None
        s=str(u)
        if value.lower() not in (s,u.hex):
            raise HTTPException(400,f'Invalid {label}')
        return s

    def _nav_uuid_list(value,max_len,label):
        if not isinstance(value,list) or len(value)>max_len:
            raise HTTPException(400,f'Invalid {label}')
        out=[];seen=set()
        for item in value:
            s=_nav_uuid(item,label)
            if s in seen:
                raise HTTPException(400,f'Duplicate {label}')
            seen.add(s);out.append(s)
        return out

    def _nav_section_list(value,exact,label):
        if not isinstance(value,list):
            raise HTTPException(400,f'Invalid {label}')
        seen=set();out=[]
        for item in value:
            if not isinstance(item,str) or item not in NAV_SECTION_SET or item in seen:
                raise HTTPException(400,f'Invalid {label}')
            seen.add(item);out.append(item)
        if exact and len(out)!=len(NAV_SECTIONS):
            raise HTTPException(400,f'Invalid {label}')
        return out

    def _nav_defaults():
        return {
            'rev':0,
            'updated_at':None,
            'pinned_note_ids':[],
            'recent_note_ids':[],
            'recent_enabled':True,
            'section_order':list(NAV_SECTIONS),
            'section_collapsed':[],
            'section_hidden':[],
            'landing_note_id':None,
        }

    def _nav_visible_local(c,scope,candidates):
        if not candidates:
            return set()
        scoped=set(scope.ids(c))
        filtered=[nid for nid in candidates if nid in scoped]
        if not filtered:
            return set()
        rows=c.execute(
            'SELECT id FROM notes WHERE workspace_id=%s AND NOT deleted AND id=ANY(%s::uuid[])',
            (scope.principal.workspace_id,filtered),
        ).fetchall()
        return {str(r['id']) for r in rows}

    def _nav_project(row,visible_local):
        if not row:
            return _nav_defaults()
        pinned=[str(x) for x in (row['pinned_note_ids'] or [])]
        recent=[str(x) for x in (row['recent_note_ids'] or [])]
        landing=str(row['landing_note_id']) if row['landing_note_id'] is not None else None
        order=list(row['section_order'] or NAV_SECTIONS)
        if set(order)!=NAV_SECTION_SET or len(order)!=len(NAV_SECTIONS):
            order=list(NAV_SECTIONS)
        enabled=bool(row['recent_enabled'])
        return {
            'rev':int(row['rev']),
            'updated_at':row['updated_at'].isoformat() if row['updated_at'] is not None else None,
            'pinned_note_ids':[x for x in pinned if x in visible_local],
            'recent_note_ids':[x for x in recent if x in visible_local] if enabled else [],
            'recent_enabled':enabled,
            'section_order':order,
            'section_collapsed':[x for x in (row['section_collapsed'] or []) if x in NAV_SECTION_SET],
            'section_hidden':[x for x in (row['section_hidden'] or []) if x in NAV_SECTION_SET],
            'landing_note_id':landing if (landing and landing in visible_local) else None,
        }

    def _nav_response(payload):
        return JSONResponse(payload,headers={'Cache-Control':'private, no-store'})

    @app.get('/api/workspace/me/navigation')
    def get_navigation(row=Depends(current)):
        scope=row['scope'];p=scope.principal
        with db() as c:
            scope.authenticate(c)
            scope.member(c)
            rec=c.execute(
                'SELECT * FROM workspace_navigation WHERE user_id=%s AND workspace_id=%s',
                (p.user_id,p.workspace_id),
            ).fetchone()
            if not rec:
                return _nav_response(_nav_defaults())
            candidates=set(str(x) for x in (rec['pinned_note_ids'] or []))
            candidates.update(str(x) for x in (rec['recent_note_ids'] or []))
            if rec['landing_note_id'] is not None:
                candidates.add(str(rec['landing_note_id']))
            visible=_nav_visible_local(c,scope,list(candidates))
            return _nav_response(_nav_project(rec,visible))

    @app.put('/api/workspace/me/navigation')
    def put_navigation(body:dict,row=Depends(write_guard)):
        if not isinstance(body,dict):
            raise HTTPException(400,'Invalid navigation payload')
        if 'expected_rev' not in body:
            raise HTTPException(400,'expected_rev required')
        expected_rev=body['expected_rev']
        if type(expected_rev) is not int or expected_rev<0 or expected_rev>NAV_MAX_REV:
            raise HTTPException(400,'Invalid expected_rev')
        keys=set(body.keys())-{'expected_rev'}
        if not keys or not keys<=NAV_EDITABLE:
            raise HTTPException(400,'Invalid navigation fields')
        if 'visit_note_id' in keys and 'clear_recent' in keys:
            raise HTTPException(400,'Cannot combine visit_note_id and clear_recent')
        if 'visit_note_id' in keys and 'recent_enabled' in keys:
            raise HTTPException(400,'Cannot combine visit_note_id and recent_enabled')
        parsed={}
        explicit_ids=set()
        if 'pinned_note_ids' in keys:
            parsed['pinned_note_ids']=_nav_uuid_list(body['pinned_note_ids'],100,'pinned_note_ids')
            explicit_ids.update(parsed['pinned_note_ids'])
        if 'recent_enabled' in keys:
            if type(body['recent_enabled']) is not bool:
                raise HTTPException(400,'Invalid recent_enabled')
            parsed['recent_enabled']=body['recent_enabled']
        if 'section_order' in keys:
            parsed['section_order']=_nav_section_list(body['section_order'],True,'section_order')
        if 'section_collapsed' in keys:
            parsed['section_collapsed']=_nav_section_list(body['section_collapsed'],False,'section_collapsed')
        if 'section_hidden' in keys:
            parsed['section_hidden']=_nav_section_list(body['section_hidden'],False,'section_hidden')
        if 'landing_note_id' in keys:
            lv=body['landing_note_id']
            if lv is None:
                parsed['landing_note_id']=None
            else:
                parsed['landing_note_id']=_nav_uuid(lv,'landing_note_id')
                explicit_ids.add(parsed['landing_note_id'])
        if 'visit_note_id' in keys:
            parsed['visit_note_id']=_nav_uuid(body['visit_note_id'],'visit_note_id')
            explicit_ids.add(parsed['visit_note_id'])
        if 'clear_recent' in keys:
            if body['clear_recent'] is not True:
                raise HTTPException(400,'Invalid clear_recent')
            parsed['clear_recent']=True

        scope=row['scope'];p=scope.principal
        with mutation(scope,False) as c:
            scope.member(c)
            c.execute(
                'INSERT INTO workspace_navigation(user_id,workspace_id) VALUES(%s,%s) ON CONFLICT(user_id,workspace_id) DO NOTHING',
                (p.user_id,p.workspace_id),
            )
            rec=c.execute(
                'SELECT * FROM workspace_navigation WHERE user_id=%s AND workspace_id=%s FOR UPDATE',
                (p.user_id,p.workspace_id),
            ).fetchone()
            if int(rec['rev'])!=expected_rev:
                raise HTTPException(409,'navigation_stale')

            stored_pinned=[str(x) for x in (rec['pinned_note_ids'] or [])]
            stored_recent=[str(x) for x in (rec['recent_note_ids'] or [])]
            stored_landing=str(rec['landing_note_id']) if rec['landing_note_id'] is not None else None
            stored_enabled=bool(rec['recent_enabled'])
            stored_order=list(rec['section_order'] or NAV_SECTIONS)
            stored_collapsed=list(rec['section_collapsed'] or [])
            stored_hidden=list(rec['section_hidden'] or [])

            candidates=set(stored_pinned)|set(stored_recent)|explicit_ids
            if stored_landing is not None:
                candidates.add(stored_landing)
            visible=_nav_visible_local(c,scope,list(candidates))
            if not explicit_ids<=visible:
                raise HTTPException(404,'navigation_note_unavailable')

            next_pinned=[x for x in (parsed['pinned_note_ids'] if 'pinned_note_ids' in parsed else stored_pinned) if x in visible]
            next_enabled=parsed['recent_enabled'] if 'recent_enabled' in parsed else stored_enabled
            next_order=parsed['section_order'] if 'section_order' in parsed else stored_order
            next_collapsed=parsed['section_collapsed'] if 'section_collapsed' in parsed else stored_collapsed
            next_hidden=parsed['section_hidden'] if 'section_hidden' in parsed else stored_hidden
            next_landing=parsed['landing_note_id'] if 'landing_note_id' in parsed else (stored_landing if (stored_landing and stored_landing in visible) else None)
            next_recent=[x for x in stored_recent if x in visible]
            if 'clear_recent' in parsed:
                next_recent=[]
            elif 'visit_note_id' in parsed and next_enabled:
                vid=parsed['visit_note_id']
                next_recent=[vid]+[x for x in next_recent if x!=vid]
                next_recent=next_recent[:50]

            changed=(
                next_pinned!=stored_pinned
                or next_recent!=stored_recent
                or next_enabled!=stored_enabled
                or next_order!=stored_order
                or next_collapsed!=stored_collapsed
                or next_hidden!=stored_hidden
                or next_landing!=stored_landing
            )
            if changed:
                updated=c.execute(
                    '''UPDATE workspace_navigation
                       SET pinned_note_ids=%s::uuid[],
                           recent_note_ids=%s::uuid[],
                           recent_enabled=%s,
                           section_order=%s::text[],
                           section_collapsed=%s::text[],
                           section_hidden=%s::text[],
                           landing_note_id=%s::uuid,
                           rev=rev+1,
                           updated_at=clock_timestamp()
                       WHERE user_id=%s AND workspace_id=%s
                       RETURNING *''',
                    (next_pinned,next_recent,next_enabled,next_order,next_collapsed,next_hidden,next_landing,p.user_id,p.workspace_id),
                ).fetchone()
            else:
                updated=rec
            return _nav_response(_nav_project(updated,visible))
