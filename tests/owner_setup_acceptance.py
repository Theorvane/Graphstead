"""Real-store setup acceptance in unique disposable PostgreSQL databases.

Run only inside the unique local acceptance stack. Passwords stay in memory.
"""
import base64
from concurrent.futures import ThreadPoolExecutor
import json
import os
import pathlib
import secrets
import subprocess
import sys
import uuid

from argon2 import PasswordHasher
from app.infra.storage import db


def scenario(mode):
    # A test-only connection factory points every application module at a real,
    # unique database on this disposable stack. No SQL or storage is mocked.
    import psycopg
    from psycopg.rows import dict_row
    from app.infra import storage
    global db
    def isolated_db():
        return psycopg.connect(host=os.getenv('DB_HOST', 'db'), dbname=os.environ['SYNTHETIC_DATABASE'], user='wiki', password=os.environ['DB_PASSWORD'], row_factory=dict_row)
    db = storage.db = isolated_db
    from fastapi.testclient import TestClient
    from app.main import app
    from app.workspace_migration import OWNER, POLICY_LOCK
    origin = os.environ['ORIGIN']
    password = secrets.token_urlsafe(24)
    checks = []

    def check(name, value):
        if not value:
            raise AssertionError(name)
        checks.append(name)

    def client():
        return TestClient(app, base_url=origin, headers={'Origin': origin})

    if mode == 'legacy-failed-start':
        from unittest.mock import patch
        from app.store import initialize
        from app.owner_setup import available
        try:
            with patch('app.store.s3', side_effect=RuntimeError('synthetic optional-store failure')):
                initialize()
            raise AssertionError('failure injection did not fail')
        except RuntimeError as error:
            check('startup_failed_after_database_commit', str(error) == 'synthetic optional-store failure')
        os.environ.pop('OWNER_PASSWORD_HASH_B64')
        with db() as c:
            check('failed_startup_env_latch_durable', not available(c, None))
        initialize()
        with db() as c:
            check('retry_without_env_never_reopens', not available(c, None))
        return checks

    with client() as browser:
        status = browser.get('/api/setup/status')
        check('boolean_only_no_store', status.json() == {'enabled': mode == 'fresh'} and status.headers['cache-control'] == 'no-store')
        if mode == 'legacy':
            with db() as c:
                check('legacy_placeholder_null', c.execute('SELECT password_hash FROM app_users WHERE id=%s', (OWNER,)).fetchone()['password_hash'] is None)
            response = browser.post('/api/login', json={'username': 'owner', 'password': os.environ['SYNTHETIC_PASSWORD']})
            check('legacy_environment_login_session', response.status_code == 200 and browser.get('/api/session').status_code == 200)
            check('legacy_no_setup', browser.post('/api/setup/bootstrap').status_code == 409)
            # Config removal after a successful startup cannot reopen enrollment.
            from app.owner_setup import available, initialize_setup
            initialize_setup(None)
            with db() as c:
                check('legacy_latch_survives_config_removal', not available(c, None))
            return checks

        body = {'username': 'synthetic-owner', 'password': password, 'confirmation': password}
        check('private_before_setup', browser.get('/api/notes').status_code == 401)
        challenge = browser.post('/api/setup/bootstrap')
        check('challenge_cookie_security', challenge.status_code == 200 and all(x in challenge.headers['set-cookie'].lower() for x in ('secure', 'httponly', 'samesite=strict')))
        csrf = challenge.json()['csrf']
        headers = {'X-CSRF': csrf}
        check('bad_origin', browser.post('/api/setup/owner', json=body, headers={**headers, 'Origin': 'https://evil.invalid'}).status_code == 403)
        check('bad_host', browser.post('/api/setup/owner', json=body, headers={**headers, 'Host': 'evil.invalid'}).status_code == 400)
        check('missing_csrf', browser.post('/api/setup/owner', json=body).status_code == 403)
        check('wrong_csrf', browser.post('/api/setup/owner', json=body, headers={'X-CSRF': 'wrong'}).status_code == 403)
        check('weak_password', browser.post('/api/setup/owner', json={**body, 'password': 'weak', 'confirmation': 'weak'}, headers=headers).status_code == 400)
        check('mismatch', browser.post('/api/setup/owner', json={**body, 'confirmation': password+'different'}, headers=headers).status_code == 400)
        for _ in range(6):
            check('setup_invalid_attempt_denied', browser.post('/api/setup/owner', json=body).status_code == 403)
        check('setup_rate_limit', browser.post('/api/setup/owner', json=body, headers=headers).status_code == 429)
        with db() as c:
            c.execute('DELETE FROM attempts')
        # Separate clients share a real DB, not process-local fake locks.
        racers = [client() for _ in range(4)]
        challenges = [r.post('/api/setup/bootstrap').json()['csrf'] for r in racers]
        with ThreadPoolExecutor(max_workers=4) as pool:
            responses = list(pool.map(lambda pair: pair[0].post('/api/setup/owner', json=body, headers={'X-CSRF': pair[1]}), zip(racers, challenges)))
        check('four_parallel_exactly_one_winner', sorted(r.status_code for r in responses) == [201, 409, 409, 409])
        winner = racers[next(i for i, r in enumerate(responses) if r.status_code == 201)]
        check('setup_authenticated_session', winner.get('/api/session').status_code == 200 and winner.get('/api/notes').status_code == 200)
        check('setup_session_cookie_security', all(x in responses[next(i for i,r in enumerate(responses) if r.status_code == 201)].headers['set-cookie'].lower() for x in ('secure','httponly','samesite=strict')))
        with db() as c:
            user = c.execute('SELECT * FROM app_users WHERE id=%s', (OWNER,)).fetchone()
            check('one_owner_argon2id', c.execute('SELECT count(*) AS n FROM app_users WHERE password_hash IS NOT NULL').fetchone()['n'] == 1 and user['password_hash'].startswith('$argon2id$v=19$m=65536,t=3,p=4$') and PasswordHasher().verify(user['password_hash'], password))
            check('default_private_workspace_owner', c.execute('SELECT role FROM workspace_members WHERE workspace_id=%s AND user_id=%s', (OWNER,OWNER)).fetchone()['role'] == 'owner')
        check('closed_status', browser.get('/api/setup/status').json() == {'enabled': False})
        check('second_request_rejected', browser.post('/api/setup/owner', json=body, headers=headers).status_code == 409)
        check('database_password_login', browser.post('/api/login', json={'username': body['username'], 'password': password}).status_code == 200)
        with db() as c:
            c.execute('DELETE FROM attempts')
        for _ in range(10):
            response = browser.post('/api/login', json={'username': 'missing', 'password': 'wrong'})
            check('login_attempt_denied', response.status_code == 401)
        check('login_rate_limit', browser.post('/api/login', json=body).status_code == 429)
        check('setup_shared_rate_limit', browser.post('/api/setup/owner', json=body, headers=headers).status_code == 429)
        for _ in range(10):
            check('closed_challenge_denied', browser.post('/api/setup/bootstrap', headers={'X-Real-IP':'synthetic-challenge'}).status_code == 409)
        check('challenge_rate_limit', browser.post('/api/setup/bootstrap', headers={'X-Real-IP':'synthetic-challenge'}).status_code == 429)
        with db() as c:
            c.execute('DELETE FROM sessions')
            c.execute('DELETE FROM workspace_members WHERE user_id=%s', (OWNER,))
            c.execute('DELETE FROM app_users WHERE id=%s', (OWNER,))
        check('account_deletion_never_reopens', browser.get('/api/setup/status').json() == {'enabled': False})
        for query in ('UPDATE owner_setup SET closed=false', 'DELETE FROM owner_setup', 'TRUNCATE owner_setup'):
            try:
                with db() as c:
                    c.execute(query)
                raise AssertionError('latch modification allowed')
            except Exception as error:
                check('permanent_latch_guard', 'setup' in str(error).lower())
        from app.owner_setup import initialize_setup
        initialize_setup(None)
        check('restart_and_failed_latch_mutation_stay_closed', browser.get('/api/setup/status').json() == {'enabled': False})
        for r in racers:
            r.close()
    return checks


if len(sys.argv) > 1:
    result = scenario(sys.argv[1])
    print('SETUP_RESULT='+json.dumps(result))
else:
    results = {}
    for mode in ('fresh', 'legacy', 'legacy-failed-start'):
        schema = 'synthetic_setup_'+uuid.uuid4().hex
        with db() as c:
            c.autocommit = True
            c.execute('CREATE DATABASE '+schema)
        env = {**os.environ, 'SYNTHETIC_DATABASE': schema}
        env.pop('OWNER_PASSWORD_HASH_B64', None)
        if mode.startswith('legacy'):
            env['SYNTHETIC_PASSWORD'] = secrets.token_urlsafe(24)
            env['OWNER_PASSWORD_HASH_B64'] = base64.b64encode(PasswordHasher().hash(env['SYNTHETIC_PASSWORD']).encode()).decode()
        try:
            output = subprocess.check_output([sys.executable, __file__, mode], env=env, text=True)
            results[mode] = json.loads(next(line.split('=',1)[1] for line in output.splitlines() if line.startswith('SETUP_RESULT=')))
        finally:
            with db() as c:
                c.autocommit = True
                c.execute('DROP DATABASE '+schema+' WITH (FORCE)')
    for raw in ('', 'broken', base64.b64encode(b'$argon2id$v=19$m=65536,t=3,p=4$partial').decode()):
        result = subprocess.run([sys.executable, '-c', 'import app.main'], env={**os.environ, 'OWNER_PASSWORD_HASH_B64': raw}, capture_output=True, text=True)
        assert result.returncode != 0 and 'Invalid owner password configuration' in result.stderr
    results['invalid_environment_startup'] = ['empty', 'malformed', 'partial']
    pathlib.Path('/tmp/owner-setup-report.json').write_text(json.dumps(results, indent=2))
    print('Real-store owner setup acceptance passed: '+str(sum(map(len, results.values())))+' checks')
