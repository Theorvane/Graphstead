"""Tool authorization using the disposable PostgreSQL fixture."""
import asyncio
import os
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
            c.execute("INSERT INTO workspace_databases(id,workspace_id,name) VALUES(%s,%s,'Here'),(%s,%s,'Elsewhere')",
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
            self.assertEqual(info['database_count'],1)
            self.assertEqual([d['name'] for d in self.invoke(ctx,'list_databases')['databases']],[db])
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
            self.assertIn('error',self.invoke(ctx,'list_databases'))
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
            c.execute(
                """INSERT INTO notes(id,workspace_id,title,body,restricted) VALUES(%s,%s,'Hidden','secret',true)""",
                (hidden_note, DEFAULT),
            )
            for dbid, wid, name in ((did, DEFAULT, 'Local DB'), (foreign_did, self.wid, 'Foreign DB')):
                c.execute(
                    """INSERT INTO workspace_databases(id,workspace_id,name,description,icon,properties,default_view)
                       VALUES(%s,%s,%s,'','i:table',%s::jsonb,'table')""",
                    (dbid, wid, name, json.dumps(props if wid == DEFAULT else [])),
                )
            for idx, title in enumerate(['100% done', '100x done', 'Under_score']):
                c.execute(
                    """INSERT INTO database_rows(id,database_id,workspace_id,note_id,title,values,position)
                       VALUES(%s,%s,%s,%s,%s,%s::jsonb,%s)""",
                    (str(uuid4()), did, DEFAULT, hidden_note if idx == 0 else None, title,
                     json.dumps({'status': 'One', 'num': 0}), idx),
                )
            c.execute(
                """INSERT INTO database_rows(id,database_id,workspace_id,title,values,position)
                   VALUES(%s,%s,%s,'Foreign row','{}'::jsonb,0)""",
                (str(uuid4()), foreign_did, self.wid),
            )
        ctx = self.ctx(self.viewer)
        schema = self.invoke(ctx, 'get_database_schema', database_id=did)
        self.assertEqual(schema['name'], 'Local DB')
        self.assertEqual(len(schema['schema_stamp']), 64)
        self.assertEqual(self.invoke(ctx, 'get_database_schema', database_id=foreign_did)['error'], 'unavailable')
        self.assertIsInstance(schema['rev'], int)
        self.assertIsInstance(schema['content_rev'], int)
        self.assertIn('views', schema)
        rows = self.invoke(ctx, 'query_database_rows', database_id=did, query=None, q=None,
                           filters=None, sorts=None, group_by=None, limit=None, offset=None)
        self.assertEqual([r['title'] for r in rows['rows']], ['100% done', '100x done', 'Under_score'])
        self.assertEqual(len(rows['schema_stamp']), 64)
        self.assertIsInstance(rows['rev'], int)
        self.assertIsInstance(rows['content_rev'], int)
        self.assertEqual(rows['matched_count'], 3)
        for row in rows['rows']:
            self.assertNotIn('note_id', row)
            self.assertIsInstance(row['rev'], int)
            self.assertEqual(len(row['row_stamp']), 64)
        self.assertNotIn(hidden_note, json.dumps(rows))
        self.assertNotIn(hidden_note, json.dumps(ctx.steps))
        # literal wildcard search
        wild = self.invoke(self.ctx(self.viewer), 'query_database_rows', database_id=did, query='%', q=None,
                           filters=None, sorts=None, group_by=None, limit=None, offset=None)
        self.assertEqual([r['title'] for r in wild['rows']], ['100% done'])
        under = self.invoke(self.ctx(self.viewer), 'query_database_rows', database_id=did, query='_', q=None,
                            filters=None, sorts=None, group_by=None, limit=None, offset=None)
        self.assertEqual([r['title'] for r in under['rows']], ['Under_score'])
        self.assertEqual(self.invoke(self.ctx(self.viewer), 'query_database_rows', database_id=foreign_did, query=None, q=None,
                                     filters=None, sorts=None, group_by=None, limit=None, offset=None)['error'], 'unavailable')
        # structured query compatibility
        structured = self.invoke(
            self.ctx(self.viewer), 'query_database_rows', database_id=did, query=None, q='100x done',
            filters=[{'field': 'num', 'op': 'gte', 'value': 0}],
            sorts=[{'field': 'title', 'direction': 'desc'}],
            group_by='status', limit=None, offset=None,
        )
        self.assertEqual(structured['matched_count'], 1)
        self.assertEqual(structured['group_totals'], [{'key': 'One', 'count': 1}])
        self.assertEqual([r['title'] for r in structured['rows']], ['100x done'])
        # pagination
        p1 = self.invoke(self.ctx(self.viewer), 'query_database_rows', database_id=did, query=None, q=None,
                         filters=None, sorts=None, group_by=None, limit=2, offset=None)
        self.assertEqual(len(p1['rows']), 2)
        self.assertEqual(p1['next_offset'], 2)
        # row stamp includes hidden note link internally and changes on value change
        before = rows['rows'][0]['row_stamp']
        with self.db() as c:
            c.execute("UPDATE database_rows SET values='{\"num\": 5}'::jsonb WHERE database_id=%s AND title='100%% done'", (did,))
        after = self.invoke(self.ctx(self.viewer), 'query_database_rows', database_id=did, query='100%', q=None,
                            filters=None, sorts=None, group_by=None, limit=None, offset=None)['rows'][0]['row_stamp']
        self.assertNotEqual(before, after)
        # membership loss blocks next read
        with self.db() as c:
            c.execute('DELETE FROM workspace_members WHERE workspace_id=%s AND user_id=%s', (DEFAULT, self.uid))
        with self.assertRaises(HTTPException):
            self.invoke(self.ctx(self.viewer), 'get_database_schema', database_id=did)
        # large payload returns explicit result_too_large rather than partial row/schema
        with self.db() as c:
            c.execute("INSERT INTO workspace_members VALUES(%s,%s,'viewer')", (DEFAULT, self.uid))
            big_props = []
            for i in range(30):
                big_props.append({'id': f'm{i}', 'name': f'M{i}', 'type': 'multi_select', 'options': []})
            big_did = str(uuid4())
            c.execute(
                """INSERT INTO workspace_databases(id,workspace_id,name,properties) VALUES(%s,%s,'Big',%s::jsonb)""",
                (big_did, DEFAULT, json.dumps(big_props)),
            )
            big_vals = {f'm{i}': [('x' * 60) + str(j) for j in range(20)] for i in range(30)}
            c.execute(
                """INSERT INTO database_rows(id,database_id,workspace_id,title,values,position)
                   VALUES(%s,%s,%s,'Big row',%s::jsonb,0)""",
                (str(uuid4()), big_did, DEFAULT, json.dumps(big_vals)),
            )
        out = self.invoke(self.ctx(self.viewer), 'query_database_rows', database_id=big_did, query=None, q=None,
                          filters=None, sorts=None, group_by=None, limit=None, offset=None)
        self.assertEqual(out.get('error'), 'result_too_large')

    def test_note_only_unsaved(self):
        with patch.object(agent,'_completion_turn',return_value={'text':'ok'}) as turn:
            self.ask('요약해줘',scope='note',draft_body='UNSAVED_CONTENT',draft_title='Draft')
            self.assertIn('UNSAVED_CONTENT',str(turn.call_args.args[2]['messages']))
