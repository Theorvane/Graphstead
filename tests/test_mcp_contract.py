"""Real disposable PostgreSQL + in-process HTTP MCP, not TLS/service acceptance."""
import asyncio
import ast
from pathlib import Path
from contextlib import asynccontextmanager
import hashlib
import inspect
import json
import os
from types import SimpleNamespace
import unittest
import uuid
import textwrap
from unittest.mock import patch

from fastapi.testclient import TestClient
from fastapi import HTTPException
from starlette.applications import Starlette
from starlette.routing import Mount
from mcp.types import Tool
# The staged script is copied alone into the fixture. Load only its pure
# contract definition, without executing its credential-reading entry point.
_tree = ast.parse(Path(__file__).with_name("stage_integration.py").read_text())
_contract = ast.Module(body=[node for node in _tree.body if
    isinstance(node, ast.FunctionDef) and node.name == "assert_discovery" or
    isinstance(node, ast.Assign) and any(isinstance(t, ast.Name) and t.id == "NAMES" for t in node.targets)], type_ignores=[])
exec(compile(_contract, "stage_integration_contract", "exec"))
from test_knowledge_sql import _KnowledgeDatabaseFixture
from app import access, organization
from app.workspace_migration import DEFAULT, OWNER

with patch.dict(os.environ, ORIGIN='https://fixture.invalid'):
    from app import mcp_surface as surface


class DiscoveryContract(unittest.TestCase):
    def test_exact_six_read_only_tools_and_no_template_tools(self):
        tools = asyncio.run(surface.mcp.list_tools())
        assert_discovery(tools)
        names = {tool.name for tool in tools}
        self.assertEqual(names, {'list_notes', 'search', 'read', 'backlinks', 'links', 'list_collections'})
        self.assertFalse(any('template' in name for name in names))

    def test_exact_schemas_and_annotation_mutations(self):
        tools = asyncio.run(surface.mcp.list_tools())
        assert_discovery(tools)
        for mutate in ('missing', 'write', 'annotation', 'input', 'output'):
            copy = [t.model_copy(deep=True) for t in tools]
            if mutate == 'missing': copy.pop()
            if mutate == 'write': copy.append(Tool(name='write', inputSchema={'type': 'object'}))
            if mutate == 'annotation': copy[0].annotations.readOnlyHint = False
            if mutate == 'input': copy[0].inputSchema['properties']['workspace_id'] = {'type': 'string'}
            if mutate == 'output': copy[0].outputSchema = {'type': 'object'}
            with self.subTest(mutate=mutate), self.assertRaises(AssertionError):
                assert_discovery(copy)


class MCPPostgres(_KnowledgeDatabaseFixture):
    def setUp(self):
        super().setUp()
        # PolicyBoundary owns a connection beyond a with-block and closes it.
        # The vector-adapting SQLFixture is for schema setup, not that lifecycle.
        self.patches.enter_context(patch.object(access, 'db', lambda: self.db().connection))
        for module in (surface, organization):
            self.patches.enter_context(patch.object(module, 'db', self.db))
        self.secret = 'synthetic-' + uuid.uuid4().hex
        self.tid = str(uuid.uuid4())
        self.wid = str(uuid.uuid4())
        self.foreign = str(uuid.uuid4())
        with self.db() as c:
            c.execute("INSERT INTO workspaces VALUES(%s,'Hidden workspace')", (self.wid,))
            c.execute("INSERT INTO notes(id,workspace_id,title,body) VALUES(%s,%s,'Hidden note','Hidden body')", (self.foreign, self.wid))
            c.execute("INSERT INTO mcp_tokens(id,label,token_hash,note_ids,scopes,expires,issuer_id,workspace_id) VALUES(%s,'fixture',%s,%s,ARRAY['read','search','links'],now()+interval '1 hour',%s,%s)", (self.tid, hashlib.sha256(self.secret.encode()).hexdigest(), [self.nid], OWNER, DEFAULT))
            c.execute("INSERT INTO collections(id,workspace_id,name) VALUES(%s,%s,'Visible collection'),(%s,%s,'Hidden collection')", (str(uuid.uuid4()), DEFAULT, str(uuid.uuid4()), self.wid))

    def context(self):
        return SimpleNamespace(request_context=SimpleNamespace(request=SimpleNamespace(headers={'authorization': 'Bearer '+self.secret})))

    def tool_data(self, fn):
        result = fn(self.context())
        self.assertEqual(result.structuredContent['trust'], 'untrusted_note_data')
        self.assertEqual(json.loads(result.content[0].text), result.structuredContent)
        return result.structuredContent['data']

    def snapshot(self):
        with self.db() as c:
            return {table: c.execute('SELECT row_to_json(t) AS row FROM '+table+' t ORDER BY row_to_json(t)::text').fetchall() for table in ('notes', 'versions', 'jobs', 'collections', 'collection_items', 'mcp_tokens', 'property_definitions', 'note_properties')}

    def test_note_and_workspace_scope_live_permissions_and_no_mutation(self):
        before = self.snapshot()
        self.assertEqual({str(n['id']) for n in self.tool_data(surface.list_notes)}, {self.nid})
        self.assertEqual(self.tool_data(surface.list_collections), [])
        self.assertEqual(self.snapshot(), before)
        with self.db() as c:
            c.execute("UPDATE mcp_tokens SET scope_type='workspace' WHERE id=%s", (self.tid,))
            # Even a direct share must not widen a workspace token.
            c.execute("INSERT INTO note_shares(note_id,user_id,role,created_by) VALUES(%s,%s,'viewer',%s)", (self.foreign, OWNER, OWNER))
        before = self.snapshot()
        self.assertEqual({str(n['id']) for n in self.tool_data(surface.list_notes)}, {self.nid})
        databases = self.tool_data(surface.list_collections)
        self.assertEqual([d['name'] for d in databases], ['Visible collection'])
        self.assertNotIn('Hidden', json.dumps(databases))
        self.assertEqual(self.snapshot(), before)
        with self.db() as c:
            c.execute('DELETE FROM workspace_members WHERE workspace_id=%s AND user_id=%s', (DEFAULT, OWNER))
        for fn in (surface.list_notes, surface.list_collections):
            with self.assertRaises(PermissionError): self.tool_data(fn)
        with self.db() as c:
            c.execute("INSERT INTO workspace_members VALUES(%s,%s,'owner')", (DEFAULT, OWNER))
        self.assertIsNone(surface.token_row({'authorization': 'Bearer '+self.secret}))

    def test_list_collections_counts_only_readable_linked_rows_and_canonical_options(self):
        did = str(uuid.uuid4())
        live, restricted, deleted = str(uuid.uuid4()), str(uuid.uuid4()), str(uuid.uuid4())
        viewer = str(uuid.uuid4())
        with self.db() as c:
            c.execute("INSERT INTO app_users(id,username) VALUES(%s,'dbviewer')", (viewer,))
            c.execute("INSERT INTO workspace_members VALUES(%s,%s,'viewer')", (DEFAULT, viewer))
            c.execute("UPDATE mcp_tokens SET scope_type='workspace', issuer_id=%s WHERE id=%s", (viewer, self.tid))
            c.execute(
                """INSERT INTO notes(id,workspace_id,title,body,restricted,deleted)
                   VALUES(%s,%s,'Live','a',false,false),(%s,%s,'Restricted','b',true,false),(%s,%s,'Deleted','c',false,true)""",
                (live, DEFAULT, restricted, DEFAULT, deleted, DEFAULT),
            )
            c.execute(
                """INSERT INTO collections(id,workspace_id,name,properties)
                   VALUES(%s,%s,'Scoped DB',%s::jsonb)""",
                (did, DEFAULT, json.dumps([{'id': 'status', 'name': 'Status', 'type': 'select', 'options': [
                    {'value': 'A', 'color': 'gray'}]}])),
            )
            c.execute(
                """INSERT INTO property_definitions(workspace_id,id,name,type,options)
                   VALUES(%s,'status','Status','select',%s::jsonb)""",
                (DEFAULT, json.dumps([{'value': 'A', 'color': 'gray'}, {'value': 'B', 'color': 'blue'}])),
            )
            for nid in (live, restricted, deleted):
                c.execute(
                    """INSERT INTO collection_items(id,collection_id,workspace_id,note_id,title,values,position)
                       VALUES(%s,%s,%s,%s,'linked','{}'::jsonb,0)""",
                    (str(uuid.uuid4()), did, DEFAULT, nid),
                )
            c.execute(
                """INSERT INTO collection_items(id,collection_id,workspace_id,title,values,position)
                   VALUES(%s,%s,%s,'unlinked','{}'::jsonb,1)""",
                (str(uuid.uuid4()), did, DEFAULT),
            )
        before = self.snapshot()
        data = self.tool_data(surface.list_collections)
        entry = next(d for d in data if d['id'] == did)
        self.assertEqual(entry['item_count'], 2)
        self.assertEqual(entry['document_count'], 1)
        self.assertIn('views', entry)
        self.assertEqual(entry['default_view_kind'], 'table')
        self.assertEqual([o['value'] for o in entry['properties'][0]['options']], ['A', 'B'])
        self.assertEqual(self.snapshot(), before)

    def test_readable_same_workspace_note_requires_token_allowlist(self):
        excluded = str(uuid.uuid4())
        with self.db() as c:
            c.execute("INSERT INTO notes(id,workspace_id,title,body) VALUES(%s,%s,'Same workspace excluded','Synthetic marker [[Synthetic]]')", (excluded, DEFAULT))
            c.execute("UPDATE notes SET body=body || '\n[[Same workspace excluded]]' WHERE id=%s", (self.nid,))
            row = c.execute('SELECT workspace_id,restricted,deleted FROM notes WHERE id=%s', (excluded,)).fetchone()
            self.assertEqual(str(row['workspace_id']), DEFAULT)
            self.assertFalse(row['restricted']); self.assertFalse(row['deleted'])
            c.execute("UPDATE mcp_tokens SET scope_type='workspace' WHERE id=%s", (self.tid,))
        ctx = self.context()
        before = self.snapshot()
        self.assertEqual({str(n['id']) for n in self.tool_data(surface.list_notes)}, {self.nid, excluded})
        self.assertEqual(surface.read(excluded, ctx).structuredContent['data']['id'], excluded)
        self.assertEqual({n['id'] for n in surface.search('Synthetic', ctx, mode='keyword').structuredContent['data']}, {self.nid, excluded})
        self.assertEqual({n['id'] for n in surface.links(self.nid, ctx).structuredContent['data']}, {excluded})
        self.assertEqual({n['id'] for n in surface.backlinks(self.nid, ctx).structuredContent['data']}, {excluded})
        self.assertEqual(self.snapshot(), before)
        with self.db() as c:
            c.execute("UPDATE mcp_tokens SET scope_type='notes' WHERE id=%s", (self.tid,))
        before = self.snapshot()
        self.assertEqual({str(n['id']) for n in self.tool_data(surface.list_notes)}, {self.nid}, 'note token must narrow otherwise-readable notes')
        self.assertEqual(surface.read(self.nid, ctx).structuredContent['data']['id'], self.nid)
        self.assertEqual({n['id'] for n in surface.search('Synthetic', ctx, mode='keyword').structuredContent['data']}, {self.nid})
        for fn in (surface.links, surface.backlinks):
            self.assertEqual(fn(self.nid, ctx).structuredContent['data'], [])
        for fn in (surface.read, surface.links, surface.backlinks):
            with self.assertRaises(HTTPException) as denied: fn(excluded, ctx)
            self.assertEqual(denied.exception.status_code, 404)
        self.assertEqual(self.snapshot(), before)

    def test_missing_allowlist_mutation_fails_actual_postgres_case(self):
        # Execute the real regression against a second isolated schema, replacing
        # only this method in memory; never edit the production source on disk.
        source = textwrap.dedent(inspect.getsource(access.AccessScope.ids))
        original = "allowlist={str(n) for n in token['note_ids']}"
        self.assertEqual(source.count(original), 1)
        namespace = {}
        exec(compile(source.replace(original, 'allowlist=None'), 'allowlist-negative-control', 'exec'), access.__dict__, namespace)
        result = unittest.TestResult()
        with patch.object(access.AccessScope, 'ids', namespace['ids']):
            MCPPostgres('test_readable_same_workspace_note_requires_token_allowlist').run(result)
        self.assertEqual(result.testsRun, 1)
        self.assertEqual(result.errors, [])
        self.assertEqual(len(result.failures), 1)
        self.assertIn('note token must narrow otherwise-readable notes', result.failures[0][1])

    def test_all_tools_are_non_mutating_and_deny_hidden_note(self):
        before = self.snapshot()
        ctx = self.context()
        results = [surface.list_notes(ctx), surface.list_collections(ctx),
                   surface.read(self.nid, ctx), surface.search('Synthetic', ctx, mode='keyword'),
                   surface.backlinks(self.nid, ctx), surface.links(self.nid, ctx)]
        for result in results:
            self.assertEqual(result.structuredContent['trust'], 'untrusted_note_data')
            self.assertEqual(json.loads(result.content[0].text), result.structuredContent)
            self.assertNotIn('Hidden', json.dumps(result.structuredContent))
        for fn in (surface.read, surface.backlinks, surface.links):
            with self.assertRaises(HTTPException) as denied: fn(self.foreign, ctx)
            self.assertEqual(denied.exception.status_code, 404)
        self.assertEqual(self.snapshot(), before)

    def test_note_restriction_scope_expiry_disabled_and_membership(self):
        uid = str(uuid.uuid4())
        with self.db() as c:
            c.execute("INSERT INTO app_users(id,username) VALUES(%s,'viewer')", (uid,))
            c.execute("INSERT INTO workspace_members VALUES(%s,%s,'viewer')", (DEFAULT, uid))
            c.execute('UPDATE mcp_tokens SET issuer_id=%s WHERE id=%s', (uid, self.tid))
            c.execute('UPDATE notes SET restricted=true WHERE id=%s', (self.nid,))
        self.assertEqual(self.tool_data(surface.list_notes), [])
        with self.db() as c:
            c.execute("INSERT INTO note_grants VALUES(%s,'user',%s)", (self.nid, uid))
        self.assertEqual([str(n['id']) for n in self.tool_data(surface.list_notes)], [self.nid])
        with self.db() as c: c.execute('DELETE FROM note_grants WHERE note_id=%s', (self.nid,))
        self.assertEqual(self.tool_data(surface.list_notes), [])
        # Neither a read-less token nor an expired/disabled issuer can use discovery helpers.
        for sql in ("UPDATE mcp_tokens SET scopes=ARRAY['search'] WHERE id=%s",
                    "UPDATE mcp_tokens SET scopes=ARRAY['read'],expires=now()-interval '1 second' WHERE id=%s"):
            with self.db() as c: c.execute(sql, (self.tid,))
            for fn in (surface.list_notes, surface.list_collections):
                with self.assertRaises(PermissionError): self.tool_data(fn)
        with self.db() as c:
            c.execute("UPDATE mcp_tokens SET expires=now()+interval '1 hour' WHERE id=%s", (self.tid,))
            c.execute('UPDATE app_users SET disabled=true WHERE id=%s', (uid,))
        self.assertIsNone(surface.token_row({'authorization': 'Bearer '+self.secret}))

    def test_http_initialize_discovery_auth_and_revocation(self):
        @asynccontextmanager
        async def lifespan(app):
            async with surface.mcp.session_manager.run(): yield
        app = Starlette(routes=[Mount('/mcp', app=surface.surface)], lifespan=lifespan)
        app.add_middleware(access.PolicyBoundary)
        headers = {'Authorization': 'Bearer '+self.secret, 'Accept': 'application/json, text/event-stream'}
        with TestClient(app, base_url=surface.origin) as client:
            def rpc(method, params=None, auth=headers):
                return client.post('/mcp/', headers=auth, json={'jsonrpc': '2.0', 'id': 1, 'method': method, 'params': params or {}})
            for auth in ({'Accept': headers['Accept']}, {**headers, 'Authorization': 'Bearer invalid'}):
                self.assertEqual(rpc('tools/list', auth=auth).status_code, 401)
            init = rpc('initialize', {'protocolVersion': '2024-11-05', 'capabilities': {}, 'clientInfo': {'name': 'synthetic', 'version': '1'}})
            self.assertEqual(init.status_code, 200)
            listed = rpc('tools/list')
            self.assertEqual(listed.status_code, 200)
            self.assertEqual(listed.headers['cache-control'], 'no-store')
            assert_discovery([Tool.model_validate(t) for t in listed.json()['result']['tools']])
            before = self.snapshot()
            for name in ('list_notes', 'list_collections'):
                response = rpc('tools/call', {'name': name, 'arguments': {}})
                self.assertEqual(response.status_code, 200)
                result = response.json()['result']
                self.assertFalse(result.get('isError', False))
                self.assertEqual(result['structuredContent']['trust'], 'untrusted_note_data')
                self.assertNotIn('Hidden', json.dumps(result))
            self.assertEqual(self.snapshot(), before)
            with self.db() as c: c.execute('UPDATE mcp_tokens SET revoked=true WHERE id=%s', (self.tid,))
            for method in ('initialize', 'tools/list', 'tools/call'):
                self.assertEqual(rpc(method).status_code, 401)
