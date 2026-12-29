"""Workspace-owner generation controls; stage data is never a payload API."""
from uuid import uuid4
from fastapi import HTTPException
from .access import version
from .store import db, embedding_version
from . import index_generations as generations
from .workspace_migration import POLICY_LOCK
from .infra.embedding_runtime import batch_size
from .infra import embedding_provider as provider
from .llm.security import SecurityError


def authorize(scope, c):
    scope.authenticate(c); scope.admin(c)
    # Transaction-start now() cannot detect expiry during a slow source/hash
    # validation or publication. Recheck live time at the commit boundary.
    session = (scope.state or {}).get('auth_session')
    if session and not c.execute('SELECT 1 FROM sessions WHERE token=%s AND user_id=%s AND expires>clock_timestamp()',
                                 (session, scope.principal.user_id)).fetchone():
        raise HTTPException(401, 'Login required')


def queue_sources(c, wid):
    c.execute('''INSERT INTO jobs(note_id,wanted) SELECT id,rev FROM notes WHERE workspace_id=%s
      ON CONFLICT(note_id) DO UPDATE SET wanted=excluded.wanted,attempts=0,error=NULL,next_try=now()''', (wid,))


def _external_model_for(c, wid):
    try:
        external, model = provider.workspace_model_version(c, wid)
    except SecurityError:
        raise HTTPException(503, 'embedding_settings_unreadable') from None
    return model if external else None


def status(scope):
    # Authenticate and sample the policy epoch without holding POLICY_LOCK
    # during local model fingerprint I/O.
    with db() as c:
        c.execute("SET LOCAL lock_timeout='3s'")
        c.execute("SET LOCAL statement_timeout='30s'")
        c.execute('SELECT pg_advisory_xact_lock_shared(%s)', (POLICY_LOCK,))
        authorize(scope, c)
        policy_version = version(c)
        external_model = _external_model_for(c, scope.principal.workspace_id)
    if external_model is not None:
        local_models = {}
        candidate_model = external_model
    else:
        try: local_models = {str(profile):embedding_version(profile=profile) for profile in (8,16,32)}
        except (OSError, RuntimeError): local_models = {}
        candidate_model = None
    with db() as c:
        c.execute("SET LOCAL lock_timeout='3s'")
        c.execute("SET LOCAL statement_timeout='30s'")
        c.execute('SELECT pg_advisory_xact_lock_shared(%s)', (POLICY_LOCK,))
        authorize(scope, c)
        if version(c) != policy_version: raise HTTPException(409, 'Access changed; retry request')
        wid = scope.principal.workspace_id
        if _external_model_for(c, wid) != external_model:
            raise HTTPException(409, 'Access changed; retry request')
        current = generations.active(c, wid)
        readable = scope.ids(c)
        rows = c.execute('''SELECT g.id,g.model_version,g.batch_size,g.status,g.created,g.published,
          count(s.note_id) FILTER(WHERE s.note_id=ANY(%s::uuid[])) AS staged
          FROM index_generations g LEFT JOIN index_generation_sources s ON s.generation_id=g.id
          WHERE g.workspace_id=%s GROUP BY g.id ORDER BY g.created''', (readable,wid)).fetchall()
        authorize(scope, c); scope.stamp(c)
        return {'active': current['id'] if current else None, 'generations': rows, 'local_model_versions': local_models,
                'candidate_model_version': candidate_model,
                'limits': {'generations': generations.MAX_GENERATIONS, 'notes': generations.MAX_NOTES, 'source_bytes': generations.MAX_BYTES}}


def control(body, scope):
    action = body.get('action')
    if action not in ('build', 'publish', 'rollback', 'discard'):
        raise ValueError('Generation action must be build/publish/rollback/discard')
    wid = scope.principal.workspace_id
    requested_profile = body.get('batch_size')
    # SQL-only preflight determines the model profile before local file I/O.
    profile = None
    model = None
    needs_local_model = False
    with db() as c:
        c.execute("SET LOCAL lock_timeout='3s'")
        c.execute("SET LOCAL statement_timeout='30s'")
        c.execute('SELECT pg_advisory_xact_lock_shared(%s)', (POLICY_LOCK,))
        authorize(scope, c)
        policy_version = version(c)
        external_model = _external_model_for(c, wid)
        if action == 'build':
            try: profile = batch_size(requested_profile)
            except RuntimeError: profile = None
            if external_model is not None:
                model = external_model
            else:
                needs_local_model = True
        elif action in ('publish', 'rollback'):
            try: candidate = str(generations.UUID(str(body.get('generation_id'))))
            except ValueError: candidate = None
            if candidate is not None:
                expected = 'building' if action == 'publish' else 'retired'
                selected = c.execute('SELECT status,batch_size,model_version FROM index_generations WHERE id=%s AND workspace_id=%s',
                                     (candidate, wid)).fetchone()
                if selected and selected['status'] == expected:
                    profile = selected['batch_size']
                    selected_model = selected.get('model_version') if hasattr(selected, 'get') else selected['model_version']
                    if provider.is_external_generation_model(selected_model):
                        model = external_model if external_model == selected_model else None
                    else:
                        needs_local_model = True
    # Local model asset hashing must never run under ExclusiveLock(POLICY_LOCK).
    if needs_local_model and profile is not None:
        model = embedding_version(profile=profile)
    with db() as c:
        c.execute("SET LOCAL lock_timeout='3s'")
        c.execute("SET LOCAL statement_timeout='30s'")
        c.execute('SELECT pg_advisory_xact_lock(%s)', (POLICY_LOCK,))
        authorize(scope, c)
        if version(c) != policy_version: raise HTTPException(409, 'Access changed; retry request')
        current = generations.active(c, wid)
        if body.get('expected_active') != (str(current['id']) if current else None):
            raise HTTPException(409, 'Published generation changed')
        if action == 'build':
            profile = batch_size(requested_profile)
            if body.get('model_version') != model: raise HTTPException(409, 'Local model fingerprint changed')
            if generations.building(c, wid): raise HTTPException(409, 'Generation build already exists')
            if c.execute('SELECT count(*) AS n FROM index_generations WHERE workspace_id=%s', (wid,)).fetchone()['n'] >= generations.MAX_GENERATIONS:
                raise HTTPException(409, 'Discard a retired generation before building')
            generations.sources(c, wid)
            if not current: current = generations.ensure_active(c, wid, model,profile)
            if current: generations.capture_current(c, current)
            gid = str(uuid4())
            c.execute("INSERT INTO index_generations(id,workspace_id,model_version,batch_size,status) VALUES(%s,%s,%s,%s,'building')", (gid, wid, model,profile))
            generations.create_stage(c, gid)
            queue_sources(c, wid)
        else:
            try: gid = str(generations.UUID(str(body.get('generation_id'))))
            except ValueError: raise ValueError('Valid generation ID required') from None
            selected = c.execute('SELECT * FROM index_generations WHERE id=%s AND workspace_id=%s', (gid, wid)).fetchone()
            if not selected: raise HTTPException(404, 'Generation not found')
            if action == 'discard':
                if selected['status'] == 'published': raise HTTPException(409, 'Cannot discard the published generation')
                c.execute(f'DROP SCHEMA {generations.schema(gid)} CASCADE')
                c.execute('DELETE FROM index_generations WHERE id=%s', (gid,))
                if selected['status'] == 'building':
                    # The single consumer may have consumed canonical edits
                    # solely into this stage. Restore latest-state work for the
                    # active generation in this same exclusive policy/auth
                    # transaction. No stage survives to divert the new jobs.
                    queue_sources(c, wid)
            else:
                expected = 'building' if action == 'publish' else 'retired'
                if selected['status'] != expected: raise HTTPException(409, 'Generation lifecycle changed')
                if profile is None or selected['batch_size'] != profile or selected['model_version'] != model:
                    raise HTTPException(409, 'Restore the matching local model before publication')
                generations.publish(c, selected)
        authorize(scope, c); scope.stamp(c)
    return {'ok': True, 'generation_id': gid}
