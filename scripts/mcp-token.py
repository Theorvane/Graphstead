"""Owner CLI; writes tokens to a new mode-600 file, never stdout."""
import argparse,hashlib,json,os,pathlib,secrets,sys,uuid
sys.path.insert(0,str(pathlib.Path(__file__).resolve().parent.parent))
from app.store import db
from app.mcp_surface import initialize_tokens
from app.access import AccessScope
from app.domain.access import Principal
from app.workspace_migration import DEFAULT,OWNER,POLICY_LOCK
p=argparse.ArgumentParser();p.add_argument('action',choices=['issue','revoke']);p.add_argument('--id');p.add_argument('--label',default='owner MCP client');p.add_argument('--note-id',action='append',default=[]);p.add_argument('--scope',action='append',choices=['read','search','links'],default=[]);p.add_argument('--days',type=int,default=30);p.add_argument('--out');a=p.parse_args();initialize_tokens()
with db() as c:
    c.execute('SELECT pg_advisory_xact_lock(%s)',(POLICY_LOCK,))
    if a.action=='revoke':
        c.execute('UPDATE mcp_tokens SET revoked=true WHERE id=%s',(str(uuid.UUID(a.id)),));print('Revocation recorded')
    else:
        if not a.note_id or not a.out or not 1<=a.days<=90:raise SystemExit('Issue requires explicit --note-id allowlist, --out and expiry 1–90 days')
        ids=[str(uuid.UUID(x)) for x in a.note_id]
        allowed=set(AccessScope(Principal(OWNER,DEFAULT)).ids(c))
        if not set(ids)<=allowed:raise SystemExit('Allowlist outside legacy owner private workspace')
        if c.execute('SELECT count(*) AS n FROM notes WHERE id=ANY(%s::uuid[]) AND NOT deleted',(ids,)).fetchone()['n']!=len(set(ids)):raise SystemExit('Allowlist includes missing/deleted notes')
        token=secrets.token_urlsafe(32);tid=str(uuid.uuid4());scopes=a.scope or ['read']
        # Exclusive create prevents overwriting an unrelated secret or symlink.
        fd=os.open(a.out,os.O_WRONLY|os.O_CREAT|os.O_EXCL,0o600)
        c.execute('INSERT INTO mcp_tokens(id,label,token_hash,note_ids,scopes,expires) VALUES(%s,%s,%s,%s::uuid[],%s,now()+make_interval(days=>%s))',(tid,a.label,hashlib.sha256(token.encode()).hexdigest(),ids,scopes,a.days))
        with os.fdopen(fd,'w') as f:json.dump({'id':tid,'token':token,'url':os.environ['ORIGIN']+'/mcp/','scopes':scopes,'note_ids':ids},f)
        print('Scoped MCP credential written to protected file')
