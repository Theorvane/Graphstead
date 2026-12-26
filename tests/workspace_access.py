"""Synthetic two-workspace matrix, executed only by the isolated harness.

Input is disposable access JSON on stdin. No credentials or note text are logged.
Migration rollback runs in a temporary PostgreSQL schema inside this fresh stack.
"""
import asyncio
import io
import json
import os
import pathlib
import secrets
import ssl
import sys
import threading
import time
import uuid
import zipfile
from urllib.parse import quote

import httpx
from mcp import ClientSession
from mcp.client.streamable_http import streamablehttp_client
from unittest.mock import patch

from app.access import AccessScope,PolicyBoundary
from app.domain.access import Principal
from app.infra.storage import db
from app import read_service
from app.workspace_migration import DEFAULT,OWNER,POLICY_LOCK,migrate_workspaces,rollback_workspaces,migrate_note_identity,rollback_note_identity

access=json.load(sys.stdin);origin=access['url'];base=os.getenv('TEST_BASE','https://tls')
ctx=ssl.create_default_context(cafile='/tmp/wiki-ca.crt');checks=[]


def check(label,value):
    assert value,label
    checks.append(label)


from app.main import app as configured_app
check('exposure_boundary_is_outermost_middleware',configured_app.user_middleware[0].cls is PolicyBoundary)


def client(username,password):
    def route(request):request.extensions['sni_hostname']='127.0.0.1'
    c=httpx.Client(base_url=base,verify=ctx,headers={'Host':origin.split('://')[1],'Origin':origin},event_hooks={'request':[route]},timeout=120)
    r=c.post('/api/login',json={'username':username,'password':password});r.raise_for_status()
    c.headers['Cookie']='__Host-wiki='+r.cookies['__Host-wiki'];c.headers['X-CSRF']=r.json()['csrf']
    return c


def api(c,method,path,**kw):
    r=c.request(method,'/api'+path,**kw);r.raise_for_status();return r.json()


owner=client(access['username'],access['password']);password=secrets.token_urlsafe(24)
suffix=uuid.uuid4().hex[:8]
alice=api(owner,'POST','/workspace/users',json={'username':'matrix-alice-'+suffix,'password':password,'role':'editor'})
bob=api(owner,'POST','/workspace/users',json={'username':'matrix-bob-'+suffix,'password':password,'role':'viewer'})
same_label=api(owner,'POST','/workspace/users',json={'username':'matrix-alice-'+suffix,'password':password,'role':'viewer'})
check('account_display_names_have_no_collision_oracle',same_label['display_name']==alice['display_name'] and same_label['username']!=alice['username'])
a=client(alice['username'],password);b=client(bob['username'],password)
second=api(owner,'POST','/workspaces',json={'name':'Synthetic private B'})['id']
o2=client(access['username'],access['password']);o2.headers['X-Workspace-ID']=second


def note(c,title,body='synthetic matrix keyword constellation',parent=None):
    return api(c,'POST','/notes',json={'title':title+' '+suffix,'body':body,'parent_id':parent})['id']


root=note(owner,'Matrix root')
child=note(owner,'Matrix child',parent=root)
leaf=note(owner,'Matrix leaf',parent=child)
hidden=note(o2,'Hidden other workspace','private-b-marker-'+suffix)
new_source=api(o2,'GET','/notes/'+hidden)['source_id']
with db() as connection:source_policy=connection.execute('SELECT 1 FROM source_egress WHERE source_id=%s',(new_source,)).fetchone()
check('new_workspace_does_not_inherit_legacy_egress_consent',new_source=='workspace:'+second and source_policy is None)
# Workspace-local titles may match, without global collision or graph crossing.
same_b=note(o2,'Matrix root')
group=api(owner,'POST','/workspace/groups',json={'name':'Synthetic team'})['id']
api(owner,'PUT','/workspace/groups/'+group,json={'user_ids':[alice['id']]})


def restrict(nid,grants,parent=None,restricted=True):
    return api(owner,'PUT','/notes/'+nid+'/permissions',json={'restricted':restricted,'parent_id':parent,'grants':[{'subject_kind':kind,'subject_id':sid} for kind,sid in grants]})


restrict(root,[('group',group)])
restrict(child,[('user',alice['id'])],root)
check('nested_member_group_intersection',a.get('/api/notes/'+leaf).status_code==200 and b.get('/api/notes/'+leaf).status_code==404)
restrict(child,[('user',bob['id'])],root)
check('child_grant_cannot_reopen_parent',a.get('/api/notes/'+leaf).status_code==404 and b.get('/api/notes/'+leaf).status_code==404)
restrict(child,[('user',alice['id'])],root)
check('workspace_owner_administration',owner.get('/api/notes/'+leaf).status_code==200)
check('cross_workspace_note_denied',a.get('/api/notes/'+hidden).status_code==404)
check('cross_workspace_owner_cannot_bypass',owner.get('/api/notes/'+hidden).status_code==404)
check('cross_workspace_list_no_metadata',hidden not in json.dumps(api(a,'GET','/notes')) and 'Hidden other workspace' not in json.dumps(api(a,'GET','/notes')))
check('workspace_directory_is_membership_scoped',second not in json.dumps(api(a,'GET','/workspaces')))
check('viewer_write_denied',b.post('/api/notes',json={'title':'denied '+suffix,'body':'no'}).status_code==403)
check('viewer_admin_denied',b.get('/api/workspace/members').status_code==403)
check('cross_workspace_parent_denied',owner.post('/api/notes',json={'title':'bad-parent '+suffix,'body':'no','parent_id':hidden}).status_code==404)
check('cycle_denied',owner.put('/api/notes/'+root+'/permissions',json={'restricted':True,'parent_id':leaf,'grants':[]}).status_code==400)
status=api(b,'GET','/status');check('counts_and_job_ids_filtered',all(str(job['note_id']) not in {root,child,leaf,hidden} for job in status['jobs']))
archive=b.get('/api/export');archive.raise_for_status()
with zipfile.ZipFile(io.BytesIO(archive.content)) as z:check('export_no_restricted_titles',all('Matrix root' not in name and 'Matrix child' not in name and 'Matrix leaf' not in name and 'Hidden other' not in name for name in z.namelist()))
check('mcp_out_of_workspace_issue_denied',a.post('/api/mcp-tokens',json={'note_ids':[hidden]}).status_code==404)
token=api(a,'POST','/mcp-tokens',json={'label':'synthetic workspace matrix','note_ids':[root,child,leaf],'scopes':['read','search','links']})
token2=api(a,'POST','/mcp-tokens',json={'label':'synthetic independent token','note_ids':[root],'scopes':['read']})
check('tokens_are_independent',token['token']!=token2['token'])
check('mcp_write_scope_rejected',a.post('/api/mcp-tokens',json={'note_ids':[root],'scopes':['write']}).status_code==400)

# Hidden title collisions must behave exactly like nonexistent names. Every
# create/import appends an ID and rename targets the authorized UUID only.
hidden_title='Scoped collision '+suffix
hidden_duplicate=api(owner,'POST','/notes',json={'title':hidden_title,'body':'restricted-only-'+suffix})['id']
restrict(hidden_duplicate,[])
missing_title='Nonexistent collision '+suffix
made=[]
for title in (hidden_title,missing_title):
    response=a.post('/api/notes',json={'title':title,'body':'visible-duplicate-synthetic'})
    check('create_title_collision_equivalence_'+str(len(made)),response.status_code==200 and set(response.json())=={'id'})
    made.append(response.json()['id'])
check('hidden_duplicate_does_not_make_visible_title_ambiguous',api(a,'GET','/resolve-note',params={'target':hidden_title})=={'id':made[0]})
check('hidden_id_and_missing_id_indistinguishable',(a.get('/api/notes/'+hidden_duplicate).status_code,a.get('/api/notes/'+hidden_duplicate).json())==(a.get('/api/notes/'+str(uuid.uuid4())).status_code,{'detail':'Note not found or outside permitted scope'}))
for index,title in enumerate((hidden_title,missing_title)):
    candidate=note(a,'Rename candidate '+str(index))
    response=a.put('/api/notes/'+candidate,json={'title':title,'body':'renamed visible synthetic','rev':1})
    check('rename_title_collision_equivalence_'+str(index),response.status_code==200 and set(response.json())=={'id'})
    response=a.post('/api/import',files={'file':(title+'.md',b'Imported synthetic duplicate','text/markdown')})
    check('import_title_collision_equivalence_'+str(index),response.status_code==200 and len(response.json()['created'])==1)
check('ambiguous_visible_title_unresolved',api(a,'GET','/resolve-note',params={'target':hidden_title})=={'id':None})
check('hidden_and_missing_id_resolution_equivalent',api(a,'GET','/resolve-note',params={'target':'id:'+hidden_duplicate})==api(a,'GET','/resolve-note',params={'target':'id:'+str(uuid.uuid4())})=={'id':None})
explicit=note(a,'Explicit ID source','[['+hidden_title+']]\n[[id:'+made[0]+'|Explicit]]\n[Direct](/?note='+made[1]+')')
preview=api(a,'POST','/preview',json={'body':'[['+hidden_title+']] [[id:'+made[0]+'|Explicit]]'})['html']
check('preview_ambiguous_unresolved_and_explicit_id_preserved','/?title=' in preview and '/?note='+made[0] in preview and made[1] not in preview)
# Hidden and nonexistent references render identically, apart from the author's own text.
unseen='Hidden only '+suffix;unseen_id=api(owner,'POST','/notes',json={'title':unseen,'body':'restricted synthetic'})['id'];restrict(unseen_id,[])
absent='Absent only '+suffix
rendered=[api(a,'POST','/preview',json={'body':'[['+title+']]'})['html'].replace(title,'T').replace(quote(title),'T') for title in (unseen,absent)]
check('preview_hidden_and_missing_titles_indistinguishable',rendered[0]==rendered[1] and '/?title=T' in rendered[0])
rendered=[api(a,'POST','/preview',json={'body':'[[id:'+nid+'|Label]]'})['html'] for nid in (unseen_id,str(uuid.uuid4()))]
check('preview_hidden_and_missing_ids_indistinguishable_and_inert',rendered[0]==rendered[1] and 'href="#"' in rendered[0])
zip_response=a.get('/api/export');zip_response.raise_for_status()
with zipfile.ZipFile(io.BytesIO(zip_response.content)) as archive:
    filenames=archive.namelist()
    check('export_authorized_duplicates_disambiguated',len(filenames)==len(set(filenames)) and hidden_title+' -- '+made[0]+'.md' in filenames and hidden_title+' -- '+hidden_duplicate+'.md' not in filenames)
# A hidden duplicate must not change the sole visible note's export filename.
single='Export sole '+suffix
single_id=api(a,'POST','/notes',json={'title':single,'body':'sole visible synthetic'})['id']
other=api(owner,'POST','/notes',json={'title':single,'body':'hidden synthetic duplicate'})['id'];restrict(other,[])
with zipfile.ZipFile(io.BytesIO(a.get('/api/export').content)) as archive:
    check('hidden_duplicate_export_matches_nonexistent',single+'.md' in archive.namelist() and all(other not in filename for filename in archive.namelist()))


async def mcp_call(credential,tool,arguments):
    def factory(headers=None,timeout=None,auth=None):
        return httpx.AsyncClient(verify=ctx,headers={**(headers or {}),'Host':origin.split('://')[1]},event_hooks={'request':[async_route]},timeout=timeout or 120,auth=auth)
    async with streamablehttp_client(base+'/mcp/',headers={'Authorization':'Bearer '+credential},httpx_client_factory=factory) as (read,write,_):
        async with ClientSession(read,write) as session:
            await session.initialize()
            return await session.call_tool(tool,arguments)


async def async_route(request):request.extensions['sni_hostname']='127.0.0.1'


result=asyncio.run(mcp_call(token['token'],'read',{'note_id':leaf}))
check('mcp_allowed_read',not result.isError)
check('mcp_token_cannot_escape_allowlist',asyncio.run(mcp_call(token2['token'],'read',{'note_id':child})).isError)
scope=AccessScope(Principal(alice['id'],DEFAULT,token['id']),'search')
# Wait for indexing without relying on privileged cross-workspace status.
for _ in range(240):
    if all(n['indexed']==n['rev'] for n in api(owner,'GET','/notes')) and all(n['indexed']==n['rev'] for n in api(o2,'GET','/notes')):break
    time.sleep(1)
else:raise AssertionError('Workspace indexing did not converge')
for mode in ('keyword','semantic','hybrid'):
    hits=read_service.search_notes('matrix constellation',mode,scope)
    check('candidate_and_citation_scope_'+mode,all(hit['id'] in {root,child,leaf} for hit in hits))
    check('private_source_not_ranked_'+mode,not any(hit['id']==hidden for hit in read_service.search_notes('private-b-marker-'+suffix,mode,scope)))
graph=api(a,'GET','/graph')
check('graph_nodes_edges_scoped',hidden not in json.dumps(graph) and same_b not in json.dumps(graph))
check('ambiguous_title_graph_uses_only_explicit_ids',{edge['target'] for edge in graph['edges'] if edge['source']==explicit and edge['kind']=='wikilink'}==set(made))
check('explicit_id_backlinks_preserved',any(n['id']==explicit for n in api(a,'GET','/backlinks/'+made[1])))
check('backlinks_private_target_denied',a.get('/api/backlinks/'+hidden).status_code==404)
check('default_read_policy_denies',read_service.graph_data()=={'nodes':[],'edges':[]})
# A scope object is not a permission cache: subsequent uses resolve live state.
cached_ids=scope.ids();check('pre_revocation_scope_has_leaf',leaf in cached_ids)
api(owner,'PUT','/workspace/groups/'+group,json={'user_ids':[]})
check('scope_cache_invalidated_by_group_revocation',scope.ids()==[])
check('token_list_redacts_revoked_note_ids',all(not item['note_ids'] for item in api(a,'GET','/mcp-tokens')))
check('mcp_group_revocation_live',asyncio.run(mcp_call(token['token'],'read',{'note_id':leaf})).isError)
api(owner,'PUT','/workspace/groups/'+group,json={'user_ids':[alice['id']]})
api(a,'DELETE','/mcp-tokens/'+token['id'])
check('explicit_token_revocation_scope_empty',scope.ids()==[])
api(owner,'PUT','/workspace/groups/'+group,json={'user_ids':[]})
api(owner,'PUT','/workspace/groups/'+group,json={'user_ids':[alice['id']]})
check('grant_restoration_does_not_resurrect_revoked_token',scope.ids()==[])
check('independent_token_survives',not asyncio.run(mcp_call(token2['token'],'read',{'note_id':root})).isError)
expiry=api(a,'POST','/mcp-tokens',json={'note_ids':[root]})
with db() as connection:connection.execute("UPDATE mcp_tokens SET expires=now()-interval '1 second' WHERE id=%s",(expiry['id'],))
check('expired_token_live_scope_empty',AccessScope(Principal(alice['id'],DEFAULT,expiry['id'])).ids()==[])
api(owner,'PUT','/workspace/members/'+alice['id'],json={'role':None})
check('membership_revokes_all_tokens',AccessScope(Principal(alice['id'],DEFAULT,token2['id'])).ids()==[])
check('membership_revocation_web_empty',api(a,'GET','/notes')==[])
api(owner,'PUT','/workspace/members/'+alice['id'],json={'role':'editor'})
api(owner,'PUT','/workspace/groups/'+group,json={'user_ids':[alice['id']]})
check('membership_restore_does_not_resurrect_old_tokens',AccessScope(Principal(alice['id'],DEFAULT,token2['id'])).ids()==[])
api(owner,'PUT','/workspace/members/'+alice['id'],json={'role':None})


async def boundary_races():
    async def receive():return {'type':'http.request','body':b''}
    # Revoke after generation, before final boundary: cached bytes never escape.
    async def stale_app(scope,receive,send):
        await send({'type':'http.response.start','status':200,'headers':[]})
        await send({'type':'http.response.body','body':b'synthetic-private-cached-result'})
        with db() as c:c.execute('UPDATE mcp_tokens SET revoked=true WHERE id=%s',(token2['id'],))
    sent=[]
    async def collect(message):sent.append(message)
    await PolicyBoundary(stale_app)({'type':'http','path':'/api/synthetic','state':{}},receive,collect)
    check('inflight_revoke_before_exposure_denies',sent[0]['status']==409 and b'synthetic-private' not in b''.join(m.get('body',b'') for m in sent))
    # Once exposure holds the shared lock, revocation cannot commit until send ends.
    started=threading.Event();committed=threading.Event();threads=[]
    secondary=[];secondary_sent=[];secondary_ready=asyncio.Event()
    def revoke():
        started.set()
        with db() as c:c.execute('UPDATE mcp_tokens SET revoked=true WHERE id=%s',(token2['id'],))
        committed.set()
    async def fresh_app(scope,receive,send):
        await send({'type':'http.response.start','status':200,'headers':[]})
        await send({'type':'http.response.body','body':b'synthetic-already-delivered'})
    async def second_app(scope,receive,send):
        await fresh_app(scope,receive,send)
        secondary_ready.set()
    async def second_send(message):secondary_sent.append(message)
    async def slow_send(message):
        if message['type']=='http.response.start':
            thread=threading.Thread(target=revoke);threads.append(thread);thread.start()
            await asyncio.to_thread(started.wait,5)
            secondary.append(asyncio.create_task(PolicyBoundary(second_app)({'type':'http','path':'/api/synthetic','state':{}},receive,second_send)))
            await asyncio.wait_for(secondary_ready.wait(),5)
            await asyncio.sleep(.15)
            check('revocation_commit_waits_for_exposure',not committed.is_set())
    await PolicyBoundary(fresh_app)({'type':'http','path':'/api/synthetic','state':{}},receive,slow_send)
    await asyncio.to_thread(threads[0].join,5)
    await asyncio.wait_for(secondary[0],5)
    check('revocation_commits_after_send_no_recall',committed.is_set())
    check('concurrent_boundary_wait_does_not_block_event_loop',secondary_sent[0]['status']==409)
    # PostgreSQL now() freezes at transaction start. A lock wait must not let a
    # token that expired during that wait pass the final exposure boundary.
    natural=api(owner,'POST','/mcp-tokens',json={'note_ids':[root]})
    with db() as c:c.execute("UPDATE mcp_tokens SET expires=clock_timestamp()+interval '1 second' WHERE id=%s",(natural['id'],))
    blocker=db();blocker.execute('SELECT pg_advisory_xact_lock(%s)',(POLICY_LOCK,))
    expiry_sent=[];expiry_ready=asyncio.Event()
    async def expiring_app(scope,receive,send):
        scope['state']['auth_token']=natural['id']
        await fresh_app(scope,receive,send)
        expiry_ready.set()
    async def expiry_send(message):expiry_sent.append(message)
    expiring=asyncio.create_task(PolicyBoundary(expiring_app)({'type':'http','path':'/mcp/','state':{}},receive,expiry_send))
    try:
        await asyncio.wait_for(expiry_ready.wait(),5)
        await asyncio.sleep(1.3)
    finally:await asyncio.to_thread(blocker.close)
    await asyncio.wait_for(expiring,5)
    check('expiry_during_final_lock_wait_denies',expiry_sent[0]['status']==401)


asyncio.run(boundary_races())


def migration_roundtrip():
    schema='synthetic_migration_'+uuid.uuid4().hex
    body='\ufeff# Cafe\u0301\r\nCanonical synthetic Markdown\r\n'
    with db() as c:
        c.execute('CREATE SCHEMA '+schema)
        c.execute('SET LOCAL search_path TO '+schema+',public')
        c.execute('''CREATE TABLE schema_migrations(version int PRIMARY KEY);
          CREATE TABLE notes(id uuid PRIMARY KEY,title text UNIQUE NOT NULL,body text NOT NULL,rev bigint NOT NULL DEFAULT 1,deleted boolean NOT NULL DEFAULT false);
          CREATE TABLE jobs(note_id uuid PRIMARY KEY,wanted bigint,attempts int DEFAULT 0,next_try timestamptz DEFAULT now(),error text);
          CREATE TABLE sessions(token text PRIMARY KEY,csrf text,expires timestamptz);
          CREATE TABLE mcp_tokens(id uuid PRIMARY KEY,label text,token_hash text,note_ids uuid[],scopes text[],expires timestamptz,revoked boolean DEFAULT false);
        ''')
        nid=str(uuid.uuid4());tid=str(uuid.uuid4())
        c.execute('INSERT INTO notes(id,title,body) VALUES(%s,%s,%s)',(nid,'Legacy synthetic',body))
        c.execute("INSERT INTO sessions VALUES('synthetic-hash','synthetic-csrf',now()+interval '1 hour')")
        c.execute("INSERT INTO mcp_tokens VALUES(%s,'legacy','synthetic-hash',%s::uuid[],ARRAY['read'],now()+interval '1 day',false)",(tid,[nid]))
        migrate_workspaces(c)
        note=c.execute('SELECT * FROM notes').fetchone();token=c.execute('SELECT * FROM mcp_tokens').fetchone()
        check('migration_preserves_note_bytes_identity',str(note['id'])==nid and note['body'].encode()==body.encode() and str(note['workspace_id'])==DEFAULT)
        check('migration_private_owner_only',c.execute('SELECT count(*) AS n FROM workspace_members').fetchone()['n']==1 and c.execute("SELECT role FROM workspace_members WHERE user_id=%s",(OWNER,)).fetchone()['role']=='owner')
        check('migration_preserves_token_allowlist',list(map(str,token['note_ids']))==[nid] and token['scopes']==['read'] and str(token['issuer_id'])==OWNER)
        migrate_note_identity(c);c.execute('INSERT INTO schema_migrations VALUES(7)')
        duplicate=str(uuid.uuid4());c.execute('INSERT INTO notes(id,title,body) VALUES(%s,%s,%s)',(duplicate,'Legacy synthetic',body))
        before=c.execute('SELECT id,title,body,rev FROM notes ORDER BY id').fetchall()
        try:
            with c.transaction():rollback_note_identity(c)
            raise AssertionError('Duplicate identity rollback succeeded')
        except ValueError:check('identity_downgrade_refuses_duplicates',True)
        check('identity_refusal_unchanged_data',before==c.execute('SELECT id,title,body,rev FROM notes ORDER BY id').fetchall())
        c.execute('DELETE FROM notes WHERE id=%s',(duplicate,));rollback_note_identity(c)
        check('identity_downgrade_without_duplicates',c.execute('SELECT id,title,body,rev FROM notes').fetchone()==before[0] or c.execute('SELECT id,title,body,rev FROM notes').fetchone()==before[1])
        with c.transaction():
            c.execute('UPDATE notes SET restricted=true')
            try:
                with c.transaction():rollback_workspaces(c)
                raise AssertionError('Unsafe rollback succeeded')
            except ValueError:check('rollback_refuses_security_loss',True)
            check('workspace_refusal_unchanged_data',c.execute('SELECT restricted,body FROM notes').fetchone()=={'restricted':True,'body':body})
            c.execute('UPDATE notes SET restricted=false')
        extra=str(uuid.uuid4());c.execute('INSERT INTO workspaces VALUES(%s,%s)',(extra,'Adopted synthetic workspace'))
        before=c.execute('SELECT * FROM workspaces ORDER BY id').fetchall()
        try:
            with c.transaction():rollback_workspaces(c)
            raise AssertionError('Adopted workspace rollback succeeded')
        except ValueError:check('rollback_refuses_adopted_workspaces',True)
        check('adopted_refusal_unchanged_data',before==c.execute('SELECT * FROM workspaces ORDER BY id').fetchall())
        c.execute('DELETE FROM workspaces WHERE id=%s',(extra,))
        rollback_workspaces(c)
        check('rollback_preserves_markdown_and_tokens',c.execute('SELECT body FROM notes').fetchone()['body'].encode()==body.encode() and list(map(str,c.execute('SELECT note_ids FROM mcp_tokens').fetchone()['note_ids']))==[nid])
        migrate_workspaces(c)
        check('migration_reapply_private',c.execute('SELECT count(*) AS n FROM workspace_members').fetchone()['n']==1)
        c.execute('SET LOCAL search_path TO public')
        c.execute('DROP SCHEMA '+schema+' CASCADE')


migration_roundtrip()
check('jev_remains_default_off',not api(owner,'GET','/jev/settings')['enabled'])
pathlib.Path('/tmp/workspace-access-report.json').write_text(json.dumps({'checks':checks,'source_revision':os.getenv('SOURCE_REVISION'),'race_guarantee':'Revocations committed before final shared-lock/version boundary deny buffered output; revocation waits for ASGI sends already inside the boundary; delivered bytes cannot be recalled.'},indent=2))
print('Workspace access acceptance passed: '+str(len(checks))+' synthetic checks')
