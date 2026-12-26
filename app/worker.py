import time
from .store import db, graph, embed, vector, links, initialize,embedding_version
from .chunking import sections,VERSION
from .organization import reconcile

def tick():
    # Row locks held through external calls: crashed workers release them;
    # PostgreSQL job remains durable. Serial note locks prevent stale writes.
    with db() as c:
        # Match mutation lock order: policy, note, then job. This prevents a
        # note save (note -> job) or policy change (policy -> jobs) from cycling.
        c.execute('SELECT id FROM organization_settings WHERE id=1 FOR SHARE')
        c.execute('SELECT id FROM jev_settings WHERE id=1 FOR SHARE')
        c.execute('SELECT source_id FROM source_egress ORDER BY source_id FOR SHARE')
        candidate=c.execute('SELECT n.id FROM notes n JOIN jobs j ON j.note_id=n.id WHERE j.next_try<=now() ORDER BY j.next_try FOR UPDATE OF n SKIP LOCKED LIMIT 1').fetchone()
        if not candidate:return False
        job=c.execute('SELECT * FROM jobs WHERE note_id=%s FOR UPDATE',(candidate['id'],)).fetchone()
        if not job:return False
        note=c.execute('SELECT * FROM notes WHERE id=%s',(candidate['id'],)).fetchone()
        try:
            with c.transaction():
                nid=str(note['id'])
                c.execute('DELETE FROM chunks WHERE note_id=%s',(nid,))
                c.execute('DELETE FROM retrieval_chunks WHERE note_id=%s',(nid,))
                if not note['deleted']:
                    text=note['title']+'\n'+note['body']
                    for i,start in enumerate(range(0,max(1,len(text)),600)):
                        v=embed(text[start:start+800])
                        c.execute('INSERT INTO chunks VALUES(%s,%s,%s::vector)',(nid,i,vector(v)))
                    for i,chunk in enumerate(sections(note['body'])):
                        v=embed(note['title']+'\n'+chunk['heading']+'\n'+chunk['content'])
                        citation=f"wiki:{nid}:r{note['rev']}:{chunk['anchor']}:{i}:{chunk['content_hash'][:12]}"
                        c.execute('INSERT INTO retrieval_chunks VALUES(%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s::vector)',(nid,i,note['rev'],chunk['anchor'],chunk['heading'],chunk['start_line'],chunk['end_line'],chunk['content'],chunk['content_hash'],citation,embedding_version(),vector(v)))
                with graph() as g:
                    def update(tx):
                        if note['deleted']:
                            tx.run('MATCH (n:Note {id:$id}) DETACH DELETE n',id=nid).consume()
                        else:
                            tx.run('MERGE (n:Note {id:$id}) SET n.title=$title,n.targets=$targets,n.rev=$rev,n.workspace_id=$workspace',id=nid,title=note['title'],targets=links(note['body']),rev=note['rev'],workspace=str(note['workspace_id'])).consume()
                        # Reconcile by title, including new target creation,
                        # renames and deletion. Bounded initial home Wiki scale.
                        tx.run('MATCH ()-[r:LINKS]->() DELETE r').consume()
                        tx.run("MATCH (a:Note),(b:Note) WHERE a.workspace_id=b.workspace_id AND (b.title IN a.targets OR 'id:'+b.id IN a.targets) MERGE (a)-[:LINKS]->(b)").consume()
                    with g.session() as s: s.execute_write(update)
                reconcile(c,note)
                c.execute('UPDATE notes SET indexed=rev WHERE id=%s',(nid,))
                c.execute('DELETE FROM jobs WHERE note_id=%s',(nid,))
        except Exception as e:
            # Store only exception class; driver errors can contain credentials.
            c.execute("UPDATE jobs SET attempts=attempts+1,error=%s,next_try=now()+make_interval(secs=>LEAST(300, power(2,LEAST(attempts,8))::int)) WHERE note_id=%s",(type(e).__name__,job['note_id']))
    return True

if __name__=='__main__':
    while True:
        try:
            initialize()
            break
        except Exception:
            time.sleep(5)
    while True:
        try:
            if not tick(): time.sleep(1)
        except Exception:
            time.sleep(3)
