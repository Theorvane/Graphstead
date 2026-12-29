"""Optional fixed-endpoint Choice adapter. Disabled without policy + source consent.

No official hosted-TypeSafe schema or calibration claim is transferred to Sanhouse.
No credential discovery, token copying, redirects, automatic retry, or response logging.
"""
import json,math,os,pathlib,stat
import httpx
from fastapi import HTTPException
from .store import REQUEUE_IF_UNCLAIMED, db
ENDPOINT='https://jev.sanhouse.kr/v1/decisions'
CONTRACT='choice-index-v1'
class Unavailable(Exception):pass
class AuthenticationFailed(Unavailable):pass
def configured():return bool(os.getenv('JEV_TOKEN_FILE')) and os.getenv('JEV_RESPONSE_CONTRACT')==CONTRACT
def marker_path():return pathlib.Path(os.getenv('MODEL_CACHE','/models'))/'.jev-auth-failed'
def auth_blocked(cfg):
    try:return json.loads(marker_path().read_text()).get('rev')==cfg['rev']
    except (OSError,ValueError):return False
def stop_auth(cfg):
    # This survives an unrelated outer indexing transaction rollback/restart.
    # It contains only a policy revision, never a credential or note content.
    path=marker_path();temporary=path.with_name(path.name+'.tmp')
    fd=os.open(temporary,os.O_WRONLY|os.O_CREAT|os.O_TRUNC,0o600)
    with os.fdopen(fd,'w') as f:json.dump({'rev':cfg['rev']},f)
    os.replace(temporary,path)
def status():
    with db() as c:
        row=c.execute('SELECT enabled,blocked,rev FROM jev_settings WHERE id=1').fetchone()
        sources=c.execute('SELECT source_id,enabled,rev FROM source_egress ORDER BY source_id').fetchall()
    return {**row,'blocked':row['blocked'] or auth_blocked(row),'configured':configured(),'endpoint':ENDPOINT,'probabilities_calibrated':False,'sources':sources}
def settings(body):
    if not isinstance(body.get('enabled'),bool):raise ValueError('enabled must be boolean')
    with db() as c:
        if not c.execute('UPDATE jev_settings SET enabled=%s,blocked=false,rev=rev+1 WHERE id=1 AND rev=%s RETURNING rev',(body['enabled'],body.get('rev'))).fetchone():raise HTTPException(409,'Jev settings changed')
        if not body['enabled']:c.execute('UPDATE source_egress SET enabled=false,rev=rev+1 WHERE enabled')
        c.execute('INSERT INTO jobs(note_id,wanted) SELECT id,rev FROM notes ON CONFLICT(note_id) DO UPDATE SET wanted=excluded.wanted,next_try=now(),error=NULL' + REQUEUE_IF_UNCLAIMED)
    return status()
def consent(source_id,body):
    if body.get('confirm')!='ALLOW_SOURCE_EGRESS' or not isinstance(body.get('enabled'),bool):raise ValueError('Explicit source egress confirmation required')
    with db() as c:
        cfg=c.execute('SELECT * FROM jev_settings WHERE id=1 FOR SHARE').fetchone()
        if body['enabled'] and (not cfg['enabled'] or not configured() or cfg['blocked']):raise HTTPException(409,'Configure and enable Jev before source egress')
        if not c.execute('UPDATE source_egress SET enabled=%s,rev=rev+1 WHERE source_id=%s AND rev=%s RETURNING rev',(body['enabled'],source_id,body.get('rev'))).fetchone():raise HTTPException(409,'Source consent changed or unknown source')
        c.execute('INSERT INTO jobs(note_id,wanted) SELECT id,rev FROM notes WHERE source_id=%s ON CONFLICT(note_id) DO UPDATE SET wanted=excluded.wanted,attempts=0,next_try=now(),error=NULL' + REQUEUE_IF_UNCLAIMED,(source_id,))
    return status()
def payload(state,instruction,options):
    if not isinstance(instruction,str) or not instruction.strip() or not 2<=len(options)<=12 or len(set(options))!=len(options):raise ValueError('Invalid Choice question')
    if any(not isinstance(x,str) or not x or len(x)>180 for x in options):raise ValueError('Invalid Choice option')
    result={'state':state,'instruction':instruction,'options':options}
    if len(json.dumps(result,ensure_ascii=False).encode())>12000:raise ValueError('Choice state exceeds bound')
    return result
def validate_choice(response,options):
    if not isinstance(response,dict) or type(response.get('index')) is not int:raise Unavailable('Invalid Choice answer')
    i=response['index'];choice=response.get('choice')
    if not 0<=i<len(options) or choice!=options[i]:raise Unavailable('Ambiguous Choice answer')
    probabilities=response.get('probabilities')
    if probabilities is not None and (not isinstance(probabilities,list) or len(probabilities)!=len(options) or any(type(p) not in [float,int] or not math.isfinite(p) or not 0<=p<=1 for p in probabilities)):raise Unavailable('Invalid Choice probabilities')
    return choice
def request_choice(question):
    if not configured():raise Unavailable('Jev is not configured with an approved response contract')
    path=os.environ['JEV_TOKEN_FILE']
    try:
        fd=os.open(path,os.O_RDONLY|os.O_NOFOLLOW)
        with os.fdopen(fd) as f:
            st=os.fstat(f.fileno())
            if not stat.S_ISREG(st.st_mode) or stat.S_IMODE(st.st_mode) not in [0o400,0o600]:raise Unavailable('Credential permissions rejected')
            token=f.read(65537).strip()
        if not token or len(token)>65536 or any(c.isspace() for c in token):raise Unavailable('Invalid credential file')
        with httpx.Client(timeout=3,follow_redirects=False,verify=True) as client:
            with client.stream('POST',ENDPOINT,headers={'Authorization':'Bearer '+token},json=question) as r:
                if r.status_code in [401,403]:raise AuthenticationFailed('Provider authentication rejected')
                if r.status_code!=200:raise Unavailable('Provider unavailable')
                raw=b''
                for part in r.iter_bytes():
                    raw+=part
                    if len(raw)>65536:raise Unavailable('Provider response too large')
        return validate_choice(json.loads(raw),question['options'])
    except AuthenticationFailed:raise
    except Exception:raise Unavailable('Jev request failed') from None
def proposals(c,note,peers,transport=request_choice):
    cfg=c.execute('SELECT * FROM jev_settings WHERE id=1 FOR SHARE').fetchone()
    source=c.execute('SELECT * FROM source_egress WHERE source_id=%s FOR SHARE',(note['source_id'],)).fetchone()
    if not cfg['enabled'] or cfg['blocked'] or auth_blocked(cfg) or not source or not source['enabled'] or not configured():return None
    state={'note':{'title':note['title'],'markdown':note['body'][:4000]}}
    result={'tags':[],'categories':[],'related':[],'provenance':{'provider':'sanhouse_choice','contract':CONTRACT,'source_consent_rev':source['rev'],'provider_policy_rev':cfg['rev'],'probabilities_calibrated':False}}
    try:
        for kind,options,question in [('categories',['reference','project','journal','no_suggestion'],'Which document category best describes this note?'),('tags',['research','planning','operations','no_suggestion'],'Which subject label is most directly supported by this note?')]:
            choice=transport(payload(state,question,options))
            if choice!='no_suggestion':result[kind]=[choice]
        unique={}
        for p in peers[:5]:
            if p['source_id']==note['source_id'] and p['title'] not in unique:unique[p['title']]=str(p['id'])
        if unique:
            options=list(unique)+['no_suggestion'];choice=transport(payload(state,'Which candidate note is directly related to this note?',options))
            if choice!='no_suggestion':result['related']=[unique[choice]]
        return result
    except AuthenticationFailed:
        stop_auth(cfg);c.execute('UPDATE jev_settings SET blocked=true WHERE id=1 AND rev=%s',(cfg['rev'],));return None
    except Exception:return None
