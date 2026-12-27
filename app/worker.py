"""Single durable latest-state consumer; external projections are retryable."""
import random
import time
from neo4j import unit_of_work
from .store import db, graph, embed_many, vector, links, initialize, embedding_version
from .chunking import sections, VERSION
from .organization import reconcile
from .access import version
from .workspace_migration import POLICY_LOCK
from .domain.knowledge import identity, embedding_key, retry_delay, MAX_ATTEMPTS
from . import index_generations as generations
from .infra.embedding_runtime import batch_size


def write_state(c, snapshot, model, embedded, reused):
    c.execute('''INSERT INTO knowledge_state(note_id,workspace_id,revision,content_sha256,projection_sha256,model_version,policy_epoch,embedded,reused)
      VALUES(%s,%s,%s,%s,%s,%s,%s,%s,%s) ON CONFLICT(note_id) DO UPDATE SET
      revision=excluded.revision,content_sha256=excluded.content_sha256,projection_sha256=excluded.projection_sha256,
      model_version=excluded.model_version,policy_epoch=excluded.policy_epoch,embedded=excluded.embedded,reused=excluded.reused,completed=now()''',
      (snapshot['note_id'], snapshot['workspace_id'], snapshot['revision'], snapshot['content_sha256'], snapshot['projection_sha256'], model, snapshot['policy_epoch'], embedded, reused))


def project_chunks(c, note, model, profile=None):
    nid = str(note['id'])
    # Reuse stays within this locked note/workspace; no global content cache.
    old = {r['input_sha256']: r['embedding'] for r in c.execute(
        'SELECT input_sha256,embedding::text AS embedding FROM retrieval_chunks WHERE note_id=%s AND model_version=%s AND input_sha256 IS NOT NULL', (nid, model))}
    legacy = {r['input_sha256']: r['embedding'] for r in c.execute(
        'SELECT k.input_sha256,c.embedding::text AS embedding FROM knowledge_legacy_inputs k JOIN chunks c USING(note_id,part) WHERE k.note_id=%s', (nid,))}
    c.execute('DELETE FROM chunks WHERE note_id=%s', (nid,))
    c.execute('DELETE FROM retrieval_chunks WHERE note_id=%s', (nid,))
    if note['deleted']:
        c.execute('''WITH RECURSIVE affected(id) AS (
          SELECT artifact_id FROM knowledge_artifact_sources WHERE note_id=%s
          UNION SELECT d.artifact_id FROM knowledge_artifact_dependencies d JOIN affected a ON d.source_artifact_id=a.id
        ) DELETE FROM knowledge_artifacts WHERE id IN (SELECT id FROM affected)''', (nid,))
        return 0, 0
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
    if pending:
        # One bounded native process per changed-note batch, not one process or
        # unbounded deadline per vector. SQL rollback retains the previous index.
        embeddings = embed_many(list(pending.values()), model_version=model,profile=profile)
        if len(embeddings) != len(pending): raise RuntimeError('invalid_embedding_batch')
        values.update((key, vector(value)) for key, value in zip(pending, embeddings))
    for i, key in windows:
        c.execute('INSERT INTO chunks VALUES(%s,%s,%s::vector)', (nid, i, values[key]))
        c.execute('INSERT INTO knowledge_legacy_inputs VALUES(%s,%s,%s)', (nid, i, key))
    for i, chunk, key in chunks:
        citation = f"wiki:{nid}:r{note['rev']}:{chunk['anchor']}:{i}:{chunk['content_hash'][:12]}"
        c.execute('''INSERT INTO retrieval_chunks(note_id,part,rev,anchor,heading,start_line,end_line,content,content_hash,citation_id,model_version,embedding,input_sha256)
          VALUES(%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s::vector,%s)''',
          (nid, i, note['rev'], chunk['anchor'], chunk['heading'], chunk['start_line'], chunk['end_line'], chunk['content'], chunk['content_hash'], citation, model, values[key], key))
    return len(pending), len(windows)+len(chunks)-len(pending)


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


def tick():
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
          WHERE j.next_try<=now() AND NOT j.cancelled AND j.attempts<%s
          ORDER BY j.next_try FOR UPDATE OF n SKIP LOCKED LIMIT 1''', (MAX_ATTEMPTS,)).fetchone()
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


if __name__ == '__main__':
    while True:
        try:
            initialize()
            break
        except Exception:
            time.sleep(5)
    while True:
        try:
            if not tick():
                time.sleep(1)
        except Exception:
            time.sleep(3)
