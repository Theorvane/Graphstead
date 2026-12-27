"""One-time owner enrollment. No credentials leave process memory or PostgreSQL."""
import base64
import contextlib
import os
import re
import secrets

from argon2 import PasswordHasher, extract_parameters, Type
from argon2.exceptions import VerifyMismatchError
from fastapi import HTTPException
from fastapi.responses import JSONResponse

from .infra.storage import db
from .workspace_migration import OWNER, DEFAULT, POLICY_LOCK

ph = PasswordHasher()


def environment_hash():
    """Absent is fresh; empty/partial/malformed configured values fail startup."""
    if 'OWNER_PASSWORD_HASH_B64' not in os.environ:
        return None
    try:
        raw = os.environ['OWNER_PASSWORD_HASH_B64']
        if len(raw) > 512:
            raise ValueError()
        encoded = base64.b64decode(raw, validate=True).decode('ascii')
        if not re.fullmatch(r'\$argon2id\$v=19\$m=65536,t=3,p=4\$[A-Za-z0-9+/]{22}\$[A-Za-z0-9+/]{43}', encoded):
            raise ValueError()
        params = extract_parameters(encoded)
        if params.type != Type.ID or params.salt_len != 16 or params.hash_len != 32:
            raise ValueError()
        # PHC fields are unpadded Base64. Shape/length alone does not reject
        # nonzero unused bits, which libargon2 rejects as an invalid encoding.
        for field in encoded.split('$')[-2:]:
            decoded = base64.b64decode(field + '=' * (-len(field) % 4), validate=True)
            if base64.b64encode(decoded).decode().rstrip('=') != field:
                raise ValueError()
        # Use the established decoder/verifier after bounding the exact cost
        # profile above. A password mismatch is the expected valid-record result;
        # decoding/verification errors must stop startup before the latch changes.
        try:
            ph.verify(encoded, secrets.token_bytes(32))
        except VerifyMismatchError:
            pass
        return encoded
    except Exception:
        raise RuntimeError('Invalid owner password configuration') from None


def migrate_owner_setup(c):
    c.execute('SELECT pg_advisory_xact_lock(%s)', (POLICY_LOCK,))
    c.execute("""
      CREATE TABLE owner_setup(id int PRIMARY KEY CHECK(id=1),closed boolean NOT NULL);
      INSERT INTO owner_setup VALUES(1,EXISTS(SELECT 1 FROM app_users WHERE password_hash IS NOT NULL));
      CREATE TABLE setup_challenges(token text PRIMARY KEY,csrf text NOT NULL,expires timestamptz NOT NULL);
      CREATE FUNCTION guard_setup_latch() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF TG_OP IN ('DELETE','TRUNCATE') THEN RAISE EXCEPTION 'Owner setup latch is permanent'; END IF;
        IF OLD.closed AND NOT NEW.closed THEN RAISE EXCEPTION 'Owner setup is permanently closed'; END IF;
        RETURN NEW;
      END $$;
      CREATE TRIGGER permanent_setup BEFORE UPDATE OR DELETE ON owner_setup
        FOR EACH ROW EXECUTE FUNCTION guard_setup_latch();
      CREATE TRIGGER permanent_setup_truncate BEFORE TRUNCATE ON owner_setup
        FOR EACH STATEMENT EXECUTE FUNCTION guard_setup_latch();
      CREATE FUNCTION close_owner_setup() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        PERFORM pg_advisory_xact_lock(1737001);
        IF (TG_OP <> 'DELETE' AND NEW.password_hash IS NOT NULL)
          OR (TG_OP <> 'INSERT' AND OLD.password_hash IS NOT NULL) THEN
          UPDATE owner_setup SET closed=true WHERE id=1 AND NOT closed;
        END IF;
        IF TG_OP='DELETE' THEN RETURN OLD; END IF;
        RETURN NEW;
      END $$;
      CREATE TRIGGER close_setup_credentials BEFORE INSERT OR UPDATE OR DELETE ON app_users
        FOR EACH ROW EXECUTE FUNCTION close_owner_setup();
    """)


def initialize_setup(encoded, connection=None):
    with (contextlib.nullcontext(connection) if connection is not None else db()) as c:
        c.execute('SELECT pg_advisory_xact_lock(%s)', (POLICY_LOCK,))
        if encoded is not None:
            c.execute('UPDATE owner_setup SET closed=true WHERE id=1 AND NOT closed')
        # Missing latch is never treated as fresh.
        if not c.execute('SELECT 1 FROM owner_setup WHERE id=1').fetchone():
            raise RuntimeError('Owner setup state unavailable')


def available(c, encoded):
    row = c.execute('SELECT closed FROM owner_setup WHERE id=1').fetchone()
    return bool(row and not row['closed'] and encoded is None and not c.execute(
        'SELECT 1 FROM app_users WHERE password_hash IS NOT NULL LIMIT 1').fetchone())


def throttle(request, key='auth'):
    # Shared durable budget for login, challenge issuance and setup. Serialize
    # admission so concurrent requests cannot all pass an unlocked count.
    ip = request.headers.get('x-real-ip', request.client.host)
    with db() as c:
        c.execute('SELECT pg_advisory_xact_lock(1733,2)')
        c.execute("DELETE FROM attempts WHERE at<now()-interval '10 minutes'")
        if c.execute('SELECT count(*) AS n FROM attempts WHERE ip=%s', (key+':'+ip,)).fetchone()['n'] >= 10:
            raise HTTPException(429, 'Try again after ten minutes')
        c.execute('INSERT INTO attempts(ip) VALUES(%s)', (key+':'+ip,))


def credentials(body):
    if set(body) != {'username', 'password', 'confirmation'}:
        raise HTTPException(400, 'Username, password and confirmation required')
    username, password, confirmation = (body[k] for k in ('username', 'password', 'confirmation'))
    if not isinstance(username, str) or not re.fullmatch(r'[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}', username):
        raise HTTPException(400, 'Username must contain 1–64 letters, numbers, dots, underscores or hyphens')
    if not isinstance(password, str) or not 12 <= len(password) <= 1024 or '\0' in password:
        raise HTTPException(400, 'Password must contain 12–1024 characters without NUL')
    try:
        matches = isinstance(confirmation, str) and secrets.compare_digest(password.encode(), confirmation.encode())
    except UnicodeError:
        raise HTTPException(400, 'Invalid password encoding') from None
    if not matches:
        raise HTTPException(400, 'Passwords do not match')
    return username, password


def register(app, origin, encoded, digest, version):
    def provenance(request):
        if request.headers.get('origin') != origin:
            raise HTTPException(403, 'Origin denied')

    # Import at module scope is unnecessary for the pure validation helpers.
    from fastapi import Request

    @app.get('/api/setup/status')
    def status():
        from .auth_settings import signup_enabled
        with db() as c:
            setup_open = available(c, encoded)
            return {'enabled': setup_open, 'signup_enabled': (not setup_open) and signup_enabled(c)}

    @app.post('/api/setup/bootstrap')
    def bootstrap(request: Request):
        provenance(request)
        throttle(request, 'setup-bootstrap')
        token, csrf = secrets.token_urlsafe(32), secrets.token_urlsafe(32)
        with db() as c:
            c.execute('SELECT pg_advisory_xact_lock(%s)', (POLICY_LOCK,))
            if not available(c, encoded):
                raise HTTPException(409, 'Owner setup is closed. Sign in with your existing account.')
            c.execute('DELETE FROM setup_challenges WHERE expires<now()')
            c.execute("INSERT INTO setup_challenges VALUES(%s,%s,now()+interval '10 minutes')", (digest(token), digest(csrf)))
        response = JSONResponse({'csrf': csrf})
        response.set_cookie('__Host-wiki-setup', token, secure=True, httponly=True, samesite='strict', max_age=600, path='/')
        return response

    @app.post('/api/setup/owner')
    def setup(request: Request, body: dict):
        provenance(request)
        throttle(request)
        token = digest(request.cookies.get('__Host-wiki-setup', ''))
        csrf = digest(request.headers.get('x-csrf', ''))
        # Validate challenge before expensive hashing; recheck and consume under
        # the enrollment lock. Failed validation never changes the durable latch.
        with db() as c:
            if not available(c, encoded):
                raise HTTPException(409, 'Owner setup is closed. Sign in with your existing account.')
            if not c.execute('SELECT 1 FROM setup_challenges WHERE token=%s AND csrf=%s AND expires>clock_timestamp()', (token, csrf)).fetchone():
                raise HTTPException(403, 'CSRF validation failed')
        username, password = credentials(body)
        password_hash = ph.hash(password)
        session_token, session_csrf = secrets.token_urlsafe(32), secrets.token_urlsafe(32)
        with db() as c:
            c.execute('SELECT pg_advisory_xact_lock(%s)', (POLICY_LOCK,))
            if not available(c, encoded):
                raise HTTPException(409, 'Owner setup is closed. Sign in with your existing account.')
            if not c.execute('DELETE FROM setup_challenges WHERE token=%s AND csrf=%s AND expires>clock_timestamp() RETURNING token', (token, csrf)).fetchone():
                raise HTTPException(403, 'CSRF validation failed')
            if c.execute('SELECT 1 FROM app_users WHERE username=%s AND id<>%s', (username, OWNER)).fetchone():
                raise HTTPException(409, 'Username unavailable')
            c.execute('UPDATE owner_setup SET closed=true WHERE id=1')
            c.execute('''INSERT INTO app_users(id,username,display_name,password_hash) VALUES(%s,%s,%s,%s)
              ON CONFLICT(id) DO UPDATE SET username=excluded.username,display_name=excluded.display_name,
              password_hash=excluded.password_hash,disabled=false''', (OWNER, username, username, password_hash))
            c.execute('INSERT INTO workspaces(id,name) VALUES(%s,%s) ON CONFLICT DO NOTHING', (DEFAULT, 'Private workspace'))
            c.execute("INSERT INTO workspace_members VALUES(%s,%s,'owner') ON CONFLICT(workspace_id,user_id) DO UPDATE SET role='owner'", (DEFAULT, OWNER))
            c.execute('DELETE FROM setup_challenges')
            c.execute("INSERT INTO sessions(token,csrf,expires,user_id) VALUES(%s,%s,now()+interval '12 hours',%s)", (digest(session_token), session_csrf, OWNER))
            request.state.policy_version = version(c)
            request.state.auth_session = digest(session_token)
        response = JSONResponse(
            {
                'csrf': session_csrf,
                'user': {'id': OWNER, 'username': username, 'display_name': username, 'is_admin': True},
                'workspace_id': DEFAULT,
                'role': 'owner',
            },
            status_code=201,
        )
        response.set_cookie('__Host-wiki', session_token, secure=True, httponly=True, samesite='strict', max_age=43200, path='/')
        response.delete_cookie('__Host-wiki-setup', secure=True, httponly=True, samesite='strict', path='/')
        return response
