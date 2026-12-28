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
from app import agent_api, auth_settings, databases_api, plugins_api, share_links, workspace_api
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
        for mod in (main, workspace_api, agent_api, plugins_api, databases_api, share_links, auth_settings):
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

    def test_database_pages_and_property_revision(self):
        did = str(uuid.uuid4())
        with self.db() as c:
            c.execute("INSERT INTO workspace_databases(id,workspace_id,name) VALUES(%s,%s,'Test')",(did,DEFAULT))
            c.execute("""INSERT INTO database_rows(id,database_id,workspace_id,position,title,note_id)
                         SELECT gen_random_uuid(),%s,%s,i,'Row ' || i,%s FROM generate_series(1,501) i""",(did,DEFAULT,self.nid))
        page = self.routes['get_database'](did,2,self.owner)
        self.assertEqual(page['database']['row_count'],501)
        self.assertEqual([r['title'] for r in page['rows']], ['Row 501'])
        with self.assertRaises(HTTPException):
            self.routes['open_or_create_row_page'](did,page['rows'][0]['id'],self.other)
        with self.assertRaises(ValueError):
            self.routes['create_row'](did,{'title':'bad\0title'},self.owner)
        patch_data = {'properties':[{'name':'Text','type':'text','id':'text'}], 'expected_properties':[]}
        self.routes['update_database'](did,patch_data,self.owner)
        with self.assertRaises(HTTPException) as conflict:
            self.routes['update_database'](did,patch_data,self.owner)
        self.assertEqual(conflict.exception.status_code,409)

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
            c.execute("INSERT INTO workspace_agent_settings(workspace_id,enabled,base_url,model) VALUES(%s,true,'https://example.invalid','sample')", (DEFAULT,))

        def user(request: Request):
            return {'scope': AccessScope(Principal(self.uid,DEFAULT),state=request.scope['state'])}

        def answer(*args):
            with self.db() as c:
                c.execute("INSERT INTO notes(id,title,body) VALUES(%s,'Unrelated','Sample')",(uuid.uuid4(),))
            return 'Reply'

        def leave(*args):
            with self.db() as c:
                c.execute('DELETE FROM workspace_members WHERE workspace_id=%s AND user_id=%s',(DEFAULT,self.uid))
            return 'Discard'

        app = self.main.app
        with patch.dict(app.dependency_overrides,{self.main.write_guard:user}), \
                patch.object(access,'db',lambda:self.db().connection), \
                patch.object(agent_api,'_call_external_llm') as model:
            client=TestClient(app,base_url=self.main.ORIGIN)
            self.addCleanup(client.close)
            payload={'scope':'note','note_id':self.nid,'draft_body':'x'*7000,'action':'improve'}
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
                databases_api.reject_nul(obj)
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
