"""Optional local organization, with canonical/manual/derived state separated."""
import json,re
from datetime import datetime,timezone
from uuid import UUID
from fastapi import HTTPException
from .store import REQUEUE_IF_UNCLAIMED, db,graph
from .markdown import md
from . import jev
from neo4j import unit_of_work
RULE='local-markdown-signals-v1'
def labels(values):
    if not isinstance(values,list) or len(values)>20:raise ValueError('At most 20 labels are allowed')
    if any(not isinstance(x,str) or not re.fullmatch(r'[\w가-힣][\w가-힣 .-]{0,59}',x) for x in values):raise ValueError('Invalid label')
    if len(set(values))!=len(values):raise ValueError('Duplicate label')
    return values
def infer(title,body):
    text='\n'.join(t.content for b in md.parse(body) for t in (b.children or []) if t.type=='text')
    tags=sorted(set(re.findall(r'(?<![\w/#])#([\w가-힣][\w가-힣-]{1,39})',text)))[:20]
    parts=title.split(': ')
    category=[parts[0]] if len(parts)==2 and re.fullmatch(r'[\w가-힣][\w가-힣 .-]{0,59}',parts[0]) else []
    return tags,category
def settings():
    with db() as c:return c.execute('SELECT enabled,rev FROM organization_settings WHERE id=1').fetchone()
def set_settings(enabled,expected):
    if not isinstance(enabled,bool):raise ValueError('enabled must be boolean')
    with db() as c:
        if not c.execute('UPDATE organization_settings SET enabled=%s,rev=rev+1 WHERE id=1 AND rev=%s RETURNING rev',(enabled,expected)).fetchone():raise HTTPException(409,'Organization settings changed')
        c.execute('INSERT INTO jobs(note_id,wanted) SELECT id,rev FROM notes ON CONFLICT(note_id) DO UPDATE SET wanted=excluded.wanted,attempts=0,next_try=now(),error=NULL' + REQUEUE_IF_UNCLAIMED)
    return settings()
def manual_update(nid,body,scope=None):
    nid=str(UUID(nid));tags=labels(body.get('tags',[]));categories=labels(body.get('categories',[]));related=[str(UUID(x)) for x in body.get('related',[])]
    if len(related)>10 or len(set(related))!=len(related) or nid in related:raise ValueError('Invalid related-note set')
    suppress=body.get('suppressions',{})
    if not isinstance(suppress,dict) or set(suppress)-{'tags','categories','related'}:raise ValueError('Invalid suppressions')
    labels(suppress.get('tags',[]));labels(suppress.get('categories',[]))
    if len(suppress.get('related',[]))>20:raise ValueError('Too many suppressions')
    suppress['related']=[str(UUID(x)) for x in suppress.get('related',[])]
    with db() as c:
        if scope is not None:
            from .workspace_migration import POLICY_LOCK
            c.execute('SELECT pg_advisory_xact_lock(%s)',(POLICY_LOCK,))
            scope.authenticate(c)
            scope.require(nid,'write',c)
            for target in related+suppress['related']:scope.require(target,'read',c)
        n=c.execute('SELECT rev FROM notes WHERE id=%s AND NOT deleted FOR UPDATE',(nid,)).fetchone()
        if not n:raise HTTPException(404,'Note not found')
        previous=c.execute('SELECT rev FROM manual_annotations WHERE note_id=%s FOR UPDATE',(nid,)).fetchone()
        if body.get('rev',0)!=(previous['rev'] if previous else 0):raise HTTPException(409,'Manual annotations changed')
        if related and c.execute('SELECT count(*) AS n FROM notes WHERE id=ANY(%s::uuid[]) AND NOT deleted',(related,)).fetchone()['n']!=len(related):raise ValueError('Related note missing')
        c.execute('INSERT INTO manual_annotations(note_id,tags,categories,related,suppressions) VALUES(%s,%s,%s,%s::uuid[],%s::jsonb) ON CONFLICT(note_id) DO UPDATE SET tags=excluded.tags,categories=excluded.categories,related=excluded.related,suppressions=excluded.suppressions,rev=manual_annotations.rev+1,updated=now()',(nid,tags,categories,related,json.dumps(suppress)))
        # Related inference can be affected on peers too; all canonical bytes stay intact.
        c.execute('INSERT INTO jobs(note_id,wanted) SELECT id,rev FROM notes ON CONFLICT(note_id) DO UPDATE SET wanted=excluded.wanted,attempts=0,next_try=now(),error=NULL' + REQUEUE_IF_UNCLAIMED)
    return annotations(nid,scope)
def annotations(nid,allowed=None):
    from .read_service import read_note
    read_note(nid,allowed)
    if hasattr(allowed,'ids'):allowed=allowed.ids()
    with db() as c:
        n=c.execute('SELECT rev FROM notes WHERE id=%s AND NOT deleted',(nid,)).fetchone()
        if not n:raise HTTPException(404,'Note not found')
        manual=c.execute('SELECT tags,categories,related,suppressions,rev FROM manual_annotations WHERE note_id=%s',(nid,)).fetchone() or {'tags':[],'categories':[],'related':[],'suppressions':{},'rev':0}
        policy=c.execute('SELECT enabled,rev FROM organization_settings WHERE id=1').fetchone()
        derived=c.execute("SELECT tags,categories,provider,rule_version,source_rev,policy_rev,provenance,applied FROM derived_annotations WHERE note_id=%s AND source_rev=%s AND policy_rev=%s AND COALESCE((provenance->>'manual_rev')::bigint,0)=%s",(nid,n['rev'],policy['rev'],manual['rev'])).fetchone() if policy['enabled'] else None
        related=c.execute("SELECT d.target,d.source_rev,d.target_rev,d.provider,d.rule_version,d.provenance,d.applied FROM derived_relations d JOIN notes t ON t.id=d.target LEFT JOIN manual_annotations tm ON tm.note_id=t.id WHERE d.source=%s AND d.source_rev=%s AND d.target_rev=t.rev AND NOT t.deleted AND d.policy_rev=%s AND COALESCE((d.provenance->>'manual_rev')::bigint,0)=%s AND COALESCE((d.provenance->>'target_manual_rev')::bigint,0)=COALESCE(tm.rev,0)",(nid,n['rev'],policy['rev'],manual['rev'])).fetchall() if policy['enabled'] else []
    live_allowed=set(allowed) if allowed is not None else None
    manual['related']=[str(x) for x in manual['related'] if live_allowed is None or str(x) in live_allowed]
    if live_allowed is not None:manual['suppressions']['related']=[str(x) for x in manual['suppressions'].get('related',[]) if str(x) in live_allowed]
    return {'manual':manual,'derived':derived,'related':[dict(r,target=str(r['target'])) for r in related if live_allowed is None or str(r['target']) in live_allowed],'automatic_enabled':policy['enabled']}
def reconcile(c,note):
    nid=str(note['id']);policy=c.execute('SELECT * FROM organization_settings WHERE id=1 FOR SHARE').fetchone()
    manual=c.execute('SELECT * FROM manual_annotations WHERE note_id=%s FOR SHARE',(nid,)).fetchone() or {'tags':[],'categories':[],'related':[],'suppressions':{},'rev':0}
    previous=c.execute('SELECT * FROM derived_annotations WHERE note_id=%s',(nid,)).fetchone()
    previous_relations={str(r['target']):r for r in c.execute('SELECT * FROM derived_relations WHERE source=%s',(nid,))}
    c.execute('DELETE FROM derived_annotations WHERE note_id=%s',(nid,));c.execute('DELETE FROM derived_relations WHERE source=%s',(nid,))
    if note['deleted']:c.execute('DELETE FROM derived_relations WHERE target=%s',(nid,))
    relationships=[]
    if policy['enabled'] and not note['deleted']:
        tags,categories=infer(note['title'],note['body']);supp=manual['suppressions']
        tags=[x for x in tags if x not in manual['tags'] and x not in supp.get('tags',[])]
        categories=[] if manual['categories'] else [x for x in categories if x not in supp.get('categories',[])]
        # Candidate labels use current Markdown signals; no provider or network call.
        peers=c.execute('SELECT id,rev,title,body,source_id FROM notes WHERE NOT deleted AND id<>%s AND workspace_id=%s ORDER BY id LIMIT 1000',(nid,note['workspace_id'])).fetchall()
        suggestion=jev.proposals(c,note,peers)
        provider='local_rules';provenance={'rule':RULE,'source_rev':note['rev'],'policy_rev':policy['rev'],'manual_rev':manual['rev']}
        if suggestion:
            tags=sorted(set(tags+[x for x in suggestion['tags'] if x not in manual['tags'] and x not in supp.get('tags',[])]))[:20]
            if not categories and not manual['categories']:categories=[x for x in suggestion['categories'] if x not in supp.get('categories',[])]
            provider='local_rules+sanhouse_choice';provenance['jev']=suggestion['provenance']
        applied=previous['applied'] if previous and previous['provenance']==provenance and previous['tags']==tags and previous['categories']==categories else datetime.now(timezone.utc)
        c.execute('INSERT INTO derived_annotations(note_id,source_rev,policy_rev,provider,rule_version,tags,categories,provenance,applied) VALUES(%s,%s,%s,%s,%s,%s,%s,%s::jsonb,%s)',(nid,note['rev'],policy['rev'],provider,RULE,tags,categories,json.dumps(provenance),applied))
        overrides={str(x['note_id']):x for x in c.execute('SELECT * FROM manual_annotations')}
        candidates=[]
        for peer in peers:
            pt,pc=infer(peer['title'],peer['body']);pm=overrides.get(str(peer['id']),{'tags':[],'categories':[],'suppressions':{}})
            pt=pm['tags']+[x for x in pt if x not in pm['suppressions'].get('tags',[])]
            pc=pm['categories'] or [x for x in pc if x not in pm['suppressions'].get('categories',[])]
            score=len(set(tags+manual['tags'])&set(pt))+int(bool(set(categories+manual['categories'])&set(pc)))
            pid=str(peer['id'])
            if score>=2 and pid not in supp.get('related',[]) and pid not in {str(x) for x in manual['related']}:candidates.append((score,pid,peer['rev']))
        if suggestion:
            for pid in suggestion['related']:
                peer=next((p for p in peers if str(p['id'])==pid),None)
                if peer and pid not in supp.get('related',[]) and pid not in {str(x) for x in manual['related']} and pid not in {x[1] for x in candidates}:candidates.append((2,pid,peer['rev']))
        for score,pid,rev in sorted(candidates,key=lambda x:(-x[0],x[1]))[:5]:
            relation_provenance=dict(provenance,target_manual_rev=overrides.get(pid,{}).get('rev',0))
            old=previous_relations.get(pid);when=old['applied'] if old and old['provenance']==relation_provenance and old['target_rev']==rev else datetime.now(timezone.utc)
            c.execute('INSERT INTO derived_relations(source,target,source_rev,target_rev,policy_rev,provider,rule_version,provenance,applied) VALUES(%s,%s,%s,%s,%s,%s,%s,%s::jsonb,%s)',(nid,pid,note['rev'],rev,policy['rev'],provider,RULE,json.dumps(relation_provenance),when))
            relationships.append({'id':pid,'rev':rev})
    with graph() as g:
        @unit_of_work(timeout=10)
        def write(tx):
            tx.run('MATCH (n:Note {id:$id})-[r:RELATED]->(b) WHERE NOT b.id IN $targets DELETE r',id=nid,targets=[p['id'] for p in relationships]).consume()
            tx.run('MATCH (n:Note {id:$id})-[r:MANUAL_RELATED]->(b) WHERE NOT b.id IN $targets DELETE r',id=nid,targets=[str(x) for x in manual['related']]).consume()
            if note['deleted']:tx.run('MATCH ()-[r:RELATED]->(n:Note {id:$id}) DELETE r',id=nid).consume()
            for peer in relationships:
                tx.run('MATCH (a:Note {id:$source}),(b:Note {id:$target}) MERGE (a)-[r:RELATED]->(b) SET r.source_rev=$sr,r.target_rev=$tr,r.policy_rev=$pr,r.provider=$provider,r.rule_version=$rule',source=nid,target=peer['id'],sr=note['rev'],tr=peer['rev'],pr=policy['rev'],rule=RULE,provider=provider).consume()
            if not note['deleted']:
                for target in manual['related']:tx.run('MATCH (a:Note {id:$source}),(b:Note {id:$target}) MERGE (a)-[r:MANUAL_RELATED]->(b) SET r.manual_rev=$rev',source=nid,target=str(target),rev=manual['rev']).consume()
        with g.session() as s:s.execute_write(write)
