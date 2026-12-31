"""Single durable latest-state consumer; external projections are retryable."""
import random
import threading
import time
import uuid
from neo4j import unit_of_work
from .store import db, graph, embed_many, vector, links, initialize, embedding_version
from .chunking import sections, VERSION
from .organization import reconcile
from .access import version
from .workspace_migration import POLICY_LOCK
from .domain.knowledge import identity, embedding_key, retry_delay, MAX_ATTEMPTS
from . import index_generations as generations
from .infra.embedding_runtime import batch_size
from .infra import embedding_provider as provider
from . import meetings_api

EXTERNAL_JOB_LEASE_SECONDS = max(30, int(provider.TOTAL_TIMEOUT * 6))
COVER_REPORTING_INTERVAL_SECONDS = 30
COVER_REPORTING_BATCH_LIMIT = 25


def write_state(c, snapshot, model, embedded, reused):
    c.execute('''INSERT INTO knowledge_state(note_id,workspace_id,revision,content_sha256,projection_sha256,model_version,policy_epoch,embedded,reused)
      VALUES(%s,%s,%s,%s,%s,%s,%s,%s,%s) ON CONFLICT(note_id) DO UPDATE SET
      revision=excluded.revision,content_sha256=excluded.content_sha256,projection_sha256=excluded.projection_sha256,
      model_version=excluded.model_version,policy_epoch=excluded.policy_epoch,embedded=excluded.embedded,reused=excluded.reused,completed=now()''',
      (snapshot['note_id'], snapshot['workspace_id'], snapshot['revision'], snapshot['content_sha256'], snapshot['projection_sha256'], model, snapshot['policy_epoch'], embedded, reused))


def _projection_plan(c, note, model):
    nid = str(note['id'])
    # Reuse stays within this locked note/workspace; no global content cache.
    old = {r['input_sha256']: r['embedding'] for r in c.execute(
        'SELECT input_sha256,embedding::text AS embedding FROM retrieval_chunks WHERE note_id=%s AND model_version=%s AND input_sha256 IS NOT NULL', (nid, model))}
    legacy = {r['input_sha256']: r['embedding'] for r in c.execute(
        'SELECT k.input_sha256,c.embedding::text AS embedding FROM knowledge_legacy_inputs k JOIN chunks c USING(note_id,part) WHERE k.note_id=%s', (nid,))}
    pending = {}
    values = dict(legacy, **old)
    windows = []
    text = note['title'] + '\n' + note['body']
    for i, start in enumerate(range(0, max(1, len(text)), 600)):
        content = text[start:start+800]
        key = embedding_key('', '', content, model, 'legacy-800-600')
        windows.append((i, key))
        if key not in values: pending[key] = content
    chunks = []
    for i, chunk in enumerate(sections(note['body'])):
        key = embedding_key(note['title'], chunk['heading'], chunk['content'], model, VERSION)
        chunks.append((i, chunk, key))
        if key not in values: pending[key] = note['title']+'\n'+chunk['heading']+'\n'+chunk['content']
    return windows, chunks, pending, values


def _delete_projection(c, note):
    nid = str(note['id'])
    c.execute('DELETE FROM chunks WHERE note_id=%s', (nid,))
    c.execute('DELETE FROM retrieval_chunks WHERE note_id=%s', (nid,))


def _apply_projection(c, note, windows, chunks, values, pending_count):
    nid = str(note['id'])
    if note['deleted']:
        c.execute('''WITH RECURSIVE affected(id) AS (
          SELECT artifact_id FROM knowledge_artifact_sources WHERE note_id=%s
          UNION SELECT d.artifact_id FROM knowledge_artifact_dependencies d JOIN affected a ON d.source_artifact_id=a.id
        ) DELETE FROM knowledge_artifacts WHERE id IN (SELECT id FROM affected)''', (nid,))
        return 0, 0
    for i, key in windows:
        c.execute('INSERT INTO chunks VALUES(%s,%s,%s::vector)', (nid, i, values[key]))
        c.execute('INSERT INTO knowledge_legacy_inputs VALUES(%s,%s,%s)', (nid, i, key))
    for i, chunk, key in chunks:
        citation = f"wiki:{nid}:r{note['rev']}:{chunk['anchor']}:{i}:{chunk['content_hash'][:12]}"
        c.execute('''INSERT INTO retrieval_chunks(note_id,part,rev,anchor,heading,start_line,end_line,content,content_hash,citation_id,model_version,embedding,input_sha256)
          VALUES(%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s::vector,%s)''',
          (nid, i, note['rev'], chunk['anchor'], chunk['heading'], chunk['start_line'], chunk['end_line'], chunk['content'], chunk['content_hash'], citation, note.get('_model', note.get('model_version')), values[key], key))
    return pending_count, len(windows)+len(chunks)-pending_count


def project_chunks(c, note, model, profile=None):
    windows, chunks, pending, values = _projection_plan(c, note, model)
    _delete_projection(c, note)
    if note['deleted']:
        _apply_projection(c, note, windows, chunks, values, 0)
        return 0, 0
    if pending:
        # One bounded native process per changed-note batch, not one process or
        # unbounded deadline per vector. SQL rollback retains the previous index.
        embeddings = embed_many(list(pending.values()), model_version=model,profile=profile)
        if len(embeddings) != len(pending): raise RuntimeError('invalid_embedding_batch')
        values.update((key, vector(value)) for key, value in zip(pending, embeddings))
    return _apply_projection(c, dict(note, _model=model), windows, chunks, values, len(pending))


def project_graph(note):
    nid = str(note['id'])
    with graph() as g:
        @unit_of_work(timeout=10)
        def update(tx):
            old = tx.run('MATCH (n:Note {id:$id}) RETURN n.title AS title', id=nid).single()
            names = list(set([note['title'], 'id:'+nid] + ([old['title']] if old else [])))
            if note['deleted']:
                tx.run('MATCH (n:Note {id:$id}) DETACH DELETE n', id=nid).consume()
            else:
                tx.run('MERGE (n:Note {id:$id}) SET n.title=$title,n.targets=$targets,n.rev=$rev,n.workspace_id=$workspace', id=nid, title=note['title'], targets=links(note['body']), rev=note['rev'], workspace=str(note['workspace_id'])).consume()
            # Reconcile this source and incoming title/ID dependents. Excess
            # fanout is served from canonical SQL rather than a global rebuild.
            affected = [nid] + [r['id'] for r in tx.run('MATCH (a:Note) WHERE a.workspace_id=$workspace AND a.id<>$id AND any(t IN a.targets WHERE t IN $names) RETURN a.id AS id ORDER BY a.id LIMIT 999', workspace=str(note['workspace_id']), id=nid, names=names)]
            tx.run('MATCH (a:Note)-[r:LINKS]->() WHERE a.id IN $ids DELETE r', ids=affected).consume()
            tx.run("MATCH (a:Note),(b:Note) WHERE a.id IN $ids AND a.workspace_id=b.workspace_id AND (b.title IN a.targets OR 'id:'+b.id IN a.targets) MERGE (a)-[:LINKS]->(b)", ids=affected).consume()
        with g.session() as s:
            s.execute_write(update)


def _local_tick():
    with db() as c:
        c.execute("SET LOCAL lock_timeout='3s'")
        c.execute("SET LOCAL statement_timeout='30s'")
        # Worker is a trusted system projection consumer, never a stored user
        # grant. Hold the live policy gate through external/SQL publication.
        c.execute('SELECT pg_advisory_xact_lock_shared(%s)', (POLICY_LOCK,))
        c.execute('SELECT id FROM organization_settings WHERE id=1 FOR SHARE')
        c.execute('SELECT id FROM jev_settings WHERE id=1 FOR SHARE')
        c.execute('SELECT source_id FROM source_egress ORDER BY source_id FOR SHARE')
        candidate = c.execute('''SELECT n.id FROM notes n JOIN jobs j ON j.note_id=n.id
          LEFT JOIN embedding_settings s ON s.workspace_id=n.workspace_id
          WHERE j.next_try<=now() AND NOT j.cancelled AND j.attempts<%s
            AND (s.backend IS NULL OR s.backend<>'external_api')
          ORDER BY j.next_try FOR UPDATE OF n, j SKIP LOCKED LIMIT 1''', (MAX_ATTEMPTS,)).fetchone()
        if not candidate:
            return False
        job = c.execute('SELECT * FROM jobs WHERE note_id=%s FOR UPDATE', (candidate['id'],)).fetchone()
        if not job:
            return False
        note = c.execute('SELECT * FROM notes WHERE id=%s', (candidate['id'],)).fetchone()
        if job['wanted'] < note['rev']:
            # Old notifications consume current canonical truth, not old bytes.
            c.execute('UPDATE jobs SET wanted=%s,attempts=0,error=NULL WHERE note_id=%s', (note['rev'], note['id']))
            job=dict(job,wanted=note['rev'],attempts=0)
        snapshot = identity(note, version(c))
        try:
            with c.transaction():
                if job['wanted'] != snapshot['revision']:
                    raise RuntimeError('stale_projection')
                staging = generations.building(c, note['workspace_id'])
                current = generations.active(c, note['workspace_id'])
                profile = staging['batch_size'] if staging else current['batch_size'] if current and current['model_version']!='uninitialized' else batch_size()
                model = embedding_version(profile=profile) if not note['deleted'] else 'none'
                current = generations.ensure_active(c, note['workspace_id'], model,profile)
                expected_model = staging['model_version'] if staging else current['model_version']
                if not note['deleted'] and expected_model != model:
                    raise RuntimeError('generation_transition_required')
                c.execute("SELECT set_config('graphstead.index_writer',%s,true)",(str(staging['id'] if staging else current['id']),))
                if staging:
                    with generations.stage_connection(c, staging['id']):
                        embedded, reused = project_chunks(c, note, model,profile)
                        write_state(c, snapshot, model, embedded, reused)
                else:
                    embedded, reused = project_chunks(c, note, model,profile)
                project_graph(note)
                reconcile(c, note)
                # Explicit CAS rejects malformed/out-of-order wanted revisions.
                if job['wanted'] != snapshot['revision'] or version(c) != snapshot['policy_epoch']:
                    raise RuntimeError('stale_projection')
                if note['deleted']: generations.purge_deleted(c, note)
                if staging:
                    generations.record_source(c, staging['id'], note, snapshot['policy_epoch'])
                else:
                    updated = c.execute('UPDATE notes SET indexed=%s WHERE id=%s AND workspace_id=%s AND rev=%s RETURNING id',
                      (snapshot['revision'], snapshot['note_id'], snapshot['workspace_id'], snapshot['revision'])).fetchone()
                    if not updated: raise RuntimeError('stale_projection')
                    write_state(c, snapshot, model, embedded, reused)
                c.execute('DELETE FROM jobs WHERE note_id=%s AND wanted=%s', (note['id'], snapshot['revision']))
        except Exception:
            # Never retain driver exceptions, provider responses or source text.
            attempt = job['attempts'] + 1
            c.execute("UPDATE jobs SET attempts=%s,error='projection_failed',next_try=clock_timestamp()+make_interval(secs=>%s) WHERE note_id=%s AND wanted=%s", (attempt, retry_delay(attempt, random.random()), note['id'], job['wanted']))
            if attempt >= MAX_ATTEMPTS:
                c.execute("INSERT INTO knowledge_failures(note_id,wanted,attempts,code) VALUES(%s,%s,%s,'projection_failed')", (note['id'], job['wanted'], attempt))
                c.execute('DELETE FROM knowledge_failures WHERE note_id=%s AND id NOT IN (SELECT id FROM knowledge_failures WHERE note_id=%s ORDER BY id DESC LIMIT 10)', (note['id'], note['id']))
    return True



def _has_external_candidate():
    with db() as c:
        c.execute("SET LOCAL statement_timeout='5s'")
        row = c.execute('''SELECT 1 FROM notes n JOIN jobs j ON j.note_id=n.id
          JOIN embedding_settings s ON s.workspace_id=n.workspace_id
          WHERE j.next_try<=now() AND NOT j.cancelled AND j.attempts<%s
            AND s.backend='external_api' LIMIT 1''', (MAX_ATTEMPTS,)).fetchone()
        return row is not None


def _record_external_failure(note_id=None, wanted=None, claim=None, previous_error=None):
    if note_id is None or wanted is None:
        return
    with db() as c:
        c.execute("SET LOCAL lock_timeout='3s'")
        c.execute("SET LOCAL statement_timeout='30s'")
        c.execute('SELECT pg_advisory_xact_lock_shared(%s)', (POLICY_LOCK,))
        row = c.execute(
            'SELECT attempts,cancelled,error,next_try<=clock_timestamp() AS due FROM jobs WHERE note_id=%s AND wanted=%s FOR UPDATE',
            (note_id, wanted),
        ).fetchone()
        if not row or row['cancelled']:
            return
        if claim is None:
            if not row['due'] or row['error'] != previous_error:
                return
        elif row['error'] != claim:
            return
        attempt = row['attempts'] + 1
        c.execute("UPDATE jobs SET attempts=%s,error='projection_failed',next_try=clock_timestamp()+make_interval(secs=>%s) WHERE note_id=%s AND wanted=%s",
                  (attempt, retry_delay(attempt, random.random()), note_id, wanted))
        if attempt >= MAX_ATTEMPTS:
            c.execute("INSERT INTO knowledge_failures(note_id,wanted,attempts,code) VALUES(%s,%s,%s,'projection_failed')",
                      (note_id, wanted, attempt))
            c.execute('DELETE FROM knowledge_failures WHERE note_id=%s AND id NOT IN (SELECT id FROM knowledge_failures WHERE note_id=%s ORDER BY id DESC LIMIT 10)',
                      (note_id, note_id))


def _source_acl(c, note_id):
    # Compare the source's own access rules across the unlocked network call.
    # Unrelated note saves also increment the global access version.
    return c.execute("""
        WITH RECURSIVE lineage AS (
          SELECT id,parent_id,restricted,deleted FROM notes WHERE id=%s
          UNION
          SELECT n.id,n.parent_id,n.restricted,n.deleted
          FROM notes n JOIN lineage child ON child.parent_id=n.id
        )
        SELECT n.*,g.subject_kind,g.subject_id,
          ARRAY(SELECT m.user_id FROM group_members m WHERE g.subject_kind='group'
                AND m.group_id=g.subject_id ORDER BY m.user_id) AS members,
          ARRAY(SELECT s.user_id::text || ':' || s.role FROM note_shares s
                WHERE s.note_id=n.id ORDER BY s.user_id) AS shares
        FROM lineage n LEFT JOIN note_grants g ON g.note_id=n.id
        ORDER BY n.id,g.subject_kind,g.subject_id
    """, (note_id,)).fetchall()


def _external_preflight(holder=None):
    with db() as c:
        c.execute("SET LOCAL lock_timeout='3s'")
        c.execute("SET LOCAL statement_timeout='30s'")
        c.execute('SELECT pg_advisory_xact_lock_shared(%s)', (POLICY_LOCK,))
        c.execute('SELECT id FROM organization_settings WHERE id=1 FOR SHARE')
        c.execute('SELECT id FROM jev_settings WHERE id=1 FOR SHARE')
        c.execute('SELECT source_id FROM source_egress ORDER BY source_id FOR SHARE')
        candidate = c.execute('''SELECT n.id FROM notes n JOIN jobs j ON j.note_id=n.id
          JOIN embedding_settings s ON s.workspace_id=n.workspace_id
          WHERE j.next_try<=now() AND NOT j.cancelled AND j.attempts<%s
            AND s.backend='external_api'
          ORDER BY j.next_try FOR UPDATE OF n, j SKIP LOCKED LIMIT 1''', (MAX_ATTEMPTS,)).fetchone()
        if not candidate:
            return None
        job = c.execute('SELECT * FROM jobs WHERE note_id=%s FOR UPDATE', (candidate['id'],)).fetchone()
        if not job:
            return None
        if holder is not None:
            # Rollback restores this identity, including any expired lease.
            holder.update(note_id=str(candidate['id']), wanted=job['wanted'], previous_error=job['error'])
        note = c.execute('SELECT * FROM notes WHERE id=%s', (candidate['id'],)).fetchone()
        if job['wanted'] < note['rev']:
            c.execute('UPDATE jobs SET wanted=%s,attempts=0,error=NULL WHERE note_id=%s', (note['rev'], note['id']))
            job = dict(job, wanted=note['rev'], attempts=0, error=None)
        policy_epoch = version(c)
        snapshot = identity(note, policy_epoch)
        if job['wanted'] != snapshot['revision']:
            raise RuntimeError('stale_projection')
        staging = generations.building(c, note['workspace_id'])
        current = generations.active(c, note['workspace_id'])
        profile = staging['batch_size'] if staging else current['batch_size'] if current and current['model_version']!='uninitialized' else batch_size()
        state = provider.load_workspace_state(c, note['workspace_id'])
        if not state.external or not state.model_version:
            raise RuntimeError('external_settings_changed')
        model = state.model_version if not note['deleted'] else 'none'
        if not note['deleted']:
            if staging is not None:
                if staging['model_version'] != model:
                    raise RuntimeError('generation_transition_required')
            elif current is None or current['model_version'] != model:
                raise RuntimeError('generation_transition_required')
        if staging is None and current is None:
            raise RuntimeError('generation_transition_required')
        pending = {}
        if not note['deleted']:
            if staging:
                with generations.stage_connection(c, staging['id']):
                    _windows, _chunks, planned, _values = _projection_plan(c, note, model)
            else:
                _windows, _chunks, planned, _values = _projection_plan(c, note, model)
            pending = dict(planned)
        claim = 'claim:' + uuid.uuid4().hex
        claimed = c.execute(
            '''UPDATE jobs SET next_try=clock_timestamp()+make_interval(secs=>%s), error=%s
               WHERE note_id=%s AND wanted=%s AND NOT cancelled AND error IS NOT DISTINCT FROM %s
               RETURNING note_id''',
            (EXTERNAL_JOB_LEASE_SECONDS, claim, note['id'], job['wanted'], job.get('error')),
        ).fetchone()
        if not claimed:
            raise RuntimeError('stale_projection')
        return {
            'note_id': str(note['id']), 'workspace_id': str(note['workspace_id']),
            'revision': snapshot['revision'], 'policy_epoch': policy_epoch,
            'wanted': job['wanted'], 'claim': claim,
            'generation_id': str(staging['id'] if staging else current['id']),
            'generation_status': 'building' if staging else 'published',
            'model': model, 'profile': profile,
            'state': state, 'pending': pending,
            'sources': (provider.source_ref(note),),
            'acl': _source_acl(c, note['id']) if not note['deleted'] else None,
            'consent': provider.latest_consent(c, note['workspace_id'], note['id']) if not note['deleted'] else None,
            'deleted': bool(note['deleted']),
        }


def _external_commit(data, fetched):
    note_id = data['note_id']
    claim = data['claim']
    with db() as c:
        c.execute("SET LOCAL lock_timeout='3s'")
        c.execute("SET LOCAL statement_timeout='30s'")
        c.execute('SELECT pg_advisory_xact_lock_shared(%s)', (POLICY_LOCK,))
        job = c.execute(
            'SELECT *,next_try>clock_timestamp() AS live FROM jobs WHERE note_id=%s FOR UPDATE',
            (note_id,),
        ).fetchone()
        note = c.execute('SELECT * FROM notes WHERE id=%s FOR SHARE', (note_id,)).fetchone()
        if not job or not note:
            return True
        if job['cancelled'] or job['attempts'] >= MAX_ATTEMPTS:
            return True
        if job['error'] != claim:
            return True
        # The global epoch also advances on unrelated saves. Bind the result
        # to the original work and stamp it with the current locked epoch.
        snapshot = identity(note, version(c))
        if (not job['live'] or job['wanted'] != data['wanted'] or note['rev'] != data['revision']
                or snapshot['workspace_id'] != data['workspace_id']
                or note['deleted'] != data['deleted']
                or snapshot['content_sha256'] != data['sources'][0].content_sha256
                or (note['deleted'] and snapshot['policy_epoch'] != data['policy_epoch'])):
            raise RuntimeError('stale_projection')
        try:
            with c.transaction():
                staging = generations.building(c, note['workspace_id'])
                target = staging or generations.active(c, note['workspace_id'])
                model = data['model']
                if (not target or str(target['id']) != data['generation_id']
                        or str(target['workspace_id']) != data['workspace_id']
                        or target['status'] != data['generation_status']
                        or (not note['deleted'] and target['model_version'] != model)):
                    raise RuntimeError('generation_transition_required')
                if not note['deleted']:
                    if _source_acl(c, note_id) != data['acl']:
                        raise RuntimeError('stale_projection')
                    expires = provider.recheck_authorized(
                        c, data['state'], data['sources'], expected_consents={note_id: data['consent']},
                    )
                c.execute("SELECT set_config('graphstead.index_writer',%s,true)", (data['generation_id'],))
                if note['deleted']:
                    if staging:
                        with generations.stage_connection(c, staging['id']):
                            _delete_projection(c, note)
                            embedded, reused = _apply_projection(c, dict(note, _model=model), [], [], {}, 0)
                            write_state(c, snapshot, 'none', embedded, reused)
                    else:
                        _delete_projection(c, note)
                        embedded, reused = _apply_projection(c, dict(note, _model=model), [], [], {}, 0)
                    project_graph(note)
                    reconcile(c, note)
                    if job['wanted'] != snapshot['revision'] or version(c) != snapshot['policy_epoch']:
                        raise RuntimeError('stale_projection')
                    generations.purge_deleted(c, note)
                    if staging:
                        generations.record_source(c, staging['id'], note, snapshot['policy_epoch'])
                    else:
                        updated = c.execute('UPDATE notes SET indexed=%s WHERE id=%s AND workspace_id=%s AND rev=%s RETURNING id',
                          (snapshot['revision'], snapshot['note_id'], snapshot['workspace_id'], snapshot['revision'])).fetchone()
                        if not updated:
                            raise RuntimeError('stale_projection')
                        write_state(c, snapshot, 'none', embedded, reused)
                else:
                    if staging:
                        with generations.stage_connection(c, staging['id']):
                            windows, chunks, pending, values = _projection_plan(c, note, model)
                            if set(pending) != set(fetched):
                                raise RuntimeError('stale_projection')
                            values.update(fetched)
                            _delete_projection(c, note)
                            embedded, reused = _apply_projection(c, dict(note, _model=model), windows, chunks, values, len(pending))
                            write_state(c, snapshot, model, embedded, reused)
                    else:
                        windows, chunks, pending, values = _projection_plan(c, note, model)
                        if set(pending) != set(fetched):
                            raise RuntimeError('stale_projection')
                        values.update(fetched)
                        _delete_projection(c, note)
                        embedded, reused = _apply_projection(c, dict(note, _model=model), windows, chunks, values, len(pending))
                    project_graph(note)
                    reconcile(c, note)
                    if job['wanted'] != snapshot['revision'] or version(c) != snapshot['policy_epoch']:
                        raise RuntimeError('stale_projection')
                    if staging:
                        generations.record_source(c, staging['id'], note, snapshot['policy_epoch'])
                    else:
                        updated = c.execute('UPDATE notes SET indexed=%s WHERE id=%s AND workspace_id=%s AND rev=%s RETURNING id',
                          (snapshot['revision'], snapshot['note_id'], snapshot['workspace_id'], snapshot['revision'])).fetchone()
                        if not updated:
                            raise RuntimeError('stale_projection')
                        write_state(c, snapshot, model, embedded, reused)
                # Locks protect row identity, but time can advance during reconciliation.
                if not note['deleted'] and time.time() >= expires:
                    raise RuntimeError('expired_consent')
                completed = c.execute(
                    '''DELETE FROM jobs WHERE note_id=%s AND wanted=%s AND error=%s
                       AND next_try>clock_timestamp() AND NOT cancelled RETURNING note_id''',
                    (note_id, snapshot['revision'], claim),
                ).fetchone()
                if not completed:
                    raise RuntimeError('expired_claim')
        except Exception:
            attempt = job['attempts'] + 1
            updated = c.execute(
                '''UPDATE jobs SET attempts=%s,error='projection_failed',
                     next_try=clock_timestamp()+make_interval(secs=>%s)
                   WHERE note_id=%s AND wanted=%s AND error=%s AND NOT cancelled
                   RETURNING note_id''',
                (attempt, retry_delay(attempt, random.random()), note['id'], job['wanted'], claim),
            ).fetchone()
            if updated and attempt >= MAX_ATTEMPTS:
                c.execute("INSERT INTO knowledge_failures(note_id,wanted,attempts,code) VALUES(%s,%s,%s,'projection_failed')",
                          (note['id'], job['wanted'], attempt))
                c.execute('DELETE FROM knowledge_failures WHERE note_id=%s AND id NOT IN (SELECT id FROM knowledge_failures WHERE note_id=%s ORDER BY id DESC LIMIT 10)',
                          (note['id'], note['id']))
    return True


def _external_tick():
    holder = {}
    try:
        data = _external_preflight(holder)
        if data is None:
            return False
        # The promoted revision and replacement claim are now committed.
        holder.update(wanted=data['wanted'], claim=data['claim'])
        fetched = {}
        if data['pending']:
            vectors = provider.embed_workspace_texts(
                data['workspace_id'], list(data['pending'].values()),
                sources=data['sources'], connection_factory=db,
                generation_id=data['generation_id'],
                generation_status=data['generation_status'],
                policy_epoch=data['policy_epoch'],
                job_wanted=data['wanted'],
                job_claim=data['claim'],
            )
            if len(vectors) != len(data['pending']):
                raise RuntimeError('invalid_embedding_batch')
            for key, value in zip(data['pending'], vectors):
                try:
                    checked = provider.validate_embedding_vector(value, expected_dimension=384)
                except Exception:
                    raise RuntimeError('invalid_embedding_batch') from None
                fetched[key] = vector(checked)
        return _external_commit(data, fetched)
    except Exception:
        _record_external_failure(**holder)
        return holder.get('note_id') is not None


def drain_cover_reporting_events(limit=COVER_REPORTING_BATCH_LIMIT):
    """Bounded retry drain for failed Unsplash download reports; quiet if disabled."""
    try:
        from . import cover_store
        from .application import cover_commands
        try:
            commands = cover_commands.get_default_commands()
        except RuntimeError:
            # Standalone worker process: import the API composition root once so
            # the cover command factory is configured with pinned transport.
            from . import covers_api  # noqa: F401
            commands = cover_commands.get_default_commands()
        providers = getattr(commands, 'providers', None)
        settings = getattr(providers, 'settings', None)
        if (settings is None or getattr(providers, 'http', None) is None
                or not getattr(settings, 'unsplash_enabled', False)):
            return 0
        db_factory = getattr(commands, '_db', None)
        if db_factory is None:
            return 0
        with db_factory() as c:
            cover_store.expire_exhausted_reporting_events(
                c, max_attempts=cover_commands.REPORTING_MAX_ATTEMPTS,
            )
            events = cover_store.pending_reporting_events(
                c, limit=limit, max_attempts=cover_commands.REPORTING_MAX_ATTEMPTS,
                due_only=True,
            )
        if not events:
            return 0
        commands.deliver_events(events)
        return len(events)
    except Exception:
        return 0


def _cover_reporting_loop():
    while True:
        try:
            drain_cover_reporting_events()
        except Exception:
            pass
        time.sleep(COVER_REPORTING_INTERVAL_SECONDS)


def _meeting_loop(step):
    # Dedicated consumers keep SQL expiry independent of both remote services.
    while True:
        try:
            if step is None:
                if not meetings_api.meeting_worker_tick(cleanup=False):
                    time.sleep(1)
            else:
                step(limit=25)
                time.sleep(10)
        except Exception:
            time.sleep(3)


def tick():
    if _has_external_candidate() and _external_tick():
        return True
    return _local_tick()


if __name__ == '__main__':
    while True:
        try:
            initialize()
            break
        except Exception:
            time.sleep(5)
    for step in (meetings_api.expire_meetings, meetings_api.delete_meeting_objects, None):
        threading.Thread(target=_meeting_loop, args=(step,), daemon=True).start()
    threading.Thread(target=_cover_reporting_loop, daemon=True).start()
    while True:
        try:
            if not tick():
                time.sleep(1)
        except Exception:
            time.sleep(3)
