"""Exact public setup contract; production ASGI + isolated PostgreSQL SQL.

No Docker/TLS/S3/Neo4j/model. Vector type/extension and optional stores are
explicit fixtures. The standalone harness scenario itself remains unchanged.
"""
import ast
import base64
import importlib.util
import json
import os
from pathlib import Path
import secrets
import sys
import unittest
from unittest.mock import MagicMock, patch
import uuid

from argon2 import PasswordHasher
from fastapi.staticfiles import StaticFiles
from fastapi.testclient import TestClient
from mcp.server.fastmcp import FastMCP
import httpx
import psycopg
from app import access, auth_settings, owner_setup, store
from test_knowledge_sql import SQLFixture, _KnowledgeDatabaseFixture


def harness_definitions():
    # The staged file is a standalone script with a database-creating entrypoint.
    # Load its imports and function definitions only, not that entrypoint.
    path=Path(__file__).with_name('owner_setup_acceptance.py')
    tree=ast.parse(path.read_text())
    namespace={'__file__':str(path), '__name__':'setup_contract_fixture'}
    pure=ast.Module(body=[n for n in tree.body if isinstance(n,(ast.Import,ast.ImportFrom,ast.FunctionDef))],type_ignores=[])
    exec(compile(pure,str(path),'exec'),namespace)
    return namespace


class ExactStatusDiagnostics(unittest.TestCase):
    def test_exact_schema_status_cache_and_private_failure_diagnostics(self):
        check=harness_definitions()['exact_setup_status']
        good={'enabled':True,'signup_enabled':False}
        self.assertTrue(check(httpx.Response(200,json=good,headers={'cache-control':'no-store'}),enabled=True))
        secret='synthetic-private-response-cookie'
        mutations=[(200,{'enabled':True},'no-store'),
            (200,{**good,'private':secret},'no-store'),(200,{**good,'enabled':1},'no-store'),
            (200,{**good,'signup_enabled':True},'no-store'),(200,[], 'no-store'),
            (403,good,'no-store'),(200,good,'public'),(200,good,None)]
        for status,body,cache in mutations:
            response=httpx.Response(status,json=body,headers={'cache-control':cache or secret,'set-cookie':secret})
            with self.subTest(status=status,cache=cache),self.assertRaises(AssertionError) as caught:
                check(response,enabled=True)
            message=str(caught.exception)
            self.assertNotIn(secret,message);self.assertNotIn('private"',message)
            diagnostic=json.loads(message.split(' ',1)[1])
            self.assertEqual(set(diagnostic),{'http_status','cache_policy','json_shape','matches_expected'})
        with self.assertRaises(AssertionError) as caught:
            check(httpx.Response(200,text=secret,headers={'cache-control':'no-store'}),enabled=True)
        self.assertNotIn(secret,str(caught.exception))


class LifecycleSQL(SQLFixture):
    def execute(self,sql,args=None):
        if sql=='CREATE EXTENSION IF NOT EXISTS vector':sql='SELECT 1'
        return super().execute(sql,args)
    def close(self):self.connection.close()


class SetupContractPostgres(_KnowledgeDatabaseFixture):
    def setUp(self):
        super().setUp()
        self.addCleanup(self.patches.close)
        self.patches.enter_context(patch.dict(os.environ,{'ORIGIN':'https://fixture.invalid',
            'DB_PASSWORD':'synthetic-unused-fixture-password'}))
        from app import mcp_surface
        from app.infra import storage
        for module in (store,access,owner_setup,auth_settings,mcp_surface,storage):
            self.patches.enter_context(patch.object(module,'db',self.lifecycle_db))
        optional_s3=MagicMock()
        self.patches.enter_context(patch.object(store,'s3',return_value=optional_s3))
        self.patches.enter_context(patch.object(store,'graph',return_value=MagicMock()))
        # Route only the standalone scenario's explicit synthetic-db factory to
        # this schema. All connections still execute real PostgreSQL SQL.
        connect=psycopg.connect
        def route_connection(*args,**kwargs):
            if kwargs.get('dbname')=='setup_contract_fixture':return self.lifecycle_db()
            return connect(*args,**kwargs)
        self.patches.enter_context(patch.object(psycopg,'connect',side_effect=route_connection))
        self.namespace=harness_definitions()

    def lifecycle_db(self):return LifecycleSQL(self.db().connection)

    def load_main(self):
        name='app._setup_contract_'+uuid.uuid4().hex
        spec=importlib.util.spec_from_file_location(name,Path(store.__file__).with_name('main.py'))
        module=importlib.util.module_from_spec(spec)
        class NoStaticCheck(StaticFiles):
            def __init__(self,*args,**kwargs):kwargs['check_dir']=False;super().__init__(*args,**kwargs)
        with patch('fastapi.staticfiles.StaticFiles',NoStaticCheck):
            sys.modules[name]=module
            try:spec.loader.exec_module(module)
            finally:sys.modules.pop(name,None)
        # MCP is not exercised here. Each application lifespan needs a fresh
        # single-use manager; do not mutate the shared production MCP singleton.
        manager=FastMCP('Setup contract fixture',stateless_http=True)
        manager.streamable_http_app()
        module.mcp=manager
        return module

    def run_harness(self,mode):
        env={'ORIGIN':'https://fixture.invalid','SYNTHETIC_DATABASE':'setup_contract_fixture'}
        if mode.startswith('legacy'):
            env['SYNTHETIC_PASSWORD']=secrets.token_urlsafe(9)[:11]
            env['OWNER_PASSWORD_HASH_B64']=base64.b64encode(PasswordHasher().hash(env['SYNTHETIC_PASSWORD']).encode()).decode()
        with patch.dict(os.environ,env):
            if not mode.startswith('legacy'):os.environ.pop('OWNER_PASSWORD_HASH_B64',None)
            main=self.load_main()
            with patch.dict(sys.modules,{'app.main':main}):
                result=self.namespace['scenario'](mode)
        self.assertTrue(result)
        return result

    def test_fresh_complete_harness_security_and_permanent_latch(self):
        checks=self.run_harness('fresh')
        for label in ('boolean_only_no_store','bad_origin','bad_host','missing_csrf','wrong_csrf',
                'eleven_character_password_rejected','setup_rate_limit','twelve_character_password_one_parallel_winner',
                'setup_authenticated_session','closed_status','account_deletion_never_reopens',
                'restart_and_failed_latch_mutation_stay_closed','credential_canary_absent_from_validation_logs'):
            self.assertIn(label,checks)

    def test_legacy_complete_harness(self):
        self.assertIn('legacy_environment_login_session',self.run_harness('legacy'))

    def test_failed_start_harness(self):
        self.assertIn('retry_without_env_never_reopens',self.run_harness('legacy-failed-start'))

    def test_malformed_state_harness(self):
        self.assertIn('malformed_config_never_reopens_existing_latch',self.run_harness('malformed-inner-state'))

    def test_signup_toggle_is_exact_public_read_only_and_hidden_during_setup(self):
        with patch.dict(os.environ,{'ORIGIN':'https://fixture.invalid'}):
            os.environ.pop('OWNER_PASSWORD_HASH_B64',None)
            main=self.load_main()
        check=self.namespace['exact_setup_status']
        client=TestClient(main.app,base_url=main.ORIGIN)
        with client:
            for closed in (False,True):
                if closed:owner_setup.initialize_setup('synthetic-configured-owner')
                for signup in (False,True):
                    with self.lifecycle_db() as c:
                        c.execute('UPDATE auth_settings SET signup_enabled=%s WHERE id=1',(signup,))
                        before={table:c.execute('SELECT row_to_json(t) AS row FROM '+table+' t').fetchall() for table in ('owner_setup','auth_settings','app_users','sessions','setup_challenges','notes','versions','jobs')}
                    response=client.get('/api/setup/status')
                    self.assertTrue(check(response,enabled=not closed,signup_enabled=closed and signup))
                    with self.lifecycle_db() as c:
                        after={table:c.execute('SELECT row_to_json(t) AS row FROM '+table+' t').fetchall() for table in before}
                    self.assertEqual(before,after)
