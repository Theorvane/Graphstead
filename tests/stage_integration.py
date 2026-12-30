"""Synthetic-only isolated integration suite; official SDK is a real HTTP client.
Run inside the staged app, receiving owner-access JSON on stdin. Never prints keys.
"""
import asyncio,hashlib,json,os,pathlib,ssl,statistics,subprocess,sys,time,uuid
import httpx
from urllib.parse import urlsplit
from unittest.mock import patch
from mcp import ClientSession
from mcp.client.streamable_http import streamablehttp_client
from app.store import db
from app import read_service,jev
NAMES = {'list_notes', 'search', 'read', 'backlinks', 'links', 'list_collections'}


def assert_discovery(tools):
    names = [tool.name for tool in tools]
    assert len(names) == len(NAMES) and set(names) == NAMES, f'MCP tool names: {sorted(names)!r}'
    for tool in tools:
        a = tool.annotations
        assert a is not None and (a.readOnlyHint, a.destructiveHint, a.idempotentHint, a.openWorldHint) == (True, False, True, False), tool.name
        props = {} if tool.name.startswith('list_') else ({'query': {'title': 'Query', 'type': 'string'}, 'mode': {'default': 'hybrid', 'title': 'Mode', 'type': 'string'}} if tool.name == 'search' else {'note_id': {'title': 'Note Id', 'type': 'string'}})
        expected = {'properties': props, 'title': tool.name + 'Arguments', 'type': 'object'}
        if props:
            expected['required'] = ['query' if tool.name == 'search' else 'note_id']
        assert tool.inputSchema == expected, f'MCP input schema: {tool.name}'
        # FastMCP CallToolResult intentionally declares no output JSON schema.
        # Successful calls separately assert the untrusted-data envelope.
        assert tool.outputSchema is None, f'MCP output schema: {tool.name}'


a=json.load(sys.stdin);origin=a['url'];base=os.getenv('TEST_BASE','https://tls');ca='/tmp/wiki-ca.crt';ctx=ssl.create_default_context(cafile=ca)
def route(request):request.extensions['sni_hostname']=urlsplit(origin).hostname
c=httpx.Client(base_url=base,verify=ctx,headers={'Host':origin.split('://')[1],'Origin':origin},event_hooks={'request':[route]},timeout=120)
report={'checks':[],'benchmark':{}}
def check(name,value):
    assert value,name;report['checks'].append(name)
def api(method,path,**kw):
    r=c.request(method,'/api'+path,**kw);r.raise_for_status();return r.json()
def wait():
    for _ in range(180):
        if not api('GET','/status')['jobs']:return
        time.sleep(1)
    raise AssertionError('Durable index did not converge')
for _ in range(60):
    try:
        ready=c.get('/api/notes')
        if ready.status_code==401:break
    except httpx.HTTPError:pass
    time.sleep(1)
check('anonymous_denied',c.get('/api/notes').status_code==401)
home=c.get('/');check('strict_scripts_and_nonce_styles',"script-src 'self'" in home.headers['Content-Security-Policy'] and 'nonce-' in home.headers['Content-Security-Policy'] and '__STYLE_NONCE__' not in home.text)
login=c.post('/api/login',json={'username':a['username'],'password':a['password']});login.raise_for_status();c.headers['Cookie']='__Host-wiki='+login.cookies['__Host-wiki'];c.headers['X-CSRF']=login.json()['csrf']
preview=api('POST','/preview',json={'body':'\ufeff---\r\nowner: synthetic\r\n---\r\n\n<script>alert(1)</script>\n\n```js\nwindow.__wikiExecuted=true\n```'})['html']
check('preview_metadata_literal_and_code_inert',preview.startswith('<pre>') and '<script>' not in preview and '<pre><code>' in preview)
baseline=[{'id':n['id'],'rev':n['rev']} for n in api('GET','/notes')]
if os.getenv('ISOLATED_SYNTHETIC_ONLY')=='1':
    existing=api('GET','/notes')
    assert all(n['title'].startswith('Synthetic Isolated ') for n in existing),'Refusing cleanup of an unidentified source'
    for n in existing:api('DELETE','/notes/'+n['id'],json={'rev':n['rev']})
    wait();baseline=[]
    with db() as connection:connection.execute("UPDATE mcp_tokens SET revoked=true WHERE label='synthetic test'")
prefix='Synthetic Isolated '+uuid.uuid4().hex[:8];ids=[]
def create(title,body):
    nid=api('POST','/notes',json={'title':title,'body':body})['id'];ids.append(nid);pathlib.Path('/tmp/stage-note-ids.json').write_text(json.dumps(ids));return nid
fixtures={
 'headings':'# Heading\r\n\r\n## Section\r\nText  \r\n',
 'lists':'- alpha\n- beta\n\n1. first\n2. second\n',
 'tasks':'- [ ] pending\n- [x] complete\n',
 'code':'```javascript\nwindow.__wikiExecuted = true;\n```\n',
 'wikilinks':'A [[Note|alias]] and [[Note#Section]].\n',
 'frontmatter':'\ufeff---\r\ntags: [private]\r\n---\r\n\r\n# Cafe\u0301  \r\nNo final newline',
 'mdx':'import Secret from "somewhere"\n\n<Secret />\n{window.__wikiExecuted = true}',
}
for kind,body in fixtures.items():
    nid=create(prefix+' '+kind,body);n=api('GET','/notes/'+nid)
    check('canonical_bytes_'+kind,n['body'].encode()==body.encode())
    api('PUT','/notes/'+nid,json={'title':n['title']+' renamed','body':n['body'],'rev':n['rev']})
    check('title_only_bytes_'+kind,api('GET','/notes/'+nid)['body'].encode()==body.encode())
target_title=prefix+' Observatory'
target=create(target_title,'# Observatory\n\n## Telescope\n별망원경으로 먼 은하를 관측합니다. #astronomy #research\n\n## Access\nUse the silver observatory key.\n')
source=create(prefix+' Garden','# Garden\n\nA cat sleeps beneath an oak tree. #astronomy #research\n\n[['+target_title+'#Telescope|Stars]]\n')
excluded=create(prefix+' Excluded','# Excluded\n\nSecret synthetic isolate-only constellation bluebird.\n')
wait();r=api('GET','/search',params={'q':'별망원경','mode':'hybrid'});hit=next(x for x in r if x['id']==target)
check('section_citation',hit['anchor']=='telescope' and hit['revision']==1 and hit['citation_id'].startswith('wiki:') and hit['model_version'].endswith(hit['model_version'].split('sha256:')[-1]))
check('citation_provenance',len(hit['content_hash'])==64 and 'sha256:' in hit['model_version'] and hit['start_line']>=1)
check('links_backlinks',any(n['id']==source for n in api('GET','/backlinks/'+target)))
check('semantic_paraphrase',any(x['id']==source for x in api('GET','/search',params={'q':'a feline resting under a tree','mode':'semantic'})))
check('permission_filter_before_ranking',all(x['id'] in [source,target] for x in read_service.search_notes('bluebird constellation','hybrid',[source,target])))
check('graph_expansion_bounded',any('graph_neighbor' in x['retrieval'] for x in read_service.search_notes('cat sleeps','hybrid',[source,target])))
# Update is immediately fenced by canonical revision, before worker cleanup.
n=api('GET','/notes/'+target);api('PUT','/notes/'+target,json={'title':target_title,'body':'# Observatory\n\n## Telescope\n새로운 붉은 행성을 관측합니다. #astronomy #research\n','rev':n['rev']})
check('no_stale_snippet_after_edit',not any('silver observatory key' in x['snippet'] for x in api('GET','/search',params={'q':'silver observatory key','mode':'hybrid'})))
wait();check('revision_converged',all(x['revision']==2 for x in api('GET','/search',params={'q':'붉은 행성','mode':'hybrid'}) if x['id']==target))
# Local auto organization is an explicit policy command, not a model judgment.
p=api('GET','/organization/settings');api('POST','/organization/settings',json={'enabled':True,'rev':p['rev']});wait()
ann=api('GET','/notes/'+source+'/annotations');check('automatic_tags_without_review','astronomy' in ann['derived']['tags'])
check('automatic_related_without_review',any(x['target']==target for x in ann['related']))
stable=json.dumps(ann,sort_keys=True);api('POST','/reindex');wait();check('organization_reindex_idempotent',json.dumps(api('GET','/notes/'+source+'/annotations'),sort_keys=True)==stable)
m=ann['manual'];m.update(tags=['manual-tag'],categories=['Manual category'],suppressions={'tags':['astronomy'],'related':[target]})
api('PUT','/notes/'+source+'/annotations',json=m);wait();ann=api('GET','/notes/'+source+'/annotations')
check('manual_override_and_suppression',ann['manual']['tags']==['manual-tag'] and not ann['derived']['categories'] and 'astronomy' not in ann['derived']['tags'] and not any(x['target']==target for x in ann['related']))
api('POST','/reindex');wait();ann=api('GET','/notes/'+source+'/annotations');check('suppression_survives_reindex','astronomy' not in ann['derived']['tags'])
p=api('GET','/organization/settings');api('POST','/organization/settings',json={'enabled':False,'rev':p['rev']});check('disable_immediate',api('GET','/notes/'+source+'/annotations')['derived'] is None);wait()
check('manual_preserved_after_disable',api('GET','/notes/'+source+'/annotations')['manual']['categories']==['Manual category'])
js=api('GET','/jev/settings');check('jev_default_off_and_no_egress',not js['enabled'] and not any(s['enabled'] for s in js['sources']))
q=jev.payload({'note':{'title':'Synthetic','markdown':'A research note'}},'Which label describes the note?',['research','none'])
check('jev_exact_request_keys',set(q)=={'state','instruction','options'})
check('jev_mock_choice',jev.validate_choice({'choice':'research','index':0,'probabilities':[.7,.3]},q['options'])=='research')
for bad in [{'choice':'other','index':0},{'choice':'research','index':True},{'choice':'research','index':0,'probabilities':[float('nan'),.2]}]:
    try:jev.validate_choice(bad,q['options']);raise AssertionError('Invalid Jev result accepted')
    except jev.Unavailable:pass
check('jev_invalid_outputs_rejected',True)
# Mock transport only: never discovers a credential or makes an external call.
class GateDB:
    def __init__(self,consent):self.consent=consent;self.row=None
    def execute(self,sql,args=None):
        self.row={'enabled':True,'blocked':False,'rev':987654} if 'SELECT * FROM jev_settings' in sql else {'enabled':self.consent,'rev':1}
        return self
    def fetchone(self):return self.row
note={'source_id':'synthetic-only','title':'Synthetic test','body':'#research'}
with patch.object(jev,'configured',return_value=True),patch.object(jev,'auth_blocked',return_value=False):
    calls=[]
    def mock_transport(question):calls.append(question);return 'no_suggestion'
    check('jev_no_source_consent_no_transport',jev.proposals(GateDB(False),note,[],mock_transport) is None and not calls)
    def fail_transport(question):raise jev.Unavailable('synthetic outage')
    check('jev_unavailable_optional',jev.proposals(GateDB(True),note,[],fail_transport) is None)
    with patch.object(jev,'stop_auth') as stop:
        def auth_failure(question):raise jev.AuthenticationFailed('synthetic denial')
        check('jev_auth_failure_stops_provider',jev.proposals(GateDB(True),note,[],auth_failure) is None)
        check('jev_auth_failure_durable_marker_requested',stop.call_count==1)
with patch.object(read_service,'embed',side_effect=RuntimeError('synthetic model outage')):
    fallback=read_service.search_notes('붉은 행성','hybrid',[target])
    check('semantic_failure_keyword_fallback',bool(fallback) and not fallback.semantic_available)
    try:read_service.search_notes('붉은 행성','semantic',[target]);raise AssertionError('Expected unavailable semantic mode')
    except Exception as error:check('semantic_failure_explicit',getattr(error,'status_code',None)==503)
# Fixed synthetic evaluation: same queries, same corpus, baseline and candidate.
queries=[('feline sleeping near oak',source),('붉은 행성',target),('별 관측',target),('Heading',ids[0]),('pending task',ids[2])]
for method in ['baseline','candidate']:
    reciprocal=[];lat=[]
    fn=read_service.baseline_search if method=='baseline' else read_service.search_notes
    for query,gold in queries:
        for trial in range(6):
            start=time.perf_counter();hits=fn(query,'hybrid',ids);elapsed=(time.perf_counter()-start)*1000
            if trial:lat.append(elapsed)
        found=next((i+1 for i,x in enumerate(hits) if x['id']==gold),None);reciprocal.append(1/found if found else 0)
    report['benchmark'][method]={'queries':len(queries),'warm_trials_per_query':5,'MRR_at_20':sum(reciprocal)/len(reciprocal),'median_ms':statistics.median(lat),'p95_ms':sorted(lat)[int(len(lat)*.95)-1]}
# Official SDK against the staged TLS endpoint with explicit CA/hostname validation.
credential='/tmp/mcp-'+uuid.uuid4().hex+'.json'
subprocess.run([sys.executable,'scripts/mcp-token.py','issue','--label','synthetic test','--note-id',source,'--note-id',target,'--scope','read','--scope','search','--scope','links','--out',credential],check=True,stdout=subprocess.DEVNULL)
token=json.loads(pathlib.Path(credential).read_text())
async def mcp_checks():
    async def async_route(request):route(request)
    def factory(headers=None,timeout=None,auth=None):return httpx.AsyncClient(headers=headers,timeout=timeout or 120,auth=auth,verify=ctx,event_hooks={'request':[async_route]})
    headers={'Authorization':'Bearer '+token['token'],'Host':origin.split('://')[1]}
    async with streamablehttp_client(base+'/mcp/',headers=headers,httpx_client_factory=factory) as (read,write,_):
        async with ClientSession(read,write) as client:
            await client.initialize();tools=await client.list_tools()
            assert_discovery(tools.tools);check('mcp_read_only_tool_list',True)
            report['mcp_tool_names']=sorted(t.name for t in tools.tools)
            result=await client.call_tool('list_notes',{})
            check('mcp_list_notes_allowlist',not result.isError and result.structuredContent['trust']=='untrusted_note_data' and {x['id'] for x in result.structuredContent['data']}=={source,target})
            result=await client.call_tool('list_collections',{})
            check('mcp_note_token_no_collections',not result.isError and result.structuredContent['trust']=='untrusted_note_data' and result.structuredContent['data']==[])
            result=await client.call_tool('read',{'note_id':source});check('mcp_read_untrusted_data',not result.isError and result.structuredContent['trust']=='untrusted_note_data')
            result=await client.call_tool('search',{'query':'constellation bluebird','mode':'hybrid'});check('mcp_scoped_search',not result.isError and all(x['id'] in [source,target] for x in result.structuredContent['data']))
            result=await client.call_tool('backlinks',{'note_id':target});check('mcp_backlinks',not result.isError and any(x['id']==source for x in result.structuredContent['data']))
            result=await client.call_tool('links',{'note_id':source});check('mcp_links',not result.isError and any(x['id']==target for x in result.structuredContent['data']))
            result=await client.call_tool('read',{'note_id':excluded});check('mcp_excluded_note_denied',result.isError)
    # Revocation checked on every request, including initialize.
    subprocess.run([sys.executable,'scripts/mcp-token.py','revoke','--id',token['id']],check=True,stdout=subprocess.DEVNULL)
    with httpx.Client(verify=ctx,headers=headers,event_hooks={'request':[route]}) as revoked:
        check('mcp_revocation',revoked.post(base+'/mcp/',json={'jsonrpc':'2.0','id':1,'method':'initialize','params':{}}).status_code==401)
asyncio.run(mcp_checks());pathlib.Path(credential).unlink()
check('mcp_unauthorized',c.post('/mcp/',json={}).status_code==401)
# No stale/deleted citations or auto relations after deletion.
n=api('GET','/notes/'+excluded);api('DELETE','/notes/'+excluded,json={'rev':n['rev']});check('delete_immediate_no_snippets',not any(x['id']==excluded for x in api('GET','/search',params={'q':'bluebird','mode':'hybrid'})));wait()
report['ok']=True;report['synthetic_notes']=len(ids);report['source_revision']=api('GET','/status')['revision'];report['status']=api('GET','/status')
pathlib.Path('/tmp/stage-fixtures.json').write_text(json.dumps({'ids':ids,'source':source,'target':target,'excluded':excluded}))
pathlib.Path('/tmp/stage-integration-report.json').write_text(json.dumps(report,indent=2));pathlib.Path('/tmp/stage-note-ids.json').write_text(json.dumps(ids));print(json.dumps(report));api('POST','/logout')
