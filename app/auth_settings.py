"""Standard self-signup, admin signup toggle, and note-level sharing schema."""
import re
import secrets
import uuid

from fastapi import HTTPException
from fastapi.responses import JSONResponse

from .infra.storage import db
from .workspace_migration import OWNER, POLICY_LOCK


def migrate_auth_and_sharing(c):
    c.execute('SELECT pg_advisory_xact_lock(%s)', (POLICY_LOCK,))
    c.execute("""
      CREATE TABLE IF NOT EXISTS auth_settings(
        id int PRIMARY KEY CHECK(id=1),
        signup_enabled boolean NOT NULL DEFAULT false,
        rev bigint NOT NULL DEFAULT 1
      );
      INSERT INTO auth_settings(id,signup_enabled) VALUES(1,false) ON CONFLICT DO NOTHING;

      CREATE TABLE IF NOT EXISTS note_shares(
        note_id uuid NOT NULL REFERENCES notes(id) ON DELETE CASCADE,
        user_id uuid NOT NULL REFERENCES app_users(id) ON DELETE CASCADE,
        role text NOT NULL CHECK(role IN ('viewer','editor')),
        created_by uuid NOT NULL REFERENCES app_users(id),
        created timestamptz NOT NULL DEFAULT now(),
        PRIMARY KEY(note_id,user_id)
      );
      CREATE INDEX IF NOT EXISTS note_shares_user_idx ON note_shares(user_id);

      ALTER TABLE mcp_tokens ADD COLUMN IF NOT EXISTS scope_type text NOT NULL DEFAULT 'notes';
    """)
    if not c.execute(
        "SELECT 1 FROM pg_constraint WHERE conname='mcp_tokens_scope_type_check'"
    ).fetchone():
        c.execute(
            "ALTER TABLE mcp_tokens ADD CONSTRAINT mcp_tokens_scope_type_check CHECK(scope_type IN ('notes','workspace'))"
        )
    if not c.execute(
        "SELECT 1 FROM pg_trigger WHERE tgname='access_changed' AND tgrelid='note_shares'::regclass"
    ).fetchone():
        c.execute(
            "CREATE TRIGGER access_changed BEFORE INSERT OR UPDATE OR DELETE ON note_shares "
            "FOR EACH STATEMENT EXECUTE FUNCTION bump_access_version()"
        )


def signup_enabled(connection=None) -> bool:
    if connection is None:
        with db() as c:
            return signup_enabled(c)
    row = connection.execute('SELECT signup_enabled FROM auth_settings WHERE id=1').fetchone()
    return bool(row and row['signup_enabled'])


def get_auth_settings(connection=None) -> dict:
    if connection is None:
        with db() as c:
            return get_auth_settings(c)
    row = connection.execute('SELECT signup_enabled, rev FROM auth_settings WHERE id=1').fetchone()
    if not row:
        return {'signup_enabled': False, 'rev': 1}
    return {'signup_enabled': bool(row['signup_enabled']), 'rev': int(row['rev'])}


def update_auth_settings(c, enabled, expected_rev) -> dict:
    if type(enabled) is not bool:
        raise ValueError('signup_enabled must be a boolean')
    row = c.execute('SELECT signup_enabled, rev FROM auth_settings WHERE id=1 FOR UPDATE').fetchone()
    if not row:
        raise RuntimeError('Auth settings unavailable')
    if expected_rev is not None and int(expected_rev) != int(row['rev']):
        raise RuntimeError('Revision conflict; reload before saving')
    next_rev = int(row['rev']) + 1
    c.execute(
        'UPDATE auth_settings SET signup_enabled=%s, rev=%s WHERE id=1',
        (enabled, next_rev),
    )
    return {'signup_enabled': enabled, 'rev': next_rev}


def validate_signup(body: dict):
    allowed = {'username', 'password', 'confirmation', 'display_name'}
    if not isinstance(body, dict) or not {'username', 'password', 'confirmation'} <= set(body) or set(body) - allowed:
        raise HTTPException(400, 'Username, password and confirmation required')
    username = body.get('username')
    password = body.get('password')
    confirmation = body.get('confirmation')
    display_name = body.get('display_name')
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
    if display_name is None or display_name == '':
        clean_display = username
    elif isinstance(display_name, str) and display_name.strip() and len(display_name.strip()) <= 100:
        clean_display = display_name.strip()
    else:
        raise HTTPException(400, 'Display name requires 1–100 characters')
    return username, password, clean_display


def register_signup(app, origin, owner_hash, ph, digest, version):
    from fastapi import Request
    from . import owner_setup

    @app.post('/api/signup')
    def signup(request: Request, body: dict):
        if request.headers.get('origin') != origin:
            raise HTTPException(403, 'Origin denied')
        owner_setup.throttle(request, 'signup')
        username, password, display_name = validate_signup(body)
        password_hash = ph.hash(password)
        uid = str(uuid.uuid4())
        wid = str(uuid.uuid4())
        session_token = secrets.token_urlsafe(32)
        session_csrf = secrets.token_urlsafe(32)
        with db() as c:
            c.execute('SELECT pg_advisory_xact_lock(%s)', (POLICY_LOCK,))
            if owner_setup.available(c, owner_hash):
                raise HTTPException(409, 'Complete initial owner setup before registering users')
            if not signup_enabled(c):
                raise HTTPException(403, 'Sign-up is disabled by the administrator')
            if c.execute('SELECT 1 FROM app_users WHERE lower(username)=lower(%s)', (username,)).fetchone():
                raise HTTPException(409, 'Username already exists')
            c.execute(
                'INSERT INTO app_users(id,username,display_name,password_hash) VALUES(%s,%s,%s,%s)',
                (uid, username, display_name, password_hash),
            )
            c.execute('INSERT INTO workspaces(id,name) VALUES(%s,%s)', (wid, f'{display_name} Workspace'))
            c.execute("INSERT INTO workspace_members VALUES(%s,%s,'owner')", (wid, uid))
            c.execute("DELETE FROM sessions WHERE expires<now()")
            c.execute(
                "INSERT INTO sessions(token,csrf,expires,user_id) VALUES(%s,%s,now()+interval '12 hours',%s)",
                (digest(session_token), session_csrf, uid),
            )
            request.state.policy_version = version(c)
            request.state.auth_session = digest(session_token)
        response = JSONResponse(
            {
                'csrf': session_csrf,
                'user': {'id': uid, 'username': username, 'display_name': display_name, 'is_admin': uid == OWNER},
                'workspace_id': wid,
                'role': 'owner',
            },
            status_code=201,
        )
        response.set_cookie(
            '__Host-wiki',
            session_token,
            secure=True,
            httponly=True,
            samesite='strict',
            max_age=43200,
            path='/',
        )
        return response
