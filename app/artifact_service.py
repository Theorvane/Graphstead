"""Local excerpt/signal artifacts; live source intersection precedes all exposure."""
import contextlib
import hashlib
import json
from uuid import UUID,uuid4
from fastapi import HTTPException
from psycopg.types.json import Jsonb
from psycopg import errors
from .store import db, links
from .access import version
from .workspace_migration import POLICY_LOCK
from .domain.knowledge import identity
from .chunking import sections

RULE='local-excerpts-signals-v1'
SCHEMA='derived-artifact-v1'
MAX_NODES=32
MAX_SOURCES=64
MAX_BYTES=65536


class Unavailable(Exception):
    pass


def digest(value):
    return hashlib.sha256(json.dumps(value,sort_keys=True,separators=(',',':'),ensure_ascii=False).encode()).hexdigest()


def identifier(value):
    try:return str(UUID(str(value)))
    except (ValueError,TypeError):raise ValueError('Valid artifact identifiers required') from None


def live(scope,c,write=False):
    if write or not scope.principal.token_id:scope.authenticate(c)
    state=scope.state or {}
    if state.get('auth_session') and not c.execute('SELECT 1 FROM sessions WHERE token=%s AND user_id=%s AND expires>clock_timestamp()',
                                                 (state['auth_session'],scope.principal.user_id)).fetchone():
        raise HTTPException(401,'Login required')
    if scope.principal.token_id and not c.execute('''SELECT 1 FROM mcp_tokens WHERE id=%s AND issuer_id=%s
        AND workspace_id=%s AND NOT revoked AND expires>clock_timestamp()''',
        (scope.principal.token_id,scope.principal.user_id,scope.principal.workspace_id)).fetchone():
        raise HTTPException(401,'Permission denied')


@contextlib.contextmanager
def transaction(scope,write=False):
    try:
        with db() as c:
            c.execute("SET LOCAL lock_timeout='3s'")
            c.execute("SET LOCAL statement_timeout='15s'")
            c.execute('SELECT pg_advisory_xact_lock'+('' if write else '_shared')+'(%s)',(POLICY_LOCK,))
            live(scope,c,write)
            yield c
            live(scope,c,write);scope.stamp(c)
    except (errors.LockNotAvailable,errors.QueryCanceled):raise HTTPException(503,'Artifact service busy') from None


def source_row(c,scope,nid,expected,allowed=None):
    if nid not in (set(scope.ids(c)) if allowed is None else allowed):raise Unavailable()
    note=c.execute('SELECT * FROM notes WHERE id=%s AND workspace_id=%s AND NOT deleted',
                   (nid,scope.principal.workspace_id)).fetchone()
    if not note:raise Unavailable()
    snapshot=identity(note,0)
    if type(expected.get('revision')) is not int:raise Unavailable()
    if any(expected.get(k)!=snapshot[k] for k in ('revision','content_sha256','projection_sha256')):raise Unavailable()
    available={(s['content_hash'],s['anchor'],s['start_line'],s['end_line']):s for s in sections(note['body'])}
    selected=expected.get('sections')
    if not isinstance(selected,list) or not selected or len(selected)>64:raise Unavailable()
    chosen=[]
    for entry in selected:
        if not isinstance(entry,dict) or set(entry)!={'content_hash','anchor','start_line','end_line'}:raise Unavailable()
        if not isinstance(entry['content_hash'],str) or not isinstance(entry['anchor'],str):raise Unavailable()
        if type(entry['start_line']) is not int or type(entry['end_line']) is not int:raise Unavailable()
        section=available.get(tuple(entry[k] for k in ('content_hash','anchor','start_line','end_line')))
        if not section:raise Unavailable()
        chosen.append(section)
    return note,chosen


def closure(c,scope,aid,number=None,allow_invalidated=False,path=(),seen=None,allowed=None,memo=None):
    """Bounded DAG walk, including immutable hashes and every live canonical leaf."""
    seen=set() if seen is None else seen
    memo={} if memo is None else memo
    allowed=set(scope.ids(c)) if allowed is None else allowed
    if aid in path or len(path)>=8:raise Unavailable()
    if number is not None and (aid,number) in memo:
        cached,height=memo[(aid,number)]
        if len(path)+height>8 or any(node[0] in path for node in cached[2]):raise Unavailable()
        return cached
    if len(seen)>=MAX_NODES:raise Unavailable()
    head=c.execute('SELECT * FROM artifact_heads WHERE workspace_id=%s AND artifact_id=%s',
                   (scope.principal.workspace_id,aid)).fetchone()
    if not head or (head['status']!='current' and not allow_invalidated) or (number is not None and number!=head['version']):raise Unavailable()
    number=head['version'];key=(aid,number)
    row=c.execute('SELECT * FROM artifact_versions WHERE workspace_id=%s AND artifact_id=%s AND version=%s',
                  (scope.principal.workspace_id,aid,number)).fetchone()
    if not row or row['rule_version']!=RULE or row['schema_version']!=SCHEMA or row['payload_sha256']!=digest(row['payload']):raise Unavailable()
    seen.add(key);sources={};nodes={key};height=1
    for source in c.execute('SELECT * FROM artifact_sources WHERE workspace_id=%s AND artifact_id=%s AND version=%s',
                            (scope.principal.workspace_id,aid,number)).fetchall():
        nid=str(source['note_id']);source_row(c,scope,nid,source,allowed);sources[nid]=source
    if not sources or len(sources)>MAX_SOURCES:raise Unavailable()
    for dep in c.execute('SELECT * FROM artifact_dependencies WHERE workspace_id=%s AND artifact_id=%s AND version=%s',
                         (scope.principal.workspace_id,aid,number)).fetchall():
        dep_id=str(dep['dependency_id']);dep_version=dep['dependency_version']
        _,leaves,children=closure(c,scope,dep_id,dep_version,allow_invalidated,path+(aid,),seen,allowed,memo)
        height=max(height,1+memo[(dep_id,dep_version)][1])
        if not set(leaves)<=set(sources):raise Unavailable()
        nodes|=children
    if len(path)+height>8:raise Unavailable()
    result=(row,sources,nodes);memo[key]=(result,height)
    return result


def view(row,sources,nodes,c):
    graph=[]
    for aid,number in sorted(nodes):
        dependencies=c.execute('SELECT dependency_id,dependency_version FROM artifact_dependencies WHERE workspace_id=%s AND artifact_id=%s AND version=%s ORDER BY dependency_id',
                               (row['workspace_id'],aid,number)).fetchall()
        graph.append({'id':aid,'version':number,'dependencies':[{'id':str(d['dependency_id']),'version':d['dependency_version']} for d in dependencies]})
    return {'id':str(row['artifact_id']),'version':row['version'],'kind':row['kind'],'status':'current',
            'rule_version':row['rule_version'],'schema_version':row['schema_version'],
            'payload_sha256':row['payload_sha256'],'payload':row['payload'],'untrusted_data':True,'dependency_graph':graph,
            'sources':[{'note_id':nid,'revision':s['revision'],'content_sha256':s['content_sha256'],
                        'projection_sha256':s['projection_sha256'],'sections':[dict(part,citation_id=f"wiki:{nid}:r{s['revision']}:{part['anchor']}:{part['content_hash'][:12]}") for part in s['sections']]} for nid,s in sorted(sources.items())]}


def read(aid,scope):
    try:
        with transaction(scope) as c:
            row,sources,nodes=closure(c,scope,identifier(aid));return view(row,sources,nodes,c)
    except Unavailable:raise HTTPException(404,'Artifact unavailable') from None


def search(q,scope):
    if not isinstance(q,str) or len(q)>500:raise ValueError('Artifact query exceeds capacity')
    with transaction(scope) as c:
        candidates=c.execute('SELECT artifact_id FROM artifact_heads WHERE workspace_id=%s ORDER BY artifact_id',
                             (scope.principal.workspace_id,)).fetchall()
        eligible=[]
        allowed=set(scope.ids(c))
        for candidate in candidates:
            try:row,sources,nodes=closure(c,scope,str(candidate['artifact_id']),allowed=allowed)
            except Unavailable:continue
            # No hidden candidate title/body/count influences selection/rank.
            text=row['payload']['title']+'\n'+row['payload']['markdown']
            score=text.casefold().count(q.casefold()) if q else 1
            if score:eligible.append((score,view(row,sources,nodes,c)))
        return [item for _,item in sorted(eligible,key=lambda x:(-x[0],x[1]['id']))[:20]]


def publish(body,scope):
    required={'request_id','artifact_id','expected_version','kind','sources','dependencies'}
    if not isinstance(body,dict) or set(body)!=required:raise ValueError('Exact artifact publication fields required')
    aid=identifier(body['artifact_id']) if body['artifact_id'] is not None else None
    request=identifier(body['request_id']);kind=body['kind']
    if kind not in ('wiki','summary','ontology') or type(body['expected_version']) is not int or body['expected_version']<0:raise ValueError('Invalid artifact kind/version')
    if not isinstance(body['sources'],list) or not isinstance(body['dependencies'],list) or len(body['sources'])>MAX_SOURCES or len(body['dependencies'])>MAX_NODES:raise ValueError('Artifact provenance exceeds capacity')
    intent=digest(body)
    try:
        with transaction(scope,True) as c:
            scope.admin(c);wid=scope.principal.workspace_id
            prior=c.execute('SELECT * FROM artifact_publications WHERE workspace_id=%s AND user_id=%s AND request_id=%s',(wid,scope.principal.user_id,request)).fetchone()
            if prior:
                if str(prior['user_id'])!=scope.principal.user_id or prior['intent_sha256']!=intent:raise HTTPException(409,'Publication request changed')
                row,sources,nodes=closure(c,scope,str(prior['artifact_id']),prior['version']);return view(row,sources,nodes,c)
            count=c.execute('SELECT count(*) AS n FROM artifact_publications WHERE workspace_id=%s',(wid,)).fetchone()['n']
            if count>=512:raise HTTPException(409,'Artifact retention capacity exceeded')
            creating=aid is None
            if creating:
                if body['expected_version']!=0:raise ValueError('New artifact requires expected version zero')
                if c.execute('SELECT count(*) AS n FROM artifact_identifiers WHERE workspace_id=%s',(wid,)).fetchone()['n']>=64:raise HTTPException(409,'Artifact capacity exceeded')
                aid=str(uuid4())
            head=c.execute('SELECT * FROM artifact_heads WHERE workspace_id=%s AND artifact_id=%s',(wid,aid)).fetchone()
            if not creating and not head:raise Unavailable()
            current=head['version'] if head else 0
            # Purged identifiers cannot reuse a prior immutable version number.
            counter=c.execute('SELECT last_version FROM artifact_identifiers WHERE workspace_id=%s AND artifact_id=%s',(wid,aid)).fetchone()
            latest=counter['last_version'] if counter else 0
            if body['expected_version']!=current:raise HTTPException(409,'Artifact version changed')
            number=latest+1
            if number>8:raise HTTPException(409,'Artifact version capacity exceeded')
            sources={};fragments=[];signals=[];dependencies=[];nodes=set();allowed=set(scope.ids(c))
            for expected in body['sources']:
                if not isinstance(expected,dict) or set(expected)!={'note_id','revision','content_sha256','projection_sha256','sections'}:raise ValueError('Exact source provenance required')
                nid=identifier(expected['note_id']);note,chosen=source_row(c,scope,nid,expected,allowed)
                if nid in sources:raise ValueError('Duplicate source')
                sources[nid]=expected
                for section in chosen:
                    fragments.append(section['content'])
                    signals.append({'kind':'markdown_signal','heading':section['heading'],'wiki_links':links(section['content'])})
            for expected in body['dependencies']:
                if not isinstance(expected,dict) or set(expected)!={'artifact_id','version'} or type(expected['version']) is not int:raise ValueError('Exact dependency version required')
                dep=identifier(expected['artifact_id'])
                if dep==aid or any(d[0]==dep for d in dependencies):raise Unavailable()
                # Explicit owner publication may revalidate an invalidated
                # dependency, but never an old head/source revision or grant.
                row,leaves,children=closure(c,scope,dep,expected['version'],allow_invalidated=True,allowed=allowed)
                if any(node[0]==aid for node in children):raise Unavailable()
                nodes|=children;dependencies.append((dep,expected['version']));fragments.append(row['payload']['markdown'])
                for nid,leaf in leaves.items():
                    if nid in sources:
                        if any(sources[nid][k]!=leaf[k] for k in ('revision','content_sha256','projection_sha256')):raise Unavailable()
                        merged={digest(x):x for x in sources[nid]['sections']+leaf['sections']}
                        sources[nid]=dict(sources[nid],sections=list(merged.values()))
                    else:sources[nid]=leaf
            if not sources or len(sources)>MAX_SOURCES or len(nodes)>=MAX_NODES:raise ValueError('Artifact closure exceeds capacity')
            proof=[{k:(nid if k=='note_id' else source[k]) for k in ('note_id','revision','content_sha256','projection_sha256','sections')}
                   for nid,source in sorted(sources.items())]
            if len(json.dumps(proof,ensure_ascii=False).encode())>MAX_BYTES:raise ValueError('Artifact provenance exceeds capacity')
            payload={'title':'Local '+kind+' excerpts/signals','markdown':'\n\n'.join(fragments),
                     'signals':signals,'interpretation':'Markdown excerpts/signals only; no entity/fact extraction','untrusted_data':True}
            if len(json.dumps(payload,ensure_ascii=False).encode())>MAX_BYTES:raise ValueError('Artifact payload exceeds capacity')
            # Fence buffered old-head responses without letting hidden/unrelated
            # policy changes alter stable artifact availability or ranking.
            c.execute('UPDATE access_version SET version=version+1 WHERE id=1')
            epoch=version(c)
            c.execute('INSERT INTO artifact_identifiers VALUES(%s,%s,%s) ON CONFLICT(workspace_id,artifact_id) DO UPDATE SET last_version=excluded.last_version',(wid,aid,number))
            c.execute('INSERT INTO artifact_versions VALUES(%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,clock_timestamp())',
                      (wid,aid,number,kind,RULE,SCHEMA,Jsonb(payload),digest(payload),intent,scope.principal.user_id,epoch))
            for nid,source in sources.items():
                c.execute('INSERT INTO artifact_sources VALUES(%s,%s,%s,%s,%s,%s,%s,%s)',
                          (wid,aid,number,nid,source['revision'],source['content_sha256'],source['projection_sha256'],Jsonb(source['sections'])))
            for dep,dep_version in dependencies:c.execute('INSERT INTO artifact_dependencies VALUES(%s,%s,%s,%s,%s)',(wid,aid,number,dep,dep_version))
            c.execute("INSERT INTO artifact_heads VALUES(%s,%s,%s,'current') ON CONFLICT(workspace_id,artifact_id) DO UPDATE SET version=excluded.version,status='current'",(wid,aid,number))
            for dep,dep_version in nodes:c.execute("UPDATE artifact_heads SET status='current' WHERE workspace_id=%s AND artifact_id=%s AND version=%s",(wid,dep,dep_version))
            c.execute('INSERT INTO artifact_publications VALUES(%s,%s,%s,%s,%s,%s)',(wid,request,scope.principal.user_id,aid,number,intent))
            # Re-evaluate closure after writes; transaction rollback covers all
            # version/head/request rows if policy or source proof is invalid.
            scope.admin(c)
            row,leaves,nodes=closure(c,scope,aid,number);return view(row,leaves,nodes,c)
    except Unavailable:raise HTTPException(404,'Artifact unavailable') from None
