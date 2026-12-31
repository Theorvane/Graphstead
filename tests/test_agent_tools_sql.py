"""Tool authorization using the disposable PostgreSQL fixture."""
import asyncio
import os
import time
import unittest
from unittest.mock import patch
from uuid import uuid4

from cryptography.fernet import Fernet
from fastapi import FastAPI, HTTPException

from app import agent_api as agent, workspace_api
from app.access import AccessScope
from app.domain.access import Principal
import json
from app import agent_tools as tools, access
from fastapi import Request
from fastapi.testclient import TestClient
from app.workspace_migration import DEFAULT, OWNER
from test_knowledge_sql import _KnowledgeDatabaseFixture


class ToolSQL(_KnowledgeDatabaseFixture):
    def setUp(self):
        super().setUp()
        for module in (agent, workspace_api, tools):
            self.patches.enter_context(patch.object(module, 'db', self.db))
        self.patches.enter_context(patch.dict(os.environ, AGENT_ENCRYPTION_KEY=Fernet.generate_key().decode()))
        app = FastAPI()
        agent.register_agent_api(app, lambda: None, lambda: None)
        self.routes = {r.name:r.endpoint for r in app.routes}
        self.uid, self.wid = str(uuid4()), str(uuid4())
        self.viewer = AccessScope(Principal(self.uid, DEFAULT))
        self.editor = AccessScope(Principal(self.uid, self.wid))
        with self.db() as c:
            c.execute("INSERT INTO app_users(id,username) VALUES(%s,'reader')", (self.uid,))
            c.execute("INSERT INTO workspaces VALUES(%s,'other')", (self.wid,))
            c.execute("INSERT INTO workspace_members VALUES(%s,%s,'viewer'),(%s,%s,'editor')",
                      (DEFAULT,self.uid,self.wid,self.uid))
        self.catalog = self.patches.enter_context(patch.object(agent, '_discover_catalog',
            return_value=[dict(id=i,label=i,default_effort=None,efforts=[]) for i in ('one','two')]))

        self.other = str(uuid4())
        with self.db() as c:
            pid = c.execute(
                "INSERT INTO user_agent_providers(user_id,kind,name,base_url) "
                "VALUES(%s,'custom','Custom 1','https://example.invalid') RETURNING provider_id",
                (self.uid,),
            ).fetchone()['provider_id']
            c.execute(
                "INSERT INTO user_agent_settings(user_id,base_url,model,provider_id) "
                "VALUES(%s,'https://example.invalid','one',%s)",
                (self.uid, pid),
            )
            c.execute("INSERT INTO notes(id,title,body) VALUES(%s,'OffGraph','- [ ] Work')",(self.other,))
            c.execute("INSERT INTO collections(id,workspace_id,name) VALUES(%s,%s,'Here'),(%s,%s,'Elsewhere')",
                      (uuid4(),DEFAULT,uuid4(),self.wid))

    def ctx(self,scope,mode='workspace'):
        with self.db() as c:
            ids=agent._local_ids(scope,c)
        return tools.ToolContext(scope=scope,scope_mode=mode,lang='en',desktop=False,
            expected_cfg_id=None,local_ids_fn=agent._local_ids,check_sources_fn=agent._check_sources,
            initial_allowed_ids=ids,active_note_id=self.nid,graph_seed_id=self.nid,graph_frozen_ids={self.nid})

    def invoke(self,ctx,name,**kw):
        return json.loads(ctx.execute(name,json.dumps(kw)))

    def ask(self,prompt='문서 뭐 있어',**kw):
        return asyncio.run(self.routes['run_agent'](dict(prompt=prompt,**kw),{'scope':self.viewer}))

    def call(self,name='get_workspace_info',**kw):
        return dict(tool_calls=[dict(name=name,arguments=json.dumps(kw),call_id='abc')],
                    assistant_message={'role':'assistant'})

    def test_tools(self):
        for scope,role,db in [(self.viewer,'viewer','Here'),(self.scope,'owner','Here'),(self.editor,'editor','Elsewhere')]:
            ctx=self.ctx(scope)
            info=self.invoke(ctx,'get_workspace_info')
            self.assertEqual(info['role'],role)
            self.assertEqual(info['collection_count'],1)
            self.assertEqual([d['name'] for d in self.invoke(ctx,'list_collections')['collections']],[db])
        ctx=self.ctx(self.viewer)
        notes=self.invoke(ctx,'list_notes',query=None,limit=None)
        self.assertTrue(notes['metadata_only'])
        self.assertTrue(all('body' not in n for n in notes['notes']))
        for _ in range(2):
            n=self.invoke(ctx,'read_note',note_id=self.nid)
            self.assertIn('beta',n['body'])
            self.assertEqual(n['citation'],'[1]')
        self.assertEqual(len(ctx.citations),1)
        self.assertIn('Work',str(self.invoke(ctx,'extract_tasks',note_id=self.other)['tasks']))
        self.assertTrue(self.invoke(ctx,'search_notes',query='beta',mode='keyword')['hits'])
        for name,key in [('get_graph_neighbors','edges'),('get_backlinks','backlinks')]:
            self.assertIn(key,self.invoke(ctx,name,note_id=self.nid))
        self.assertEqual(ctx.sources,{self.nid,self.other})

    def test_redaction(self):
        with self.db() as c:
            c.execute('UPDATE notes SET restricted=true WHERE id=%s',(self.other,))
            c.execute('INSERT INTO notes(id,title,body,deleted) VALUES(%s,\'Deleted\',\'x\',true)',(uuid4(),))
            c.execute("INSERT INTO note_shares(note_id,user_id,role,created_by) VALUES(%s,%s,'viewer',%s)",
                      (self.nid,self.uid,OWNER))
            self.assertIn(self.nid,self.editor.ids(c))
        self.assertIn('error',self.invoke(self.ctx(self.editor),'read_note',note_id=self.nid))
        ctx=self.ctx(self.viewer)
        self.assertIn('error',self.invoke(ctx,'read_note',note_id=self.other))
        self.assertEqual(len(self.invoke(ctx,'list_notes',query=None,limit=50)['notes']),1)
        with self.db() as c:
            c.execute("UPDATE notes SET restricted=false,deleted=true WHERE id=%s",(self.other,))
            c.execute("UPDATE notes SET parent_id=%s WHERE id=%s",(self.other,self.nid))
        self.assertIsNone(self.invoke(self.ctx(self.scope),'list_notes',query=None,limit=50)['notes'][0]['parent_id'])

    def test_scopes(self):
        for mode in ('note','graph'):
            ctx=self.ctx(self.viewer,mode)
            self.assertIn('error',self.invoke(ctx,'read_note',note_id=self.other))
            self.assertIn('error',self.invoke(ctx,'list_collections'))
            self.assertIn('beta',self.invoke(ctx,'read_note',note_id=self.nid)['body'])

    def test_natural(self):
        for q,name,args in [('문서 뭐 있어','list_notes',dict(query=None,limit=None)),
                            ('현재 워크스페이스 이름','get_workspace_info',{}),
                            ('할 일 뭐야?','extract_tasks',dict(note_id=None))]:
            with patch.object(agent,'_completion_turn',side_effect=[self.call(name,**args),dict(text='ok')]) as model:
                res=self.ask(q)
                self.assertEqual(res['answer'],'ok')
                self.assertFalse(res['replace_allowed'])
                self.assertIn(name,[s['tool'] for s in res['steps'] if s['status']=='done'])
                self.assertEqual(model.call_count,2)

    def test_changed_mid_loop(self):
        for code,sql in [(409,'UPDATE user_agent_settings SET config_id=gen_random_uuid() WHERE user_id=%s'),
                         (403,'DELETE FROM workspace_members WHERE user_id=%s')]:
            async def revoke(*args,**kwargs):
                with self.db() as c:
                    c.execute(sql,(self.uid,))
                return self.call()
            with patch.object(agent,'_completion_turn',side_effect=revoke), patch.object(agent,'_call_external_llm') as plain:
                with self.assertRaises(HTTPException) as err:
                    self.ask()
                self.assertEqual(err.exception.status_code,code)
                plain.assert_not_called()

    def test_policy_boundary(self):
        with patch.dict(os.environ,ORIGIN='https://example.invalid'):
            from app import main
        def user(request:Request):
            return {'scope':AccessScope(Principal(self.uid,DEFAULT),state=request.scope['state'])}
        def response(*args,**kw):
            if model.call_count==1:
                return self.call('list_notes',query=None,limit=None)
            with self.db() as c:
                c.execute("UPDATE notes SET restricted=true WHERE id=%s",(self.other,))
            return {'text':'must discard'}
        with patch.dict(main.app.dependency_overrides,{main.write_guard:user}), patch.object(main,'db',self.db), \
                patch.object(access,'db',lambda:self.db().connection), patch.object(agent,'_completion_turn',side_effect=response) as model:
            client=TestClient(main.app,base_url=main.ORIGIN)
            self.addCleanup(client.close)
            r=client.post('/api/agent/run',json=dict(prompt='list notes'))
            self.assertEqual(model.call_count,2)
            self.assertIn(r.status_code,(403,409))
            self.assertNotIn('must discard',r.text)

    def test_chat(self):
        with patch.object(agent,'_completion_turn') as turn, patch.object(agent,'_local_ids') as ids, \
                patch.object(agent,'_call_external_llm',return_value='hi') as plain:
            self.assertEqual(self.ask('ㅎㅇ',scope='chat',note_id=self.nid,draft_body='Secret')['answer'],'hi')
            self.assertNotIn('Secret',str(plain.call_args))
            turn.assert_not_called()
            ids.assert_not_called()

    def test_no_selection(self):
        with self.db() as c:
            c.execute('UPDATE user_agent_settings SET model=NULL')
        with patch.object(agent,'_completion_turn') as turn, patch.object(agent,'_call_external_llm') as plain:
            self.ask()
            turn.assert_not_called()
            plain.assert_not_called()

    def test_fallback_graph(self):
        with patch.object(agent,'_completion_turn',side_effect=agent.ToolUnsupported('tools_unsupported')), \
                patch.object(agent.read_service,'search_notes',return_value=[]) as search, \
                patch.object(agent,'_call_external_llm',return_value='ok') as plain:
            self.assertEqual(self.ask(scope='graph',note_id=self.nid)['answer'],'ok')
            self.assertNotIn('OffGraph',plain.call_args.args[2])
            self.assertNotIn(self.other,search.call_args.args[2])

    def test_chat_skips_note_sql(self):
        from test_knowledge_sql import SQLFixture
        execute = SQLFixture.execute
        reads = []
        def record(conn, sql, args=None):
            if 'from notes' in sql.lower():
                reads.append(sql)
            return execute(conn,sql,args)
        with patch.object(SQLFixture,'execute',record), patch.object(agent,'_call_external_llm',return_value='hi'):
            self.ask('ㅎㅇ',scope='chat')
        self.assertEqual(reads,[])

    def test_preflight_before_graph_seed(self):
        with patch.object(tools,'MAX_GRAPH_NOTES',1), patch.object(agent.read_service,'graph_data',return_value={'edges':[]}) as graph, \
                patch.object(agent,'_completion_turn',return_value={'text':'ok'}):
            self.ask(scope='graph',note_id=self.nid)
            graph.assert_not_called()

    def test_removed_neighbor(self):
        with self.db() as c:
            c.execute("UPDATE notes SET body='[[OffGraph]]' WHERE id=%s",(self.nid,))
        ctx=self.ctx(self.viewer,'graph')
        ctx.graph_frozen_ids.add(self.other)
        self.assertIn('body',self.invoke(ctx,'read_note',note_id=self.other))
        with self.db() as c:
            c.execute("UPDATE notes SET body='No links' WHERE id=%s",(self.nid,))
        try:
            result=self.invoke(ctx,'read_note',note_id=self.other)
        except HTTPException as exc:
            self.assertIn(exc.status_code,(403,409))
        else:
            self.assertNotIn('body',result)


    def test_local_tree_bounds(self):
        from app import agent_actions
        with self.db() as c:
            def note(title, parent=None, restricted=False, deleted=False, workspace_id=DEFAULT, body=''):
                nid = str(uuid4())
                c.execute(
                    """INSERT INTO notes(id,workspace_id,title,body,parent_id,restricted,deleted)
                       VALUES(%s,%s,%s,%s,%s,%s,%s)""",
                    (nid, workspace_id, title, body, parent, restricted, deleted),
                )
                return nid
            root_a = note('Alpha')
            root_b = note('Beta')
            child_a = note('Child', root_a)
            child_b = note('Child', root_b)
            hidden_grand = note('HiddenGrand', child_a, restricted=True)
            visible_only = note('VisibleOnly')
            hidden_child = note('HiddenOnly', visible_only, restricted=True)
            suffix_child = note('SuffixChild', hidden_grand)
            c.execute("INSERT INTO note_shares(note_id,user_id,role,created_by) VALUES(%s,%s,'viewer',%s)",
                      (suffix_child, self.uid, OWNER))
            deleted_root = note('Gone', deleted=True)
            foreign = note('Foreign', workspace_id=self.wid)
            # duplicate roots intentionally ambiguous
            dup1 = note('Dup'); dup2 = note('Dup')
            # direct editor share from another workspace must never enter local tree
            c.execute("INSERT INTO note_shares(note_id,user_id,role,created_by) VALUES(%s,%s,'editor',%s)",
                      (foreign, self.uid, OWNER))
        ctx = self.ctx(self.viewer)
        info = self.invoke(ctx, 'get_page_tree', parent_id=None, path=None, limit=None, offset=None)
        ids = {child['id'] for child in info['children']}
        self.assertIn(root_a, ids); self.assertIn(root_b, ids)
        self.assertNotIn(deleted_root, ids); self.assertNotIn(foreign, ids)
        self.assertIn(root_a, ctx.sources)
        step_text = json.dumps(ctx.steps, ensure_ascii=False)
        self.assertNotIn('Alpha', step_text)
        self.assertNotIn(root_a, step_text)
        # has_children hides restricted witness and leaks no hidden ID
        a_child = next(c for c in info['children'] if c['id'] == root_a)
        self.assertTrue(a_child['has_children'])
        only = next(c for c in info['children'] if c['id'] == visible_only)
        self.assertFalse(only['has_children'])
        self.assertNotIn(hidden_child, json.dumps(info))
        self.assertNotIn(hidden_child, ctx.sources)
        self.assertNotIn(hidden_grand, json.dumps(info))
        # hidden parent returns only visible suffix and unknown parent indicator
        ctx2 = self.ctx(self.viewer)
        suffix = self.invoke(ctx2, 'get_page_tree', parent_id=suffix_child, path=None, limit=None, offset=None)
        self.assertFalse(suffix['path_complete'])
        self.assertEqual(suffix['path'][-1]['id'], suffix_child)
        self.assertNotIn(hidden_grand, json.dumps(suffix))
        self.assertNotIn(hidden_grand, ctx2.sources)
        self.assertEqual(self.invoke(ctx2, 'get_page_tree', parent_id=hidden_grand, path=None, limit=None, offset=None)['error'], 'unavailable')
        # exact NFC path; decomposed segment rejected; duplicate titles ambiguous
        ctx3 = self.ctx(self.viewer)
        amb = self.invoke(ctx3, 'get_page_tree', parent_id=None, path=['Dup'], limit=None, offset=None)
        self.assertEqual(amb['error'], 'ambiguous_path')
        self.assertEqual(set(amb['candidates']), {dup1, dup2})
        self.assertEqual(self.invoke(ctx3, 'get_page_tree', parent_id=None, path=['Dup'], limit=None, offset=None)['error'], 'ambiguous_path')
        ok = self.invoke(self.ctx(self.viewer), 'get_page_tree', parent_id=None, path=['Alpha'], limit=None, offset=None)
        self.assertEqual(ok['parent']['id'], root_a)
        self.assertTrue(ok['path_complete'])
        self.assertIn(child_a, {c['id'] for c in ok['children']})
        bad_path = self.invoke(self.ctx(self.viewer), 'get_page_tree', parent_id=None, path=['Cafe\u0301'], limit=None, offset=None)
        self.assertEqual(bad_path['error'], 'invalid_arguments')
        # deleted path root unavailable
        self.assertEqual(self.invoke(self.ctx(self.viewer), 'get_page_tree', parent_id=None, path=['Gone'], limit=None, offset=None)['error'], 'unavailable')
        # pagination bounded
        with self.db() as c:
            for i in range(4):
                note(f'Page {i}')
        page1 = self.invoke(self.ctx(self.viewer), 'get_page_tree', parent_id=None, path=None, limit=2, offset=None)
        self.assertEqual(len(page1['children']), 2)
        self.assertEqual(page1['next_offset'], 2)
        page2 = self.invoke(self.ctx(self.viewer), 'get_page_tree', parent_id=None, path=None, limit=2, offset=2)
        self.assertEqual(len(page2['children']), 2)
        self.assertEqual(page2['next_offset'], 4)
        # source revocation before next call
        ctx4 = self.ctx(self.viewer)
        self.invoke(ctx4, 'get_page_tree', parent_id=None, path=None, limit=None, offset=None)
        with self.db() as c:
            c.execute('UPDATE notes SET deleted=true WHERE id=%s', (root_a,))
        with self.assertRaises(HTTPException) as err:
            self.invoke(ctx4, 'get_page_tree', parent_id=None, path=None, limit=None, offset=None)
        self.assertIn(err.exception.status_code, (403, 409))
        # cyclic ancestry is flagged incomplete rather than treated as a root
        with self.db() as c:
            cyc1 = note('Cycle1'); cyc2 = note('Cycle2')
            c.execute('ALTER TABLE notes DISABLE TRIGGER note_tree_guard')
            c.execute('UPDATE notes SET parent_id=%s WHERE id=%s', (cyc2, cyc1))
            c.execute('UPDATE notes SET parent_id=%s WHERE id=%s', (cyc1, cyc2))
            c.execute('ALTER TABLE notes ENABLE TRIGGER note_tree_guard')
        cyc = self.invoke(self.ctx(self.scope), 'get_page_tree', parent_id=cyc1, path=None, limit=None, offset=None)
        self.assertFalse(cyc['path_complete'])
        # errors/steps never include ids/titles
        self.assertNotIn(root_a, json.dumps(self.ctx(self.scope).steps))

    def test_database_read_bounds(self):
        from app import agent_actions
        props = [
            {'id': 'status', 'name': 'Status', 'type': 'select', 'options': [
                {'value': 'One', 'color': 'gray'}, {'value': 'Two', 'color': 'blue'}]},
            {'id': 'num', 'name': 'Num', 'type': 'number'},
            {'id': 'multi', 'name': 'Multi', 'type': 'multi_select', 'options': []},
        ]
        with self.db() as c:
            did = str(uuid4())
            foreign_did = str(uuid4())
            hidden_note = str(uuid4())
            visible_note = str(uuid4())
            c.execute(
                """INSERT INTO notes(id,workspace_id,title,body,restricted) VALUES(%s,%s,'Hidden','secret',true)""",
                (hidden_note, DEFAULT),
            )
            c.execute(
                """INSERT INTO notes(id,workspace_id,title,body) VALUES(%s,%s,'100%% done','visible')""",
                (visible_note, DEFAULT),
            )
            for dbid, wid, name in ((did, DEFAULT, 'Local DB'), (foreign_did, self.wid, 'Foreign DB')):
                c.execute(
                    """INSERT INTO collections(id,workspace_id,name,description,icon,properties,fallback_view_kind)
                       VALUES(%s,%s,%s,'','i:table',%s::jsonb,'table')""",
                    (dbid, wid, name, json.dumps(props if wid == DEFAULT else [])),
                )
            for idx, title in enumerate(['100% done', '100x done', 'Under_score']):
                c.execute(
                    """INSERT INTO collection_items(id,collection_id,workspace_id,note_id,title,values,position)
                       VALUES(%s,%s,%s,%s,%s,%s::jsonb,%s)""",
                    (str(uuid4()), did, DEFAULT, visible_note if idx == 0 else None, title,
                     json.dumps({'status': 'One', 'num': 0}), idx),
                )
            c.execute("INSERT INTO note_properties(workspace_id,note_id,properties,rev) VALUES(%s,%s,%s::jsonb,1)",
                      (DEFAULT, visible_note, json.dumps({'status': 'One', 'num': 0})))
            c.execute(
                """INSERT INTO collection_items(id,collection_id,workspace_id,note_id,title,values,position)
                   VALUES(%s,%s,%s,%s,'Hidden row',%s::jsonb,2)""",
                (str(uuid4()), did, DEFAULT, hidden_note, json.dumps({'status': 'One', 'num': 0})),
            )
            c.execute(
                """INSERT INTO collection_items(id,collection_id,workspace_id,title,values,position)
                   VALUES(%s,%s,%s,'Foreign row','{}'::jsonb,0)""",
                (str(uuid4()), foreign_did, self.wid),
            )
        ctx = self.ctx(self.viewer)
        listed = self.invoke(ctx, 'list_collections')
        local_db = next(d for d in listed['collections'] if d['id'] == did)
        self.assertEqual(local_db['item_count'], 3)
        schema = self.invoke(ctx, 'get_collection_schema', collection_id=did)
        self.assertEqual(schema['name'], 'Local DB')
        self.assertEqual(len(schema['schema_stamp']), 64)
        self.assertEqual(self.invoke(ctx, 'get_collection_schema', collection_id=foreign_did)['error'], 'unavailable')
        self.assertIsInstance(schema['rev'], int)
        self.assertIsInstance(schema['content_rev'], int)
        self.assertIn('views', schema)
        rows = self.invoke(ctx, 'query_collection_items', collection_id=did, q=None,
                           filters=None, sorts=None, group_by=None, limit=None, offset=None)
        self.assertEqual([r['title'] for r in rows['items']], ['100% done', '100x done', 'Under_score'])
        self.assertEqual(len(rows['schema_stamp']), 64)
        self.assertIsInstance(rows['rev'], int)
        self.assertIsInstance(rows['content_rev'], int)
        self.assertEqual(rows['matched_count'], 3)
        for row in rows['items']:
            self.assertNotIn('note_id', row)
            self.assertIsInstance(row['rev'], int)
            self.assertEqual(len(row['item_stamp']), 64)
        self.assertNotIn(hidden_note, json.dumps(rows))
        self.assertNotIn(visible_note, json.dumps(rows))
        self.assertNotIn('Hidden row', json.dumps(rows))
        self.assertIn(visible_note, ctx.sources)
        self.assertNotIn(hidden_note, json.dumps(ctx.steps))
        # literal wildcard search
        wild = self.invoke(self.ctx(self.viewer), 'query_collection_items', collection_id=did, q='%',
                           filters=None, sorts=None, group_by=None, limit=None, offset=None)
        self.assertEqual([r['title'] for r in wild['items']], ['100% done'])
        under = self.invoke(self.ctx(self.viewer), 'query_collection_items', collection_id=did, q='_',
                            filters=None, sorts=None, group_by=None, limit=None, offset=None)
        self.assertEqual([r['title'] for r in under['items']], ['Under_score'])
        self.assertEqual(self.invoke(self.ctx(self.viewer), 'query_collection_items', collection_id=foreign_did, q=None,
                                     filters=None, sorts=None, group_by=None, limit=None, offset=None)['error'], 'unavailable')
        # structured query compatibility
        structured = self.invoke(
            self.ctx(self.viewer), 'query_collection_items', collection_id=did, q='100x done',
            filters=[{'field': 'num', 'op': 'gte', 'value': 0}],
            sorts=[{'field': 'title', 'direction': 'desc'}],
            group_by='status', limit=None, offset=None,
        )
        self.assertEqual(structured['matched_count'], 1)
        self.assertEqual(structured['group_totals'], [{'key': 'One', 'count': 1}])
        self.assertEqual([r['title'] for r in structured['items']], ['100x done'])
        # pagination
        p1 = self.invoke(self.ctx(self.viewer), 'query_collection_items', collection_id=did, q=None,
                         filters=None, sorts=None, group_by=None, limit=2, offset=None)
        self.assertEqual(len(p1['items']), 2)
        self.assertEqual(p1['next_offset'], 2)
        # linked visible row stamp changes on canonical property value change
        before = rows['items'][0]['item_stamp']
        with self.db() as c:
            c.execute(
                """UPDATE note_properties SET properties='{"num": 5}'::jsonb, rev=rev+1, updated=now()
                   WHERE workspace_id=%s AND note_id=%s""",
                (DEFAULT, visible_note),
            )
        after_ctx = self.ctx(self.viewer)
        after_rows = self.invoke(after_ctx, 'query_collection_items', collection_id=did, q='100%',
                                 filters=None, sorts=None, group_by=None, limit=None, offset=None)
        self.assertNotEqual(before, after_rows['items'][0]['item_stamp'])
        self.assertEqual(after_rows['items'][0]['values']['num'], 5)
        # membership loss blocks next read
        with self.db() as c:
            c.execute('DELETE FROM workspace_members WHERE workspace_id=%s AND user_id=%s', (DEFAULT, self.uid))
        with self.assertRaises(HTTPException):
            self.invoke(self.ctx(self.viewer), 'get_collection_schema', collection_id=did)
        # large payload returns explicit result_too_large rather than partial row/schema
        with self.db() as c:
            c.execute("INSERT INTO workspace_members VALUES(%s,%s,'viewer')", (DEFAULT, self.uid))
            big_props = []
            for i in range(30):
                big_props.append({'id': f'm{i}', 'name': f'M{i}', 'type': 'multi_select', 'options': []})
            big_did = str(uuid4())
            c.execute(
                """INSERT INTO collections(id,workspace_id,name,properties) VALUES(%s,%s,'Big',%s::jsonb)""",
                (big_did, DEFAULT, json.dumps(big_props)),
            )
            big_vals = {f'm{i}': [('x' * 60) + str(j) for j in range(20)] for i in range(30)}
            c.execute(
                """INSERT INTO collection_items(id,collection_id,workspace_id,title,values,position)
                   VALUES(%s,%s,%s,'Big row',%s::jsonb,0)""",
                (str(uuid4()), big_did, DEFAULT, json.dumps(big_vals)),
            )
        out = self.invoke(self.ctx(self.viewer), 'query_collection_items', collection_id=big_did, q=None,
                          filters=None, sorts=None, group_by=None, limit=None, offset=None)
        self.assertEqual(out.get('error'), 'result_too_large')

    def test_note_only_unsaved(self):
        with patch.object(agent,'_completion_turn',return_value={'text':'ok'}) as turn:
            self.ask('요약해줘',scope='note',draft_body='UNSAVED_CONTENT',draft_title='Draft')
            self.assertIn('UNSAVED_CONTENT',str(turn.call_args.args[2]['messages']))

    def _insert_note(self, title, body, *, restricted=False, deleted=False, workspace_id=DEFAULT):
        nid = str(uuid4())
        with self.db() as c:
            c.execute(
                """INSERT INTO notes(id,workspace_id,title,body,restricted,deleted)
                   VALUES(%s,%s,%s,%s,%s,%s)""",
                (nid, workspace_id, title, body, restricted, deleted),
            )
        return nid

    def test_read_note_utf8_budget_and_empty_draft_sql(self):
        korean = self._insert_note('한' * 180, '가' * 8000)
        ctx = self.ctx(self.viewer)
        raw = ctx.execute('read_note', json.dumps({'note_id': korean}))
        self.assertLessEqual(len(raw.encode('utf-8')), tools.MAX_RESULT_BYTES)
        data = json.loads(raw)
        self.assertTrue(data['truncated'])
        self.assertTrue(data['body'])
        self.assertTrue(('가' * 8000).startswith(data['body']))
        self.assertLessEqual(len(data['body']), tools.MAX_BODY_CHARS)
        self.assertTrue(ctx.source_truncated)
        self.assertEqual(ctx.citations[0]['snippet'], data['body'][:240])
        self.assertTrue(ctx.steps[-1].get('partial'))
        self.assertIn('duration_ms', ctx.steps[-1])
        # Empty stored note succeeds with empty body, not partial.
        empty = self._insert_note('Empty Note', '')
        ctx = self.ctx(self.viewer)
        data = self.invoke(ctx, 'read_note', note_id=empty)
        self.assertEqual((data['body'], data['truncated']), ('', False))
        self.assertFalse(ctx.source_truncated)
        # Explicit empty unsaved draft in note mode.
        draft_ctx = tools.ToolContext(
            scope=self.viewer, scope_mode='note', lang='en', desktop=False, expected_cfg_id=None,
            local_ids_fn=agent._local_ids, check_sources_fn=agent._check_sources,
            initial_allowed_ids=[empty], active_note_id=empty, active_title='Draft',
            active_draft_body='', active_rev=1,
        )
        data = self.invoke(draft_ctx, 'read_note', note_id=empty)
        self.assertEqual((data['body'], data['truncated'], data['unsaved_draft']), ('', False, True))
        self.assertFalse(draft_ctx.source_truncated)
        # List fit updates count/has_more/truncated and commits sources only for returned rows.
        for i in range(6):
            self._insert_note('List ' + str(i) + ' ' + 'L' * 160, 'body')
        ctx = self.ctx(self.viewer)
        ctx.total_bytes = tools.MAX_TOTAL_RESULT_BYTES - 2600
        data = self.invoke(ctx, 'list_notes', query=None, limit=50)
        self.assertLess(data['count'], 8)
        self.assertEqual(data['count'], len(data['notes']))
        self.assertTrue(data['has_more'])
        self.assertTrue(data['truncated'])
        self.assertTrue(ctx.source_truncated)
        self.assertEqual(ctx.sources, {n['id'] for n in data['notes']})
        self.assertIn(str(data['count']), ctx.steps[-1]['detail'])
        self.assertTrue(ctx.steps[-1].get('partial'))

    def test_search_terms_dates_title_diversity_and_literal_sql_sql(self):
        from app import read_service, worker
        title_id = self._insert_note('2026-12-28 회고', '별도 본문')
        for i in range(201):
            self._insert_note(f'Daily {i:03d}', '2026-12-28 공통 날짜 본문')
        offset_id = self._insert_note('Offset Match', 'x' * 750 + ' 2026-12-28 target')
        dup1 = self._insert_note('Duplicated Title', 'one')
        dup2 = self._insert_note('Duplicated Title', 'two')
        blank_id = self._insert_note('2026-12-28 Blank', '')
        percent = self._insert_note('Percent note', '50% done')
        under = self._insert_note('Under note', 'Under_score')
        house = self._insert_note('House', '우리 집 이야기')
        hanja = self._insert_note('Hanja', '家 이야기')
        secret = self._insert_note('Secret 2026', '2026-12-28 secret', restricted=True)
        hits = read_service.search_notes('2026-12-28', 'keyword', self.viewer)
        ids = [h['id'] for h in hits]
        self.assertIn(title_id, ids)
        self.assertIn(blank_id, ids)
        self.assertNotIn(secret, ids)
        self.assertLessEqual(len(hits), 20)
        self.assertEqual(set(ids[:2]), {title_id, blank_id})
        # Passage diversity: one hit per note in the first pass.
        self.assertEqual(len(ids), len(set(ids)))
        offset_hits = read_service.search_notes('target', 'keyword', self.viewer)
        self.assertTrue(offset_hits)
        self.assertEqual(offset_hits[0]['id'], offset_id)
        self.assertIn('2026-12-28', offset_hits[0]['snippet'])
        self.assertLessEqual(len(offset_hits[0]['snippet']), 420)
        # Identical titles are both visible as distinct notes.
        dup_hits = read_service.search_notes('Duplicated Title', 'keyword', self.viewer)
        self.assertEqual({h['id'] for h in dup_hits[:2]}, {dup1, dup2})
        # Korean particle and one-character Hanja stems.
        self.assertTrue(any(h['id'] == house for h in read_service.search_notes('집을', 'keyword', self.viewer)))
        self.assertTrue(any(h['id'] == hanja for h in read_service.search_notes('家를', 'keyword', self.viewer)))
        # Literal SQL escapes for %, _, and backslash.
        only_percent = read_service.search_notes('%', 'keyword', self.viewer)
        self.assertTrue(any(h['id'] == percent for h in only_percent))
        self.assertFalse(any(h['id'] in (house, hanja, blank_id) for h in only_percent))
        only_under = read_service.search_notes('_', 'keyword', self.viewer)
        self.assertTrue(any(h['id'] == under for h in only_under))
        self.assertFalse(any(h['id'] in (house, hanja, blank_id) for h in only_under))

    def test_hybrid_sparse_title_and_stale_fallback(self):
        from app import read_service, worker, store
        with self.db() as c:
            c.execute('UPDATE notes SET deleted=true WHERE id=%s', (self.other,))
        indexed_other = store.save('Other Indexed', 'other indexed body', scope=self.scope)
        self.due()
        for _ in range(6):
            if not worker.tick():
                break
        def revoke_during_embed(*args, **kwargs):
            with self.db() as c:
                c.execute('UPDATE notes SET restricted=true WHERE id=%s', (self.nid,))
            return [0.0] * 384
        class VectorCompat:
            def __init__(self, inner):
                self.inner = inner
            def execute(self, sql, args=None):
                if '<=>' in sql:
                    sql = sql.replace('r.embedding <=> %s::vector',
                                      'CASE WHEN r.embedding = %s::text THEN 0 ELSE 1 END')
                return self.inner.execute(sql, args)
        from contextlib import contextmanager
        @contextmanager
        def compat_db():
            with self.db() as raw:
                yield VectorCompat(raw)
        with patch.object(read_service, 'db', compat_db), \
                patch.object(read_service, 'embedding_version', return_value='fixture-model-v1'), \
                patch.object(read_service, 'embed', side_effect=revoke_during_embed) as embed:
            stale = read_service.search_notes('beta', 'hybrid', self.viewer)
            self.assertGreaterEqual(embed.call_count, 1)
        self.assertFalse(any(h['id'] == self.nid for h in stale))
        # Indexed hybrid with a sparse title still finds the title representative.
        with self.db() as c:
            c.execute('UPDATE notes SET restricted=false WHERE id=%s', (self.nid,))
        title_id = store.save('SparseHybridTitle', 'other body', scope=self.scope)
        self.due()
        for _ in range(6):
            if not worker.tick():
                break
        with patch.object(read_service, 'db', compat_db), \
                patch.object(read_service, 'embedding_version', return_value='fixture-model-v1'), \
                patch.object(read_service, 'embed', return_value=[0.0] * 384):
            hits = read_service.search_notes('SparseHybridTitle', 'hybrid', self.viewer)
        self.assertTrue(any(h['id'] == title_id for h in hits))
        self.assertTrue(hits.semantic_available)

    def test_plain_fallback_uses_scoped_body_and_states(self):
        note_id = self._insert_note('Fallback Target', '# Evidence\nfallbackbodytoken old note')
        for i in range(26):
            self._insert_note(f'Recent {i}', 'recent body')
        empty_id = self._insert_note('EmptyFallback', '')
        secret = self._insert_note('RestrictedSecret', 'fallbackbodytoken forbidden', restricted=True)
        with patch.object(agent, '_completion_turn', side_effect=agent.ToolUnsupported('tools_unsupported')) as turn, \
                patch.object(agent, '_call_external_llm', return_value='plain answer') as plain:
            res = self.ask('fallbackbodytoken')
            self.assertEqual(res['answer'], 'plain answer')
            self.assertEqual(turn.call_count, 1)
            self.assertEqual(plain.call_count, 1)
            prompt = plain.call_args.args[2]
            self.assertIn('fallbackbodytoken', prompt)
            self.assertNotIn('forbidden', prompt)
            tools_steps = [s['tool'] for s in res['steps']]
            self.assertIn('tools_fallback', tools_steps)
            self.assertIn('hybrid_search', tools_steps)
            self.assertIn('llm_synthesis', tools_steps)
            self.assertFalse(res['replace_allowed'])
            self.assertTrue(any(c['id'] == note_id for c in res['citations']))
            self.assertFalse(any(c['id'] == secret for c in res['citations']))
        # Broad inventory prompt sends metadata titles only, never unrelated bodies.
        with patch.object(agent, '_completion_turn', side_effect=agent.ToolUnsupported('tools_unsupported')), \
                patch.object(agent, '_call_external_llm', return_value='inventory') as plain:
            self.ask('문서 뭐 있어')
            prompt = plain.call_args.args[2]
            self.assertIn('Metadata-only recent titles', prompt)
            self.assertNotIn('recent body', prompt)
        # No match yields explicit no_evidence coverage and metadata-only provenance.
        with patch.object(agent, '_completion_turn', side_effect=agent.ToolUnsupported('tools_unsupported')), \
                patch.object(agent, '_call_external_llm', return_value='none') as plain:
            res = self.ask('zzznomatchzzz')
            prompt = plain.call_args.args[2]
            self.assertIn('no_evidence', prompt)
            self.assertTrue(res['source_truncated'])
            self.assertEqual(res['citations'], [])
        # Clear blank-title match distinguishes empty coverage rather than grounded content.
        with patch.object(agent, '_completion_turn', side_effect=agent.ToolUnsupported('tools_unsupported')), \
                patch.object(agent, '_call_external_llm', return_value='empty') as plain:
            res = self.ask('EmptyFallback', lang='en')
            prompt = plain.call_args.args[2]
            self.assertIn('Evidence coverage (empty)', prompt)
            self.assertEqual(res['citations'], [])
        # Same-title ambiguity is reported and both authorized notes remain candidates.
        d1 = self._insert_note('SameTitle', 'same title first body')
        d2 = self._insert_note('SameTitle', 'same title second body')
        with patch.object(agent, '_completion_turn', side_effect=agent.ToolUnsupported('tools_unsupported')), \
                patch.object(agent, '_call_external_llm', return_value='amb') as plain:
            res = self.ask('SameTitle', lang='en')
            prompt = plain.call_args.args[2]
            self.assertIn('Evidence coverage (ambiguous)', prompt)
            self.assertEqual({c['id'] for c in res['citations']}, {d1, d2})
            self.assertTrue(res['source_truncated'])
        # Only first-round explicit tool rejection allows one plain fallback request.
        with patch.object(agent, '_completion_turn', side_effect=[
                    self.call('list_notes', query=None, limit=None),
                    agent.ToolUnsupported('tools_unsupported'),
                ]), \
                patch.object(agent, '_call_external_llm') as plain:
            res = self.ask('documents')
            plain.assert_not_called()
            self.assertIn('llm_fallback', [s['tool'] for s in res['steps']])
        for failure in (agent.ModelFailure('auth'), agent.ModelFailure('model'),
                        agent.ModelFailure('effort'), agent.ModelFailure('timeout'),
                        agent.ModelFailure('request'), agent.ModelFailure('quota')):
            with patch.object(agent, '_completion_turn', side_effect=failure), \
                    patch.object(agent, '_call_external_llm') as plain:
                res = self.ask('documents')
                plain.assert_not_called()
                self.assertIn('llm_fallback', [s['tool'] for s in res['steps']])
                self.assertEqual([s for s in res['steps'] if s['tool'] == 'llm_fallback'][-1]['status'], 'error')
        # Revocation/revision change after context build propagates before sending or returning.
        original_fallback = agent._fallback_context
        def mutate(context, *args, **kwargs):
            blocks, coverage = original_fallback(context, *args, **kwargs)
            with self.db() as c:
                c.execute('UPDATE notes SET restricted=true WHERE id=%s', (note_id,))
            return blocks, coverage
        with patch.object(agent, '_completion_turn', side_effect=agent.ToolUnsupported('tools_unsupported')), \
                patch.object(agent, '_fallback_context', side_effect=mutate), \
                patch.object(agent, '_call_external_llm') as plain:
            with self.assertRaises(HTTPException) as err:
                self.ask('fallbackbodytoken')
            self.assertIn(err.exception.status_code, (403, 409))
            plain.assert_not_called()

    def test_failed_tool_preserves_metadata_sources_and_local_actions_stay_local(self):
        from app.access import AccessScope
        from app.domain.access import Principal
        meta_id = self._insert_note('MetadataOnlySource', 'unique metadata only body')
        scope = AccessScope(Principal(self.uid, DEFAULT), state={})
        with patch.object(agent, '_completion_turn', side_effect=[
                    self.call('list_notes', query=None, limit=None),
                    agent.ModelFailure('timeout'),
                ]), \
                patch.object(agent.read_service, 'search_notes', return_value=[]) as search:
            res = asyncio.run(self.routes['run_agent'](dict(prompt='custom question'), {'scope': scope}))
        self.assertEqual(res['mode'], 'local_rag')
        self.assertFalse(res['replace_allowed'])
        step_tools = [s['tool'] for s in res['steps']]
        self.assertIn('list_notes', step_tools)
        self.assertIn('llm_fallback', step_tools)
        self.assertEqual([s for s in res['steps'] if s['tool'] == 'llm_fallback'][-1]['status'], 'error')
        check = scope.state['agent_check']
        with self.db() as c:
            check(c)
        with self.db() as c:
            c.execute('UPDATE notes SET restricted=true WHERE id=%s', (meta_id,))
        with self.assertRaises(HTTPException):
            with self.db() as c:
                check(c)
        # Explicit local actions never call an LLM even when one is configured.
        with patch.object(agent, '_call_external_llm') as plain, patch.object(agent, '_completion_turn') as turn, \
                patch.object(agent, '_select_model') as select:
            res = self.ask('할 일 뭐야?', action='extract_tasks')
            self.assertEqual(res['mode'], 'local_rag')
            plain.assert_not_called(); turn.assert_not_called(); select.assert_not_called()
        # Tool search expands on scoped workspace hybrid but stays off in graph mode.
        with self.db() as c:
            c.execute('UPDATE notes SET body=%s WHERE id=%s', ('2026 linked [[MetadataOnlySource]]', self.nid))
            c.execute('UPDATE notes SET body=%s WHERE id=%s', ('[[Synthetic]]', meta_id))
        ctx = self.ctx(self.viewer, 'workspace')
        with patch.object(agent.read_service, 'search_notes', return_value=[]) as search:
            ctx.execute('search_notes', json.dumps({'query': 'beta', 'mode': 'hybrid'}))
            self.assertTrue(search.call_args.kwargs.get('expand'))
        gctx = self.ctx(self.viewer, 'graph')
        gctx.graph_frozen_ids = {self.nid, meta_id}
        with patch.object(agent.read_service, 'search_notes', return_value=[]) as search:
            gctx.execute('search_notes', json.dumps({'query': 'beta', 'mode': 'hybrid'}))
            self.assertFalse(search.call_args.kwargs.get('expand'))

    def test_keyword_search_preserves_peer_note_before_candidate_cap(self):
        from app import read_service
        big = self._insert_note(
            'Many Headings',
            '\n'.join(f'## Heading {i}\nwordmarker wordmarker wordmarker' for i in range(140)),
        )
        peer = self._insert_note('Peer Note', 'single wordmarker occurrence')
        hits = read_service.search_notes('wordmarker', 'keyword', self.viewer)
        ids = [h['id'] for h in hits]
        self.assertIn(peer, ids)
        self.assertIn(big, ids)
        self.assertLessEqual(len(ids), 20)

    def test_plain_fallback_clipped_note_marks_partial(self):
        self._insert_note('UniqueLongFallbackTitle', 'lorem ipsum ' * 210)
        with patch.object(agent, '_completion_turn', side_effect=agent.ToolUnsupported('tools_unsupported')), \
                patch.object(agent, '_call_external_llm', return_value='plain answer'):
            res = self.ask('UniqueLongFallbackTitle', lang='en')
        self.assertTrue(res['source_truncated'])
        self.assertFalse(res['replace_allowed'])
        self.assertTrue(any(step.get('partial') for step in res['steps']))
        read_steps = [step for step in res['steps'] if step['tool'] == 'read_note']
        self.assertTrue(read_steps)
        self.assertTrue(any(step.get('partial') for step in read_steps))

    def test_unsaved_draft_suppresses_reasoning_summary(self):
        reasoning = {
            'type': 'reasoning', 'id': 'rs_1',
            'summary': [{'type': 'summary_text', 'text': 'Private draft marker.'}],
        }
        message = {
            'type': 'message', 'id': 'msg_1', 'status': 'completed',
            'content': [{'type': 'output_text', 'text': 'answer'}],
        }
        with patch.object(agent, '_uses_openai_responses', return_value=True), \
                patch.object(agent, '_responses_turn', return_value={
                    'text': 'answer', 'output': [reasoning, message]}):
            res = self.ask('What is in the draft?', scope='note', note_id=self.nid,
                           draft_body='Private draft marker.', lang='en')
        self.assertEqual(res['answer'], 'answer')
        self.assertNotIn('reasoning', [step['tool'] for step in res['steps']])
        self.assertNotIn('Private draft marker.', json.dumps(res['steps']))

    def test_query_target_must_be_full_contiguous_prompt_fragment(self):
        long_prompt = ' '.join(f'a{i}' for i in range(16))
        cases = [
            (long_prompt, long_prompt + ' private draft', None),
            ('alpha', 'alpha X Y Z', None),
            ('2026으로 시작하는 문서', '2026', '2026'),
        ]
        for prompt, query, expected in cases:
            for tool, args in (
                ('search_notes', {'query': query, 'mode': 'keyword'}),
                ('list_notes', {'query': query, 'limit': 1}),
            ):
                ctx = self.ctx(self.viewer)
                ctx.user_prompt = prompt
                self.invoke(ctx, tool, **args)
                step = ctx.steps[-1]
                self.assertEqual(step['tool'], tool)
                if expected is None:
                    self.assertNotIn('target', step)
                else:
                    self.assertEqual(step.get('target'), expected)

    def test_plain_fallback_rechecks_deadline_after_context_verification(self):
        clock = [1000.0]
        real_time = time
        real_verify = agent._verify_context_revisions

        def advance_verify(tool_ctx):
            clock[0] += 100.0
            return real_verify(tool_ctx)

        class FakeTime:
            @staticmethod
            def monotonic():
                return clock[0]

            @staticmethod
            def monotonic_ns():
                return real_time.monotonic_ns()

        with patch.object(agent, '_completion_turn', side_effect=agent.ToolUnsupported('tools_unsupported')), \
                patch.object(agent, '_call_external_llm') as plain, \
                patch.object(agent, '_verify_context_revisions', side_effect=advance_verify), \
                patch.object(agent, 'time', FakeTime):
            res = self.ask('check timing', note_id=self.nid, lang='en')
        plain.assert_not_called()
        self.assertEqual(res['mode'], 'local_rag')
        fallback = [step for step in res['steps'] if step['tool'] == 'llm_fallback']
        self.assertTrue(fallback)
        self.assertEqual(fallback[-1]['detail'], 'timeout')

    def test_stream_frame_authorization_uses_short_live_checks(self):
        scope = AccessScope(Principal(self.uid, DEFAULT), state={'policy_version': 1})
        snapshot = {
            'ready': True,
            'scope': 'workspace',
            'sources': frozenset({self.nid}),
            'anchor_note_id': self.nid,
            'graph_seed_id': None,
            'graph_frozen_ids': None,
            'config_id': None,
            'desktop': False,
            'session_id': None,
        }
        agent._check_stream_frame(scope, snapshot)
        # Pre-context checks identity only and never queries note IDs/titles.
        agent._check_stream_frame(scope, {'ready': False, 'session_id': None})
        with self.db() as c:
            c.execute('UPDATE notes SET restricted=true WHERE id=%s', (self.nid,))
        with self.assertRaises(HTTPException) as denied:
            agent._check_stream_frame(scope, snapshot)
        self.assertEqual((denied.exception.status_code, denied.exception.detail),
                         (409, 'Source access changed'))
        with self.db() as c:
            c.execute('UPDATE notes SET restricted=false WHERE id=%s', (self.nid,))
        agent._check_stream_frame(scope, snapshot)
        with self.db() as c:
            c.execute('UPDATE app_users SET disabled=true WHERE id=%s', (self.uid,))
        with self.assertRaises(HTTPException) as disabled:
            agent._check_stream_frame(scope, snapshot)
        self.assertEqual((disabled.exception.status_code, disabled.exception.detail),
                         (401, 'Login required'))
        with self.db() as c:
            c.execute('UPDATE app_users SET disabled=false WHERE id=%s', (self.uid,))
        marker_sid = str(uuid4())
        marked = {**snapshot, 'session_id': marker_sid}
        agent._check_stream_frame(scope, marked)
        with self.db() as c:
            agent.chat_outbox.mark_deleted(c, self.uid, DEFAULT, marker_sid)
        with self.assertRaises(HTTPException) as deleted:
            agent._check_stream_frame(scope, marked)
        self.assertEqual((deleted.exception.status_code, deleted.exception.detail),
                         (404, 'Session not found'))

    def test_round2_database_sources_cover_counts_groups_and_off_page_rows(self):
        did = str(uuid4())
        n1, n2, hidden = str(uuid4()), str(uuid4()), str(uuid4())
        props = [{'id': 'status', 'name': 'Status', 'type': 'select', 'options': [
            {'value': 'A', 'color': 'gray'}, {'value': 'B', 'color': 'blue'}]}]
        with self.db() as c:
            c.execute(
                """INSERT INTO notes(id,workspace_id,title,body) VALUES
                   (%s,%s,'Round2 one','a'),(%s,%s,'Round2 two','b'),(%s,%s,'Round2 hidden','c')""",
                (n1, DEFAULT, n2, DEFAULT, hidden, DEFAULT),
            )
            c.execute('UPDATE notes SET restricted=true WHERE id=%s', (hidden,))
            c.execute(
                """INSERT INTO collections(id,workspace_id,name,properties)
                   VALUES(%s,%s,'Source counts',%s::jsonb)""",
                (did, DEFAULT, json.dumps(props)),
            )
            for pos, (nid, title, status) in enumerate((('x', 'Row one', 'A'), ('x', 'Row two', 'B'), (hidden, 'Hidden row', 'A'))):
                note_id = n1 if pos == 0 else (n2 if pos == 1 else hidden)
                c.execute(
                    """INSERT INTO collection_items(id,collection_id,workspace_id,note_id,title,values,position)
                       VALUES(%s,%s,%s,%s,%s,'{}'::jsonb,%s)""",
                    (str(uuid4()), did, DEFAULT, note_id, title, pos),
                )
                c.execute(
                    """INSERT INTO note_properties(workspace_id,note_id,properties,rev)
                       VALUES(%s,%s,%s::jsonb,1)
                       ON CONFLICT (workspace_id,note_id) DO NOTHING""",
                    (DEFAULT, note_id, json.dumps({'status': status})),
                )
        ctx = self.ctx(self.viewer)
        listed = self.invoke(ctx, 'list_collections')
        item = next(d for d in listed['collections'] if d['id'] == did)
        self.assertEqual(item['item_count'], 2)
        self.assertTrue({n1, n2} <= ctx.sources)
        self.assertNotIn(hidden, ctx.sources)
        public = json.dumps(listed)
        for nid in (n1, n2, hidden):
            self.assertNotIn(nid, public)
        ctx2 = self.ctx(self.viewer)
        queried = self.invoke(
            ctx2, 'query_collection_items', collection_id=did, q=None,
            filters=None, sorts=None, group_by='status', limit=1, offset=0,
        )
        self.assertEqual(queried['item_count'], 2)
        self.assertEqual(queried['matched_count'], 2)
        self.assertEqual(queried['group_totals'], [{'key': 'A', 'count': 1}, {'key': 'B', 'count': 1}])
        self.assertEqual(len(queried['items']), 1)
        self.assertTrue({n1, n2} <= ctx2.sources)
        self.assertNotIn(hidden, ctx2.sources)
        public = json.dumps(queried)
        for nid in (n1, n2, hidden):
            self.assertNotIn(nid, public)
        # A filtered query still records every off-page row contributing to the exposed DB count.
        ctx3 = self.ctx(self.viewer)
        filtered = self.invoke(
            ctx3, 'query_collection_items', collection_id=did, q='Round2 one',
            filters=None, sorts=[{'field': 'title', 'direction': 'asc'}], group_by=None,
            limit=1, offset=0,
        )
        self.assertEqual(filtered['matched_count'], 1)
        self.assertTrue({n1, n2} <= ctx3.sources)

    def _hooked_tool_db(self, match, action):
        class Hooked:
            def __init__(self, inner):
                self.inner = inner
                self.fired = False

            def execute(self, sql, args=None):
                result = self.inner.execute(sql, args)
                if not self.fired and match(sql):
                    self.fired = True
                    action()
                return result

            def __getattr__(self, name):
                return getattr(self.inner, name)

            def __enter__(self):
                self.inner.__enter__()
                return self

            def __exit__(self, *args):
                return self.inner.__exit__(*args)

        holder = Hooked(self.db())
        return holder, lambda: holder

    def _database_snapshot_setup(self):
        did = str(uuid4())
        n1, n2 = str(uuid4()), str(uuid4())
        props = [{'id': 'status', 'name': 'Status', 'type': 'select', 'options': [
            {'value': 'A', 'color': 'gray'}, {'value': 'B', 'color': 'blue'}]}]
        with self.db() as c:
            c.execute(
                """INSERT INTO notes(id,workspace_id,title,body) VALUES
                   (%s,%s,'Snapshot one','a'),(%s,%s,'Snapshot two','b')""",
                (n1, DEFAULT, n2, DEFAULT),
            )
            c.execute(
                """INSERT INTO collections(id,workspace_id,name,properties)
                   VALUES(%s,%s,'Snapshot DB',%s::jsonb)""",
                (did, DEFAULT, json.dumps(props)),
            )
            item_id = str(uuid4())
            c.execute(
                """INSERT INTO collection_items(id,collection_id,workspace_id,note_id,title,values,position)
                   VALUES(%s,%s,%s,%s,'Snapshot one','{}'::jsonb,0)""",
                (item_id, did, DEFAULT, n1),
            )
            c.execute(
                """INSERT INTO note_properties(workspace_id,note_id,properties,rev)
                   VALUES(%s,%s,%s::jsonb,1)""",
                (DEFAULT, n1, json.dumps({'status': 'A'})),
            )
        return did, n1, n2, item_id

    def test_round3_concurrent_detach_during_list_keeps_consistent_sources(self):
        did, n1, _n2, item_id = self._database_snapshot_setup()
        def detach():
            with self.db() as c2:
                c2.execute('DELETE FROM collection_items WHERE id=%s', (item_id,))
        holder, factory = self._hooked_tool_db(
            lambda sql: 'FROM collections d' in sql and 'AS item_count' in sql,
            detach,
        )
        ctx = self.ctx(self.viewer)
        with patch.object(tools, 'db', factory):
            listed = self.invoke(ctx, 'list_collections')
        self.assertTrue(holder.fired)
        item = next(d for d in listed['collections'] if d['id'] == did)
        self.assertEqual(item['item_count'], 1)
        self.assertIn(n1, ctx.sources)

    def test_round3_concurrent_attach_during_query_keeps_counts_groups_and_sources(self):
        did, n1, n2, _item_id = self._database_snapshot_setup()
        def attach():
            with self.db() as c2:
                c2.execute(
                    """INSERT INTO note_properties(workspace_id,note_id,properties,rev)
                       VALUES(%s,%s,%s::jsonb,1)""",
                    (DEFAULT, n2, json.dumps({'status': 'B'})),
                )
                c2.execute(
                    """INSERT INTO collection_items(id,collection_id,workspace_id,note_id,title,values,position)
                       VALUES(%s,%s,%s,%s,'Snapshot two','{}'::jsonb,1)""",
                    (str(uuid4()), did, DEFAULT, n2),
                )
        holder, factory = self._hooked_tool_db(
            lambda sql: 'SELECT DISTINCT r.note_id FROM effective_rows' in sql,
            attach,
        )
        ctx = self.ctx(self.viewer)
        with patch.object(tools, 'db', factory):
            queried = self.invoke(
                ctx, 'query_collection_items', collection_id=did, q=None,
                filters=None, sorts=None, group_by='status', limit=1, offset=0,
            )
        self.assertTrue(holder.fired)
        self.assertEqual(queried['item_count'], 1)
        self.assertEqual(queried['matched_count'], 1)
        self.assertEqual(queried['group_totals'], [{'key': 'A', 'count': 1}])
        self.assertEqual(len(queried['items']), 1)
        self.assertEqual(ctx.sources, {n1})

    @unittest.skipUnless(os.getenv('GRAPHSTEAD_TEST_POSTGRES') == '1', 'requires PostgreSQL')
    def test_note_template_read_tools_scope_budget_sources_and_membership(self):
        from app import note_template_store
        tid1 = str(uuid4())
        tid2 = str(uuid4())
        long_body = 'start\r\nCafe\u0301\r\n' + ('a' * 9000) + '\nend'
        with self.db() as c:
            c.execute(
                """INSERT INTO note_templates(
                     workspace_id,id,name,description,title_pattern,body,icon,cover,
                     properties,created_by,rev,updated)
                   VALUES(%s,%s,'Long','desc one','{{date}} {{title}}',%s,'i:pen',
                          'gradient-mist','{}'::jsonb,%s,3,now()-interval '2 minutes'),
                         (%s,%s,'Short','desc two','', 'short body','','',
                          '{}'::jsonb,%s,1,now())""",
                (DEFAULT, tid1, long_body, OWNER, DEFAULT, tid2, OWNER),
            )
        ctx = self.ctx(self.viewer)
        listed = self.invoke(ctx, 'list_note_templates', offset=None, limit=1)
        self.assertEqual(listed['count'], 1)
        self.assertEqual(listed['next_offset'], 1)
        self.assertTrue(listed['has_more'])
        self.assertTrue(listed['truncated'])
        self.assertEqual(listed['templates'][0]['id'], tid2)
        self.assertNotIn('body', listed['templates'][0])
        self.assertNotIn('properties', listed['templates'][0])
        page2 = self.invoke(ctx, 'list_note_templates', offset=1, limit=1)
        self.assertEqual(page2['templates'][0]['id'], tid1)
        self.assertIsNone(page2['next_offset'])
        self.assertFalse(page2['has_more'])
        self.assertEqual(ctx.sources, set())
        # Template UUIDs never become note sources, even after reading bodies.
        pieces = []
        offset = None
        for _ in range(4):
            detail = self.invoke(ctx, 'get_note_template', template_id=tid1, offset=offset)
            self.assertNotIn('error', detail)
            self.assertLessEqual(
                len(json.dumps(detail, ensure_ascii=False, separators=(',', ':')).encode('utf-8')),
                tools.MAX_RESULT_BYTES,
            )
            pieces.append(detail['body'])
            self.assertEqual(detail['id'], tid1)
            self.assertEqual(detail['rev'], 3)
            if not detail['truncated']:
                self.assertIsNone(detail['next_offset'])
                break
            self.assertIsNotNone(detail['next_offset'])
            self.assertGreater(detail['next_offset'], offset or 0)
            offset = detail['next_offset']
        self.assertEqual(''.join(pieces), long_body)
        self.assertEqual(ctx.sources, set())
        self.assertNotIn(tid1, ctx.sources)
        # Example/note/graph scope matrices do not widen template reads.
        for mode in ('note', 'graph'):
            narrow = self.ctx(self.viewer, mode)
            self.assertIn('error', self.invoke(narrow, 'list_note_templates', offset=None, limit=None))
            self.assertIn('error', self.invoke(narrow, 'get_note_template', template_id=tid1, offset=None))
        missing = self.invoke(ctx, 'get_note_template', template_id=str(uuid4()), offset=None)
        self.assertIn('error', missing)
        # Membership revoked before exposure raises 403.
        with self.db() as c:
            c.execute('DELETE FROM workspace_members WHERE workspace_id=%s AND user_id=%s',
                      (DEFAULT, self.uid))
        with self.assertRaises(HTTPException) as revoked:
            ctx.execute('list_note_templates', json.dumps({'offset': None, 'limit': None}))
        self.assertEqual(revoked.exception.status_code, 403)
        with self.db() as c:
            c.execute("INSERT INTO workspace_members VALUES(%s,%s,'viewer')", (DEFAULT, self.uid))
        # Revocation between DB read and result exposure is caught by the live recheck.
        original = note_template_store.list_templates
        fired = {'done': False}
        def revoke_after_read(c, scope):
            result = original(c, scope)
            if not fired['done']:
                fired['done'] = True
                with self.db() as c2:
                    c2.execute('DELETE FROM workspace_members WHERE workspace_id=%s AND user_id=%s',
                               (DEFAULT, self.uid))
            return result
        live_ctx = self.ctx(self.viewer)
        with patch.object(note_template_store, 'list_templates', side_effect=revoke_after_read):
            with self.assertRaises(HTTPException) as live_revoked:
                live_ctx.execute('list_note_templates', json.dumps({'offset': None, 'limit': None}))
        self.assertEqual(live_revoked.exception.status_code, 403)
        with self.db() as c:
            c.execute("INSERT INTO workspace_members VALUES(%s,%s,'viewer') ON CONFLICT DO NOTHING",
                      (DEFAULT, self.uid))
