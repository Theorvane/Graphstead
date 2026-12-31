"""Regression coverage for workspace permissions on disposable PostgreSQL only."""
import asyncio
import io
import os
import uuid
import zipfile
from unittest.mock import patch

from fastapi import HTTPException, Request
from fastapi.testclient import TestClient
from app import access
from app import (agent_api, auth_settings, collection_writes, collections_api, plugins_api,
                 properties_api, share_links, trash_api, workspace_api)
from app.domain import collection_rules as rules
from app.access import AccessScope
from app.domain.access import Principal
from app.workspace_migration import DEFAULT, OWNER
from test_knowledge_sql import _KnowledgeDatabaseFixture


class ReviewRegressions(_KnowledgeDatabaseFixture):
    def setUp(self):
        super().setUp()
        with patch.dict(os.environ, ORIGIN='https://example.invalid'):
            from app import main
        self.main = main
        self.routes = {r.name: r.endpoint for r in main.app.routes if hasattr(r, 'endpoint')}
        for mod in (main, workspace_api, agent_api, plugins_api, collection_writes, collections_api,
                    properties_api, share_links, auth_settings, trash_api):
            self.patches.enter_context(patch.object(mod, 'db', self.db))
        self.owner = {'scope': self.scope}
        self.uid = str(uuid.uuid4())
        self.other = {'scope': AccessScope(Principal(self.uid, DEFAULT))}
        with self.db() as c:
            c.execute("INSERT INTO app_users(id,username) VALUES(%s,'sample')", (self.uid,))

    def test_agent_membership_and_local_sources(self):
        with patch.object(agent_api, '_call_external_llm') as model:
            with self.assertRaises(HTTPException) as denied:
                self.routes['get_agent_settings'](self.other)
            self.assertEqual(denied.exception.status_code, 403)
            with self.assertRaises(HTTPException):
                asyncio.run(self.routes['run_agent']({'scope':'chat'}, self.other))
            model.assert_not_called()
        foreign = str(uuid.uuid4())
        wid = str(uuid.uuid4())
        with self.db() as c:
            c.execute("INSERT INTO workspaces VALUES(%s,'Other')", (wid,))
            c.execute("INSERT INTO notes(id,workspace_id,title,body) VALUES(%s,%s,'Shared','Sample')", (foreign,wid))
            c.execute("INSERT INTO note_shares(note_id,user_id,role,created_by) VALUES(%s,%s,'viewer',%s)",
                      (foreign,OWNER,OWNER))
            self.assertIn(foreign, self.scope.ids(c))
            self.assertNotIn(foreign, agent_api._local_ids(self.scope,c))
        with self.assertRaises(HTTPException):
            asyncio.run(self.routes['run_agent']({'note_id':foreign}, self.owner))
        with zipfile.ZipFile(io.BytesIO(self.main.export(self.owner).body)) as archive:
            self.assertEqual(archive.namelist(), ['Synthetic.md'])

    def test_protected_copy_and_owner_only_move(self):
        with self.db() as c:
            c.execute("INSERT INTO workspace_members VALUES(%s,%s,'editor')", (DEFAULT,self.uid))
            c.execute('UPDATE notes SET restricted=true WHERE id=%s', (self.nid,))
            c.execute("INSERT INTO note_grants VALUES(%s,'user',%s)", (self.nid,self.uid))
        copy = self.main.duplicate_note(self.nid, {}, self.owner)['id']
        with self.db() as c:
            self.assertTrue(c.execute('SELECT restricted FROM notes WHERE id=%s',(copy,)).fetchone()['restricted'])
            self.assertEqual(str(c.execute('SELECT subject_id FROM note_grants WHERE note_id=%s',(copy,)).fetchone()['subject_id']), self.uid)
        with self.assertRaises(HTTPException):
            self.routes['move_note'](copy, {'parent_id':None}, self.other)
        with self.assertRaises(ValueError):
            self.routes['set_member'](OWNER, {'role':'viewer'}, self.owner)
        self.assertNotIn('add_member_by_username', self.routes)

    def test_workspace_rename_is_owner_only_and_active_workspace_scoped(self):
        wid = str(uuid.uuid4())
        with self.db() as c:
            c.execute("INSERT INTO workspaces VALUES(%s,'Other')", (wid,))
            c.execute("INSERT INTO workspace_members VALUES(%s,%s,'owner')", (wid,self.uid))
            c.execute("INSERT INTO workspace_members VALUES(%s,%s,'editor')", (DEFAULT,self.uid))
        rename = self.routes['rename_workspace']
        self.assertEqual(rename(DEFAULT, {'name': '  Renamed  '}, self.owner), {'id': DEFAULT, 'name': 'Renamed'})
        for bad in ({}, {'name': '   '}, {'name': 'x' * 101}, {'name': 'bad\0name'}):
            with self.assertRaises(ValueError):
                rename(DEFAULT, bad, self.owner)
        with self.assertRaises(HTTPException) as editor:
            rename(DEFAULT, {'name': 'Editor rename'}, self.other)
        self.assertEqual(editor.exception.status_code, 403)
        # Owning another workspace never authorizes renaming it through a different active workspace.
        with self.assertRaises(HTTPException) as foreign:
            rename(wid, {'name': 'Cross rename'}, self.other)
        self.assertEqual(foreign.exception.status_code, 404)
        with self.assertRaises(HTTPException):
            rename(wid, {'name': 'Cross rename'}, self.owner)
        with self.db() as c:
            names = {str(r['id']): r['name'] for r in c.execute('SELECT id,name FROM workspaces')}
        self.assertEqual(names, {DEFAULT: 'Renamed', wid: 'Other'})
        own = {'scope': AccessScope(Principal(self.uid, wid))}
        self.assertEqual(rename(wid, {'name': 'Mine'}, own)['name'], 'Mine')

    def test_trash_listing_and_restore_never_widen_access(self):
        from app import read_service, store
        trash, restore = self.routes['trash'], self.routes['restore']
        child = store.save('Child page', 'Body [[Synthetic]]', scope=self.scope, parent_id=self.nid)
        with self.db() as c:
            c.execute("INSERT INTO workspace_members VALUES(%s,%s,'editor')", (DEFAULT, self.uid))
            for mode in ('public_read', 'invite'):
                c.execute("""INSERT INTO share_links(id,token,scope_type,workspace_id,note_id,access_mode,role,created_by)
                             VALUES(%s,%s,'note',%s,%s,%s,'viewer',%s)""",
                          (uuid.uuid4(), uuid.uuid4().hex, DEFAULT, child, mode, OWNER))
            c.execute("INSERT INTO note_shares(note_id,user_id,role,created_by) VALUES(%s,%s,'editor',%s)",
                      (child, self.uid, OWNER))
            token = workspace_api.issue_token(c, self.scope, {'note_ids': [child, self.nid]})
        # Editors may soft-delete; actor/date are recorded and links are revoked atomically.
        self.main.delete(child, {'rev': 1}, self.other)
        with self.db() as c:
            row = c.execute('SELECT deleted,deleted_at,deleted_by,rev FROM notes WHERE id=%s', (child,)).fetchone()
            self.assertTrue(row['deleted'] and row['deleted_at'] is not None)
            self.assertEqual((str(row['deleted_by']), row['rev']), (self.uid, 2))
            self.assertEqual(c.execute('SELECT count(*) AS n FROM share_links WHERE note_id=%s AND NOT revoked',
                                       (child,)).fetchone()['n'], 0)
        self.assertNotIn(child, self.scope.ids())
        self.assertNotIn(child, [str(n['id']) for n in self.main.notes(self.owner)])
        self.assertNotIn(child, [str(n['id']) for n in read_service.search_notes('Child', 'keyword', self.scope)])
        self.assertNotIn(child, [str(b['id']) for b in read_service.backlinks(self.nid, self.scope)])
        self.assertNotIn(child, [n['id'] for n in read_service.graph_data(self.scope)['nodes']])
        from app import mcp_surface
        from types import SimpleNamespace
        ctx = SimpleNamespace(request_context=SimpleNamespace(request=SimpleNamespace(
            headers={'authorization': 'Bearer ' + token['token']})))
        with patch.object(mcp_surface, 'db', self.db):
            self.assertEqual([n['id'] for n in mcp_surface.list_notes(ctx).structuredContent['data']], [self.nid])
            with self.assertRaises(HTTPException) as hidden:
                mcp_surface.read(child, ctx)
            self.assertEqual(hidden.exception.status_code, 404)
        # Workspace owners only.
        for call in (lambda: trash(q='', limit=50, offset=0, row=self.other),
                     lambda: restore(child, {'expected_rev': 2}, self.other)):
            with self.assertRaises(HTTPException) as denied:
                call()
            self.assertEqual(denied.exception.status_code, 403)
        items = trash(q='', limit=50, offset=0, row=self.owner)['items']
        self.assertEqual([str(i['id']) for i in items], [child])
        self.assertEqual((items[0]['deleted_by_name'], items[0]['parent_title'], items[0]['parent_deleted']),
                         ('sample', 'Synthetic', False))
        self.assertNotIn('object_key', items[0])
        self.assertEqual(len(trash(q='CHILD', limit=50, offset=0, row=self.owner)['items']), 1)
        self.assertEqual(trash(q='%', limit=50, offset=0, row=self.owner)['items'], [])
        with self.assertRaises(ValueError):
            trash(q='x' * 201, limit=50, offset=0, row=self.owner)
        # Owning another workspace never reaches this workspace's trash.
        wid = str(uuid.uuid4())
        with self.db() as c:
            c.execute("INSERT INTO workspaces VALUES(%s,'Other')", (wid,))
            c.execute("INSERT INTO workspace_members VALUES(%s,%s,'owner')", (wid, self.uid))
        foreign = {'scope': AccessScope(Principal(self.uid, wid))}
        self.assertEqual(trash(q='', limit=50, offset=0, row=foreign)['items'], [])
        with self.assertRaises(HTTPException) as missing:
            restore(child, {'expected_rev': 2}, foreign)
        self.assertEqual(missing.exception.status_code, 404)
        for body in ({}, {'expected_rev': '2'}, {'expected_rev': 2, 'restore_to_root': 'yes'}):
            with self.assertRaises(ValueError):
                restore(child, body, self.owner)
        with self.assertRaises(HTTPException) as stale:
            restore(child, {'expected_rev': 1}, self.owner)
        self.assertEqual((stale.exception.status_code, stale.exception.detail), (409, 'trash_stale'))
        twin = store.save('Child page', 'Active twin', scope=self.scope)
        with self.assertRaises(HTTPException) as clash:
            restore(child, {'expected_rev': 2}, self.owner)
        self.assertEqual((clash.exception.status_code, clash.exception.detail), (409, 'trash_title_conflict'))
        store.save('Renamed twin', 'Active twin', twin, 1, scope=self.scope)
        result = restore(child, {'expected_rev': 2}, self.owner)
        self.assertTrue(result['restricted'])
        self.assertNotIn(child, self.other['scope'].ids())
        self.assertEqual((result['rev'], result['moved_to_root']), (3, False))
        with self.db() as c:
            row = c.execute('SELECT deleted,deleted_at,deleted_by,parent_id FROM notes WHERE id=%s', (child,)).fetchone()
            self.assertEqual((row['deleted'], row['deleted_at'], row['deleted_by'], str(row['parent_id'])),
                             (False, None, None, self.nid))
            keys = [r['object_key'] for r in c.execute(
                'SELECT object_key FROM versions WHERE note_id=%s AND rev IN (2,3) ORDER BY rev', (child,))]
            self.assertEqual(len(set(keys)), 1)
            self.assertEqual(c.execute('SELECT wanted FROM jobs WHERE note_id=%s', (child,)).fetchone()['wanted'], 3)
            # Restore never re-publishes previously issued public or invite links.
            self.assertEqual(c.execute('SELECT count(*) AS n FROM share_links WHERE note_id=%s AND NOT revoked',
                                       (child,)).fetchone()['n'], 0)
        self.assertIn(child, self.scope.ids())
        with self.assertRaises(HTTPException) as twice:
            restore(child, {'expected_rev': 3}, self.owner)
        self.assertEqual(twice.exception.detail, 'trash_not_deleted')
        # A deleted restricted parent must not leak its child at the root.
        store.save('Child page renamed', 'Body', child, 3, scope=self.scope)
        with self.db() as c:
            c.execute('UPDATE notes SET restricted=true WHERE id IN (%s,%s)', (self.nid, child))
            c.execute("INSERT INTO note_grants VALUES(%s,'user',%s)", (child, self.uid))
        self.assertNotIn(child, self.other['scope'].ids())
        self.main.delete(child, {'rev': 4}, self.owner)
        self.main.delete(self.nid, {'rev': 1}, self.owner)
        listed = {str(i['id']): i for i in trash(q='', limit=50, offset=0, row=self.owner)['items']}
        self.assertTrue(listed[child]['parent_deleted'])
        with self.assertRaises(HTTPException) as orphan:
            restore(child, {'expected_rev': 5}, self.owner)
        self.assertEqual(orphan.exception.detail, 'trash_parent_deleted')
        moved = restore(child, {'expected_rev': 5, 'restore_to_root': True}, self.owner)
        self.assertEqual((moved['parent_id'], moved['restricted'], moved['moved_to_root']), (None, True, True))
        with self.db() as c:
            self.assertIsNone(c.execute('SELECT 1 FROM note_grants WHERE note_id=%s', (child,)).fetchone())
        self.assertNotIn(child, self.other['scope'].ids())
        self.assertIn(child, self.scope.ids())
        self.assertIn(twin, self.scope.ids())

    def test_trash_legacy_links_and_collaboration(self):
        from app import store
        child = store.save('Child', 'Synthetic', scope=self.scope, parent_id=self.nid)
        public = uuid.uuid4().hex
        with self.db() as c:
            c.execute("""INSERT INTO share_links(id,token,scope_type,workspace_id,access_mode,role,created_by)
                         VALUES(gen_random_uuid(),%s,'workspace',%s,'public_read','viewer',%s)""",
                      (public, DEFAULT, OWNER))
            for nid in (child, self.nid):
                c.execute("""INSERT INTO share_links(id,token,scope_type,workspace_id,note_id,access_mode,role,created_by)
                             VALUES(gen_random_uuid(),%s,'note',%s,%s,'public_read','viewer',%s)""",
                          (uuid.uuid4().hex, DEFAULT, nid, OWNER))
        inspect = self.routes['inspect_public_share']
        self.assertEqual(len(inspect(public)['notes']), 2)
        store.save('Synthetic', 'Legacy', self.nid, 1, deleted=True, scope=self.scope)
        item = self.routes['trash'](row=self.owner)['items'][0]
        self.assertIsNone(item['deleted_at'])
        self.assertIsNone(item['deleted_by_name'])
        self.routes['restore'](self.nid, {'expected_rev': 2}, self.owner)
        self.assertEqual(inspect(public)['notes'], [])
        with self.db() as c:
            self.assertIsNone(c.execute('SELECT 1 FROM share_links WHERE note_id IS NOT NULL AND NOT revoked').fetchone())
        self.main.delete(child, {'rev': 1}, self.owner)
        with self.db() as c:
            c.execute("""INSERT INTO collaboration_documents(note_id,workspace_id,epoch,seed_rev,checkpoint,
                         checkpoint_hash,materialized_rev) VALUES(%s,%s,gen_random_uuid(),2,'','fixture',2)""",
                      (child, DEFAULT))
        with self.assertRaises(HTTPException) as blocked:
            self.routes['restore'](child, {'expected_rev': 2}, self.owner)
        self.assertEqual((blocked.exception.status_code, blocked.exception.detail), (409, 'trash_collaboration'))
        self.assertTrue(self.routes['trash'](row=self.owner)['items'][0]['collaborative'])

    def test_database_pages_and_property_revision(self):
        did = str(uuid.uuid4())
        n501, n502 = str(uuid.uuid4()), str(uuid.uuid4())
        with self.db() as c:
            c.execute("INSERT INTO notes(id,workspace_id,title,body) VALUES(%s,%s,'Row 501','a'),(%s,%s,'Row 502','b')",
                      (n501, DEFAULT, n502, DEFAULT))
            c.execute("INSERT INTO collections(id,workspace_id,name) VALUES(%s,%s,'Test')",(did,DEFAULT))
            c.execute("""INSERT INTO collection_items(id,collection_id,workspace_id,position,title,note_id)
                         SELECT gen_random_uuid(),%s,%s,i,'Row ' || i,
                           CASE WHEN i=501 THEN %s::uuid WHEN i=502 THEN %s::uuid ELSE NULL END
                         FROM generate_series(1,502) i""",(did,DEFAULT,n501,n502))
        # Detail returns only the collection envelope; paged query returns the 502 items.
        detail = self.routes['get_collection'](did, self.owner)
        self.assertEqual((detail['collection']['item_count'], detail['collection']['document_count']), (502, 2))
        page = self.routes['query_collection'](
            did, {'page': 251, 'limit': 2, 'expected_collection_rev': 1, 'expected_content_rev': 1}, self.owner)
        self.assertEqual(page['item_count'], 502)
        self.assertEqual(page['document_count'], 2)
        self.assertEqual([r['title'] for r in page['items']], ['Row 501', 'Row 502'])
        linked_ids = [r['note_id'] for r in page['items']]
        self.assertEqual(linked_ids, [n501, n502])
        self.assertEqual(len(set(linked_ids)), 2)
        self.assertEqual([r['position'] for r in page['items']], [500, 501])
        with self.assertRaises(HTTPException):
            self.routes['open_document'](did, page['items'][0]['id'],
                {'expected_item_rev': 1, 'expected_collection_rev': 1}, self.other)
        with self.assertRaises(ValueError):
            self.routes['create_item'](did, {'title': 'bad\0title', 'expected_collection_rev': 1}, self.owner)
        patch_data = {'properties': [{'name': 'Text', 'type': 'text', 'id': 'text'}],
                      'expected_properties': [], 'expected_collection_rev': 1,
                      'expected_content_rev': 1}
        self.routes['update_collection'](did, patch_data, self.owner)
        stale = {'properties': [{'name': 'Text', 'type': 'text', 'id': 'text'}],
                 'expected_properties': [], 'expected_collection_rev': 2,
                 'expected_content_rev': 1}
        with self.assertRaises(HTTPException) as conflict:
            self.routes['update_collection'](did, stale, self.owner)
        self.assertEqual(conflict.exception.status_code, 409)
        stale_rev = {'name': 'Renamed', 'expected_collection_rev': 1}
        with self.assertRaises(HTTPException) as conflict_rev:
            self.routes['update_collection'](did, stale_rev, self.owner)
        self.assertEqual(conflict_rev.exception.status_code, 409)

    def test_signup_plugins_and_single_page_link(self):
        self.assertTrue(plugins_api._workspace_plugins(self.scope))
        token = uuid.uuid4().hex
        with self.db() as c:
            self.assertFalse(auth_settings.signup_enabled(c))
            c.execute('DELETE FROM workspace_plugins')
            c.execute("""INSERT INTO notes(id,title,body,parent_id) VALUES(%s,'Child','Sample',%s)""",(self.uid,self.nid))
            c.execute("""INSERT INTO share_links(id,token,scope_type,workspace_id,note_id,access_mode,role,created_by)
                         VALUES(%s,%s,'note',%s,%s,'public_read','viewer',%s)""",(uuid.uuid4(),token,DEFAULT,self.uid,OWNER))
        self.assertEqual(plugins_api._workspace_plugins(self.scope), [])
        self.assertEqual(self.routes['inspect_public_share'](token)['note']['title'],'Child')
        with self.db() as c:
            c.execute('UPDATE notes SET deleted=true WHERE id=%s',(self.nid,))
        with self.assertRaises(HTTPException):
            self.routes['inspect_public_share'](token)

    def test_paid_result_rechecks_only_required_access(self):
        with self.db() as c:
            c.execute("INSERT INTO workspace_members VALUES(%s,%s,'viewer')",(DEFAULT,self.uid))
            c.execute("INSERT INTO notes(id,title,body) VALUES(%s,'Other','Example')",(self.uid,))
            agent_api._check_sources(self.other['scope'],c,{self.nid},False)
            c.execute('UPDATE notes SET restricted=true WHERE id=%s',(self.nid,))
            with self.assertRaises(HTTPException):
                agent_api._check_sources(self.other['scope'],c,{self.nid},False)

    def test_response_gate_allows_unrelated_write_but_rechecks_membership(self):
        with self.db() as c:
            c.execute("INSERT INTO workspace_members VALUES(%s,%s,'viewer')", (DEFAULT,self.uid))
            pid = c.execute(
                "INSERT INTO user_agent_providers(user_id,kind,name,base_url) "
                "VALUES(%s,'custom','Custom 1','https://example.invalid') RETURNING provider_id",
                (self.uid,),
            ).fetchone()['provider_id']
            c.execute(
                "INSERT INTO user_agent_settings(user_id,base_url,model,provider_id) "
                "VALUES(%s,'https://example.invalid','sample',%s)",
                (self.uid, pid),
            )

        def user(request: Request):
            return {'scope': AccessScope(Principal(self.uid,DEFAULT),state=request.scope['state'])}

        def answer(*args, **_kwargs):
            with self.db() as c:
                c.execute("INSERT INTO notes(id,title,body) VALUES(%s,'Unrelated','Sample')",(uuid.uuid4(),))
            return 'Reply'

        def leave(*args, **_kwargs):
            with self.db() as c:
                c.execute('DELETE FROM workspace_members WHERE workspace_id=%s AND user_id=%s',(DEFAULT,self.uid))
            return 'Discard'

        app = self.main.app
        with patch.dict(app.dependency_overrides,{self.main.write_guard:user}), \
                patch.object(access,'db',lambda:self.db().connection), \
                patch.object(agent_api,'_discover_catalog',return_value=[dict(id='sample',efforts=[])]), patch.object(agent_api,'_call_external_llm') as model:
            client=TestClient(app,base_url=self.main.ORIGIN)
            self.addCleanup(client.close)
            with self.db() as c:
                revision = str(c.execute('SELECT config_id FROM user_agent_settings WHERE user_id=%s',(self.uid,)).fetchone()['config_id'])
            payload={'scope':'note','note_id':self.nid,'draft_body':'x'*7000,'action':'improve',
                     'engine':'llm','expected_config_id':revision,'model':'sample','reasoning_effort':None}
            model.side_effect=answer
            reply=client.post('/api/agent/run',json=payload)
            self.assertEqual(reply.status_code,200)
            self.assertTrue(reply.json()['source_truncated'])
            self.assertFalse(reply.json()['replace_allowed'])
            self.assertEqual(reply.json()['answer'],'Reply')
            model.side_effect=None
            model.return_value=agent_api.UnconfirmedText('Unconfirmed')
            payload['draft_body']='short'
            result=client.post('/api/agent/run',json=payload).json()
            self.assertEqual(result['answer'],'Unconfirmed')
            self.assertFalse(result['replace_allowed'])
            model.return_value='Complete'
            self.assertTrue(client.post('/api/agent/run',json=payload).json()['replace_allowed'])
            model.side_effect=leave
            denied=client.post('/api/agent/run',json=payload)
            self.assertEqual(denied.status_code,403)
            self.assertNotIn('Discard',denied.text)

    def test_parallel_model_calls_are_bounded_per_user(self):
        with patch.object(agent_api,'_ACTIVE',{str(OWNER)}):
            with self.assertRaises(HTTPException) as rejected:
                asyncio.run(self.routes['run_agent']({'scope':'chat'},self.owner))
            self.assertEqual(rejected.exception.status_code,429)

    def check_old_invitation(self, page, remove):
        def invite(reset=False):
            body = {'role':'editor', 'access_mode':'invite', 'reset':reset}
            if page:
                return self.routes['create_note_share_link'](self.nid,body,self.owner)['token']
            return self.routes['create_workspace_share_link'](body,self.owner)['token']

        accept = self.routes['accept_share_invite']
        token = invite()
        self.assertEqual(accept(token,self.other)['role'],'editor')
        if not page:
            self.routes['set_member'](self.uid,{'role':None if remove else 'viewer'},self.owner)
        elif remove:
            self.routes['note_share_delete'](self.nid,self.uid,self.owner)
        else:
            self.routes['update_note_share'](self.nid,self.uid,{'role':'viewer'},self.owner)
        with self.assertRaises(HTTPException) as denied:
            accept(token,self.other)
        self.assertEqual(denied.exception.status_code,403)
        with self.db() as c:
            if page:
                current=c.execute('SELECT role FROM note_shares WHERE note_id=%s AND user_id=%s',
                                  (self.nid,self.uid)).fetchone()
            else:
                current=c.execute('SELECT role FROM workspace_members WHERE workspace_id=%s AND user_id=%s',
                                  (DEFAULT,self.uid)).fetchone()
            self.assertEqual(current,None if remove else {'role':'viewer'})
            recipient=str(uuid.uuid4())
            c.execute("INSERT INTO app_users(id,username) VALUES(%s,'recipient')",(recipient,))
        self.assertEqual(accept(token,{'scope':AccessScope(Principal(recipient,DEFAULT))})['role'],'editor')
        self.assertEqual(accept(invite(reset=True),self.other)['role'],'editor')

    def test_workspace_removal_blocks_prior_invite(self):
        self.check_old_invitation(False, True)

    def test_workspace_demotion_blocks_prior_invite(self):
        self.check_old_invitation(False, False)

    def test_page_removal_blocks_prior_invite(self):
        self.check_old_invitation(True, True)

    def test_page_demotion_blocks_prior_invite(self):
        self.check_old_invitation(True, False)

    def test_invalid_text_rejected_before_writes(self):
        for obj in [{'icon':'x\0'}, {'values':{'property':['a\0']}}, {'name':'a\0'}, {'description':'b\0'}]:
            with self.assertRaises(ValueError):
                rules.reject_nul(obj)
        with self.assertRaises(ValueError):
            workspace_api.name('name\0')
        with self.assertRaises(ValueError):
            self.main.save('Test','bad\0',scope=self.scope)

    def test_user_cleanup_with_live_page_invitation(self):
        link = self.routes['create_note_share_link'](self.nid,{'role':'editor','access_mode':'invite'},self.owner)
        self.routes['accept_share_invite'](link['token'],self.other)
        with self.db() as c:
            c.execute('DELETE FROM app_users WHERE id=%s',(self.uid,))
            self.assertIsNone(c.execute('SELECT 1 FROM blocked_invite_recipients WHERE user_id=%s',(self.uid,)).fetchone())
