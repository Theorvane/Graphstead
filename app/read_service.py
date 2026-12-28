"""Shared read semantics. An explicit note allowlist narrows before ranking."""
from uuid import UUID
from fastapi import HTTPException
from .store import db,graph,normalize,embed,vector,embedding_version
import re
from urllib.parse import quote

def resolve_target(target,notes):
    """Exactly one visible live workspace candidate; ambiguity discloses nothing."""
    if target.startswith('id:'):
        try:nid=str(UUID(target[3:]))
        except ValueError:return None
        return nid if nid in notes else None
    matches=[nid for nid,note in notes.items() if note['title']==target]
    return matches[0] if len(matches)==1 else None

def visible_notes(c,ids):
    suffix,params=allowed_sql(ids)
    return {str(n['id']):n for n in c.execute('SELECT id,title,body,rev,workspace_id FROM notes WHERE NOT deleted'+suffix,params)}

def scoped_wikilinks(notes):
    from .markdown import targets
    edges=[]
    for source,note in notes.items():
        peers={nid:n for nid,n in notes.items() if n['workspace_id']==note['workspace_id']}
        for target in targets(note['body']):
            resolved=resolve_target(target,peers)
            if resolved:edges.append({'source':source,'target':resolved,'kind':'wikilink'})
    return edges

def resolve_note(target,ids):
    with db() as c:return resolve_target(target,visible_notes(c,ids))

def allowed_sql(ids,column='id'):
    if hasattr(ids,'ids'):ids=ids.ids()
    if ids is None:ids=[]
    return ' AND '+column+'=ANY(%s::uuid[])',[list(ids)]
def read_note(nid,ids=None):
    nid=str(UUID(str(nid)))
    suffix,params=allowed_sql(ids)
    with db() as c:
        n=c.execute('SELECT * FROM notes WHERE id=%s AND NOT deleted'+suffix,[nid]+params).fetchone()
    if not n:raise HTTPException(404,'Note not found or outside permitted scope')
    if hasattr(ids,'require'):ids.require(nid)
    return n
def graph_data(ids=None):
    suffix,params=allowed_sql(ids)
    with db() as c:
        canonical=visible_notes(c,ids)
        live={nid:n['rev'] for nid,n in canonical.items()}
        manual={str(m['note_id']):m for m in c.execute('SELECT note_id,related,suppressions,rev FROM manual_annotations WHERE note_id=ANY(%s::uuid[])',(list(live),))}
        policy=c.execute('SELECT enabled,rev FROM organization_settings WHERE id=1').fetchone()
        derived=c.execute('SELECT * FROM derived_relations WHERE source=ANY(%s::uuid[]) AND target=ANY(%s::uuid[]) AND policy_rev=%s',(list(live),list(live),policy['rev'])).fetchall() if policy['enabled'] else []
    valid={}
    for d in derived:
        source,target=str(d['source']),str(d['target']);sm=manual.get(source,{});tm=manual.get(target,{})
        if canonical[source]['workspace_id']==canonical[target]['workspace_id'] and live[source]==d['source_rev'] and live[target]==d['target_rev'] and d['provenance'].get('manual_rev',0)==sm.get('rev',0) and d['provenance'].get('target_manual_rev',0)==tm.get('rev',0) and target not in sm.get('suppressions',{}).get('related',[]):valid[(source,target)]=d
    # Source wiki graph does not depend on worker progress, a model or Neo4j.
    edges=scoped_wikilinks(canonical)
    for (a,b),relation in valid.items():
        edges.append({'source':a,'target':b,'kind':'automatic','provenance':relation['provenance']})
    for a,annotation in manual.items():
        for b in annotation['related']:
            b=str(b)
            if b in live and canonical[a]['workspace_id']==canonical[b]['workspace_id']:
                edges.append({'source':a,'target':b,'kind':'manual_related'})
    node_ids=set(list(canonical)[:5000])
    return {'nodes':[{'id':nid,'title':note['title']} for nid,note in canonical.items() if nid in node_ids],
            'edges':[edge for edge in edges if edge['source'] in node_ids and edge['target'] in node_ids][:20000]}
def backlinks(nid,ids=None):
    read_note(nid,ids)
    data=graph_data(ids);sources={e['source'] for e in data['edges'] if e['target']==str(nid)}
    result=[]
    from .markdown import md
    from .chunking import slug
    for n in data['nodes']:
        if n['id'] not in sources:continue
        source=read_note(n['id'],ids);heading='introduction';found=False
        for block in md.parse(source['body']):
            if block.type=='inline':
                for token in block.children or []:
                    if token.meta.get('wiki_target') and resolve_note(token.meta['wiki_target'],ids)==str(nid):
                        result.append(dict(n,context=block.content[:220],anchor=heading,revision=source['rev'],kind='wikilink'));found=True;break
                if found:break
            if block.type=='heading_open':pass
            if block.type=='inline' and re.match(r'^#{1,6}\s',source['body'].splitlines()[block.map[0]] if block.map else ''):heading=slug(block.content)
        if not found:
            kind='wikilink' if any(e['source']==n['id'] and e['target']==str(nid) and e['kind']=='wikilink' for e in data['edges']) else 'related'
            result.append(dict(n,context='',revision=source['rev'],kind=kind))
    return result
def baseline_search(q,mode='keyword',ids=None):
    q=normalize(q)
    if not q or len(q)>500:raise ValueError('Search requires 1–500 characters')
    if mode not in ['keyword','semantic','hybrid']:raise ValueError('Unknown search mode')
    if mode!='keyword':
        hits=search_notes(q,mode,ids,expand=False)
        unique={}
        for hit in hits:
            if hit['id'] not in unique:unique[hit['id']]={k:hit[k] for k in ('id','title','score')}
        return list(unique.values())
    results={};suffix,params=allowed_sql(ids)
    with db() as c:
        if mode in ['keyword','hybrid']:
            pattern='%'+q.replace('\\','\\\\').replace('%','\\%').replace('_','\\_')+'%'
            rows=c.execute("SELECT id,title FROM notes WHERE NOT deleted AND lower(title || ' ' || body) LIKE lower(%s)"+suffix+' ORDER BY title LIMIT 50',[pattern]+params).fetchall()
            for i,n in enumerate(rows):results[str(n['id'])]={'id':str(n['id']),'title':n['title'],'score':1/(61+i)}
        if mode in ['semantic','hybrid']:
            nsuffix,nparams=allowed_sql(ids,'n.id');v=vector(embed(q,query=True))
            rows=c.execute('SELECT n.id,n.title,max(1-(c.embedding <=> %s::vector)) AS score FROM chunks c JOIN notes n ON n.id=c.note_id WHERE NOT n.deleted'+nsuffix+' GROUP BY n.id ORDER BY score DESC LIMIT 50',[v]+nparams).fetchall()
            for i,n in enumerate(rows):
                k=str(n['id']);score=1/(61+i) if mode=='hybrid' else float(n['score'])
                if k in results:results[k]['score']+=score
                else:results[k]={'id':k,'title':n['title'],'score':score}
    return sorted(results.values(),key=lambda n:n['score'],reverse=True)[:20]

class SearchResults(list):
    semantic_available=True

def generation_ready(c,ids,model):
    suffix,params=allowed_sql(ids,'n.id')
    return not c.execute('''SELECT EXISTS(SELECT 1 FROM notes n LEFT JOIN knowledge_state k ON k.note_id=n.id
      LEFT JOIN index_generation_heads h ON h.workspace_id=n.workspace_id LEFT JOIN index_generations g ON g.id=h.generation_id
      WHERE NOT n.deleted'''+suffix+''' AND (n.indexed<>n.rev OR k.revision IS DISTINCT FROM n.rev OR k.model_version IS DISTINCT FROM %s
      OR g.model_version IS DISTINCT FROM %s OR g.status IS DISTINCT FROM 'published')) AS incomplete''',params+[model,model]).fetchone()['incomplete']

def published_heads(c,ids):
    suffix,params=allowed_sql(ids,'n.id')
    return {str(r['workspace_id']):str(r['generation_id']) for r in c.execute('''SELECT DISTINCT n.workspace_id,h.generation_id
      FROM notes n JOIN index_generation_heads h ON h.workspace_id=n.workspace_id WHERE NOT n.deleted'''+suffix,params)}

def query_profile(c,ids):
    suffix,params=allowed_sql(ids,'n.id')
    profiles=[r['batch_size'] for r in c.execute('''SELECT DISTINCT g.batch_size FROM notes n
      JOIN index_generation_heads h ON h.workspace_id=n.workspace_id JOIN index_generations g ON g.id=h.generation_id
      WHERE NOT n.deleted AND g.status='published' '''+suffix,params)]
    if len(profiles)>1:raise RuntimeError('mixed_query_profiles')
    return profiles[0] if profiles else None

def canonical_lexical(q,ids):
    """Cold-cache lexical fallback. Filter canonical sources before scoring."""
    from .chunking import sections
    tokens=re.findall(r'\w+',q.lower())[:12] or [q.lower()]
    suffix,params=allowed_sql(ids)
    patterns=['%'+t.replace('\\','\\\\').replace('%','\\%').replace('_','\\_')+'%' for t in tokens]
    with db() as c:
        notes=c.execute("SELECT id,title,body,rev,workspace_id FROM notes WHERE NOT deleted"+suffix+" AND lower(title || ' ' || body) LIKE ANY(%s) ORDER BY id LIMIT 200",params+[patterns]).fetchall()
    ranked=[]
    for note in notes:
        for part,chunk in enumerate(sections(note['body'])):
            score=sum(chunk['content'].lower().count(t)+2*chunk['heading'].lower().count(t)+3*note['title'].lower().count(t) for t in tokens)
            if not score:continue
            nid=str(note['id'])
            ranked.append({'id':nid,'title':note['title'],'score':score,'snippet':chunk['content'][:420],'passage':chunk['content'],
                'revision':note['rev'],'anchor':chunk['anchor'],'heading':chunk['heading'],'start_line':chunk['start_line'],'end_line':chunk['end_line'],
                'citation_id':f"wiki:{nid}:r{note['rev']}:{chunk['anchor']}:{part}:{chunk['content_hash'][:12]}",
                'content_hash':chunk['content_hash'],'model_version':'canonical-source-v1','retrieval':['lexical'],
                'url':'/?'+('workspace='+ids.principal.workspace_id+'&' if hasattr(ids,'principal') else '')+'note='+nid+'&rev='+str(note['rev'])+'&anchor='+quote(chunk['anchor'])})
    with db() as c:
        live={str(n['id']):n['rev'] for n in c.execute('SELECT id,rev FROM notes WHERE NOT deleted'+allowed_sql(ids)[0],allowed_sql(ids)[1])}
    result=SearchResults([hit for hit in sorted(ranked,key=lambda h:(-h['score'],h['id'],h['start_line'])) if live.get(hit['id'])==hit['revision']][:20])
    result.semantic_available=False
    return result

def search_notes(q,mode='keyword',ids=None,expand=True):
    q=normalize(q)
    if not q or len(q)>500:raise ValueError('Search requires 1–500 characters')
    if mode not in ['keyword','semantic','hybrid']:raise ValueError('Unknown search mode')
    if mode=='keyword':return canonical_lexical(q,ids)
    fallback=canonical_lexical(q,ids) if mode=='hybrid' else []
    available=True
    try:
        with db() as c:profile=query_profile(c,ids)
        if profile is None:raise RuntimeError('published_generation_unavailable')
        version=embedding_version(profile=profile)
        with db() as c:
            ready=generation_ready(c,ids,version)
            heads=published_heads(c,ids)
        if not ready:raise RuntimeError('index_generation_unavailable')
        query_vector=vector(embed(q,query=True,model_version=version,profile=profile))
    except Exception:
        if mode=='semantic':raise HTTPException(503,'Local semantic index unavailable')
        return canonical_lexical(q,ids)
    suffix,params=allowed_sql(ids,'n.id');ranked={}
    select='SELECT r.*,n.title,n.workspace_id FROM retrieval_chunks r JOIN notes n ON n.id=r.note_id WHERE NOT n.deleted AND r.rev=n.rev AND (%s::text IS NULL OR r.model_version=%s)'+suffix
    model_params=[version,version]
    with db() as c:
        if mode in ['keyword','hybrid']:
            tokens=re.findall(r'\w+',q.lower())[:12] or [q.lower()]
            patterns=['%'+t.replace('\\','\\\\').replace('%','\\%').replace('_','\\_')+'%' for t in tokens]
            rows=c.execute(select+" AND lower(n.title || ' ' || r.heading || ' ' || r.content) LIKE ANY(%s) LIMIT 200",model_params+params+[patterns]).fetchall()
            rows.sort(key=lambda r:(sum((r['content'].lower().count(t)+2*r['heading'].lower().count(t)+3*r['title'].lower().count(t)) for t in tokens),q.lower() in r['content'].lower()),reverse=True)
            for i,row in enumerate(rows[:50]):ranked[row['citation_id']]={'row':row,'score':1/(61+i),'methods':['lexical']}
        if mode in ['semantic','hybrid']:
            rows=c.execute(select+' ORDER BY r.embedding <=> %s::vector LIMIT 50',model_params+params+[query_vector]).fetchall()
            for i,row in enumerate(rows):
                key=row['citation_id'];score=1/(61+i)
                if key in ranked:ranked[key]['score']+=score;ranked[key]['methods'].append('vector')
                else:ranked[key]={'row':row,'score':score,'methods':['vector']}
        if mode=='hybrid' and expand and ranked:
            seeds=[]
            for r in sorted(ranked.values(),key=lambda x:x['score'],reverse=True):
                item={'id':str(r['row']['note_id']),'rev':r['row']['rev']}
                if item not in seeds:seeds.append(item)
                if len(seeds)==5:break
            lsuffix,lparams=allowed_sql(ids)
            live=[{'id':str(n['id']),'rev':n['rev']} for n in c.execute('SELECT id,rev FROM notes WHERE NOT deleted'+lsuffix,lparams)]
            try:
                resolved=scoped_wikilinks(visible_notes(c,ids))
                with graph() as g:
                    ns,_,_=g.execute_query('MATCH (a:Note)-[:LINKS]-(b:Note) WHERE any(s IN $seeds WHERE a.id=s.id AND a.rev=s.rev) AND any(v IN $live WHERE b.id=v.id AND b.rev=v.rev) AND any(e IN $resolved WHERE (e.source=a.id AND e.target=b.id) OR (e.source=b.id AND e.target=a.id)) RETURN DISTINCT b.id AS id LIMIT 20',seeds=seeds,live=live,resolved=resolved)
                # A neighbor may already be a dense/lexical seed. Its actual
                # one-hop graph evidence still contributes a bounded rerank bonus.
                neighbors=[n['id'] for n in ns]
                if neighbors:
                    rows=c.execute(select+' AND n.id=ANY(%s::uuid[]) ORDER BY r.embedding <=> %s::vector LIMIT 20',model_params+params+[neighbors,query_vector]).fetchall()
                    for i,row in enumerate(rows):
                        key=row['citation_id'];bonus=.35/(61+i)
                        if key in ranked:ranked[key]['score']+=bonus;ranked[key]['methods'].append('graph_neighbor')
                        else:ranked[key]={'row':row,'score':bonus,'methods':['graph_neighbor']}
            except Exception:
                # Graph expansion is optional; local lexical/vector search remains available.
                pass
    # Recheck current revision and authorization immediately before exposing text.
    # A concurrent edit/delete can only remove a result, never expose old snippets.
    result=SearchResults();result.semantic_available=available
    with db() as c:
        if not generation_ready(c,ids,version) or published_heads(c,ids)!=heads:
            if mode=='semantic':raise HTTPException(503,'Local semantic index unavailable')
            return canonical_lexical(q,ids)
        live={str(n['id']):n['rev'] for n in c.execute('SELECT id,rev FROM notes WHERE NOT deleted'+allowed_sql(ids)[0],allowed_sql(ids)[1])}
    for hit in sorted(ranked.values(),key=lambda r:r['score'],reverse=True):
        r=hit['row'];nid=str(r['note_id'])
        if live.get(nid)!=r['rev']:continue
        content=r['content'];pos=content.lower().find(q.lower());start=max(0,pos-70) if pos>=0 else 0
        result.append({'id':nid,'title':r['title'],'score':hit['score'],'snippet':content[start:start+420],'passage':content,
            'revision':r['rev'],'anchor':r['anchor'],'heading':r['heading'],'start_line':r['start_line'],'end_line':r['end_line'],
            'citation_id':r['citation_id'],'content_hash':r['content_hash'],'model_version':r['model_version'],'index_generation':heads.get(str(r['workspace_id'])),'retrieval':hit['methods'],
            'url':'/?'+('workspace='+ids.principal.workspace_id+'&' if hasattr(ids,'principal') else '')+'note='+nid+'&rev='+str(r['rev'])+'&anchor='+quote(r['anchor'])})
        if len(result)==20:break
    present={hit['citation_id'] for hit in result}
    for i,hit in enumerate(fallback):
        if hit['citation_id'] not in present:
            result.append(dict(hit,score=.75/(61+i)))
    result.sort(key=lambda hit:hit['score'],reverse=True)
    del result[20:]
    return result
