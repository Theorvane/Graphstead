"""Synthetic-only authenticated remote E2E; outputs evidence without credentials."""
import io,json,os,pathlib,statistics,time,uuid,zipfile
import httpx

access=json.loads(pathlib.Path(os.environ['WIKI_ACCESS']).read_text())
url=access['url']; ca=os.environ['WIKI_CA']; report={'url':url,'checks':[],'latency':{}}
c=httpx.Client(base_url=url,verify=ca,timeout=120,headers={'Origin':url})
def check(name,condition):
    assert condition,name
    report['checks'].append(name)
def req(method,path,**kwargs):
    r=c.request(method,'/api/'+path,**kwargs)
    assert r.is_success,(path,r.status_code,r.text[:100])
    return r
def wait_index():
    deadline=time.monotonic()+300
    while time.monotonic()<deadline:
        s=req('GET','status').json()
        if not s['jobs']: return s
        time.sleep(2)
    raise AssertionError('Indexing did not converge')

try:
    for path in ['notes','search?q=synthetic','graph','export','status']:
        check('anonymous denied '+path.split('?')[0],c.get('/api/'+path).status_code==401)
    check('login origin denied',c.post('/api/login',headers={'Origin':'https://evil.invalid'},json={'username':'owner','password':'invalid'}).status_code==403)
    r=req('POST','login',json={'username':access['username'],'password':access['password']})
    csrf=r.json()['csrf']; c.headers['X-CSRF']=csrf
    cookie=r.headers['set-cookie'].lower()
    check('secure session flags',all(x in cookie for x in ['secure','httponly','samesite=strict','path=/']))
    check('authenticated session',req('GET','session').json()['csrf']==csrf)
    check('csrf denied',c.post('/api/notes',headers={'X-CSRF':'invalid'},json={'title':'bad','body':''}).status_code==403)
    suffix=uuid.uuid4().hex[:8]
    titles=['Synthetic Garden '+suffix,'합성 천문학 '+suffix,'Synthetic Cooking '+suffix]
    bodies=[f'# Garden\n\nA small feline sleeps among plants. [[{titles[1]}]]\n\n고양이가 정원에서 잠을 잡니다.\n',
            '# 천문학\n\n별과 우주를 관측하는 망원경입니다.\n',
            '# Cooking\n\nBake bread in an oven with flour and yeast.\n']
    ids=[]
    for title,body in zip(titles,bodies): ids.append(req('POST','notes',json={'title':title,'body':body}).json()['id'])
    check('create and exact Markdown read',req('GET','notes/'+ids[0]).json()['body']==bodies[0])
    p=req('POST','preview',json={'body':'# Preview\n<script>alert(1)</script>\n[bad](javascript:alert(1))\n<img src=x onerror=alert(1)>\n[['+titles[1]+']]'}).json()['html']
    check('preview sanitized with scoped ID wikilink','<script>' not in p and '<img' not in p and 'href="javascript:' not in p and '/?note='+ids[1] in p and '<h1 id="preview">' in p)
    p=req('POST','preview',json={'body':'`[[code only]]`\n\n```\n[[not a link]]\n```'}).json()['html']
    check('code is excluded from wikilinks','/?title=' not in p and '[[code only]]' in p and '[[not a link]]' in p)
    wait_index()
    g=req('GET','graph').json()
    check('Neo4j graph edge',any(e['source']==ids[0] and e['target']==ids[1] and e['kind']=='wikilink' for e in g['edges']))
    check('Neo4j backlinks',any(n['id']==ids[0] for n in req('GET','backlinks/'+ids[1]).json()))
    kw=req('GET','search',params={'q':'망원경','mode':'keyword'}).json()
    check('Korean keyword retrieval',any(n['id']==ids[1] for n in kw))
    sem=req('GET','search',params={'q':'a cat resting outdoors','mode':'semantic'}).json()
    check('semantic paraphrase retrieval',any(n['id']==ids[0] and 'vector' in n['retrieval'] for n in sem))
    # Section retrieval tokenizes lexical queries; avoid common substring "a".
    paraphrase='felines resting outdoors'
    check('keyword differs from semantic',not req('GET','search',params={'q':paraphrase,'mode':'keyword'}).json() and any(n['id']==ids[0] for n in req('GET','search',params={'q':paraphrase,'mode':'semantic'}).json()))
    old=req('GET','notes/'+ids[0]).json()
    req('PUT','notes/'+ids[0],json={'title':titles[0],'body':'# Updated\n\nRecoverymarker '+suffix,'rev':old['rev']})
    check('stale update conflict',c.put('/api/notes/'+ids[0],json={'title':titles[0],'body':'stale','rev':old['rev']}).status_code==409)
    wait_index()
    check('update backlink removed',not any(n['id']==ids[0] for n in req('GET','backlinks/'+ids[1]).json()))
    check('update keyword recovered',any(n['id']==ids[0] for n in req('GET','search',params={'q':'Recoverymarker '+suffix,'mode':'keyword'}).json()))
    exp=req('GET','export')
    with zipfile.ZipFile(io.BytesIO(exp.content)) as z:
        check('portable Markdown export',titles[1]+'.md' in z.namelist() and z.read(titles[1]+'.md').decode()==bodies[1])
    imported='Synthetic Import '+suffix
    buf=io.BytesIO()
    with zipfile.ZipFile(buf,'w') as z:z.writestr(imported+'.md','# Imported\n\n[['+titles[1]+']]')
    result=req('POST','import',files={'file':('synthetic.zip',buf.getvalue(),'application/zip')}).json()
    ids.extend(result['created'])
    check('archive import',len(result['created'])==1)
    bad=io.BytesIO()
    with zipfile.ZipFile(bad,'w') as z:z.writestr('../escape.md','bad')
    check('archive traversal denied',c.post('/api/import',files={'file':('bad.zip',bad.getvalue(),'application/zip')}).status_code==400)
    repeated=req('POST','import',files={'file':('repeat.zip',buf.getvalue(),'application/zip')}).json()['created']
    ids.extend(repeated)
    check('duplicate display title import gets new identity',len(repeated)==1 and repeated[0]!=ids[3])
    req('POST','reindex'); wait_index()
    check('full reindex recovery',any(n['id']==ids[3] for n in req('GET','backlinks/'+ids[1]).json()))
    n=req('GET','notes/'+ids[1]).json();req('DELETE','notes/'+ids[1],json={'rev':n['rev']})
    check('delete immediate read denial',c.get('/api/notes/'+ids[1]).status_code==404)
    wait_index()
    check('delete graph recovery',not any(n['id']==ids[1] for n in req('GET','graph').json()['nodes']))
    check('delete search recovery',not any(n['id']==ids[1] for n in req('GET','search',params={'q':'망원경','mode':'hybrid'}).json()))
    # Fixed representative synthetic corpus: 100 short notes plus surviving tests.
    corpus=[]
    for i in range(100):
        title=f'Synthetic Benchmark {suffix} {i:03}'
        corpus.append(req('POST','notes',json={'title':title,'body':f'# Synthetic {i}\n\n한국어 정원 기록과 astronomy telescope observation {i}. '+('Plants and stars. '*12)}).json()['id'])
    s=wait_index(); report['latency']['live_notes']=s['total'];report['latency']['corpus']='100 synthetic ~300-character notes plus existing synthetic fixtures; 30 warm sequential HTTPS trials per mode from the test client'
    for mode,q in [('keyword','정원'),('semantic','observing stars with a telescope'),('hybrid','우주 관측')]:
        req('GET','search',params={'q':q,'mode':mode})
        values=[]
        for _ in range(30):
            start=time.perf_counter();req('GET','search',params={'q':q,'mode':mode});values.append((time.perf_counter()-start)*1000)
        report['latency'][mode]={'trials':30,'median_ms':round(statistics.median(values),2),'p95_ms':round(sorted(values)[28],2),'max_ms':round(max(values),2)}
    report['persist_ids']=[ids[0],ids[2],ids[3]]
    report['source_revision']=req('GET','status').json()['revision']
    check('logout session revoked',req('POST','logout').json()['ok'] and c.get('/api/session').status_code==401)
    report['ok']=True
finally:
    pathlib.Path(os.environ.get('WIKI_REPORT','test-results/e2e.json')).parent.mkdir(parents=True,exist_ok=True)
    pathlib.Path(os.environ.get('WIKI_REPORT','test-results/e2e.json')).write_text(json.dumps(report,ensure_ascii=False,indent=2)+'\n')
    print(json.dumps({'ok':report.get('ok',False),'checks':len(report['checks']),'latency':report['latency']},ensure_ascii=False))
