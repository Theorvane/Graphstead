"""Run once with the application image and a root-only bind of deployment cwd."""
import base64, json, os, pathlib, secrets
from argon2 import PasswordHasher
from cryptography.fernet import Fernet

root=pathlib.Path('/setup')
if (root/'.env').exists(): raise SystemExit('Refusing to overwrite existing setup')
os.umask(0o077)
password=secrets.token_urlsafe(30)
values={
 'DB_PASSWORD':secrets.token_hex(32),'GRAPH_PASSWORD':secrets.token_hex(32),
 'S3_PASSWORD':secrets.token_hex(32),'OWNER_USERNAME':'owner',
 'OWNER_PASSWORD_HASH_B64':base64.b64encode(PasswordHasher().hash(password).encode()).decode(),
 'BIND_IP':os.environ['WIKI_IP'],'ORIGIN':'https://'+os.environ['WIKI_IP'],
 'SOURCE_REVISION':'staging',
 'CHAT_OUTBOX_KEY':Fernet.generate_key().decode()
}
(root/'.env').write_text(''.join(f'{k}={v}\n' for k,v in values.items()))
(root/'secrets').mkdir(exist_ok=True,mode=0o700)
(root/'secrets'/'owner-access.json').write_text(json.dumps({'username':'owner','password':password,'url':values['ORIGIN']})+'\n')
(root/'secrets'/'s3.json').write_text(json.dumps({'identities':[{'name':'wiki','credentials':[{'accessKey':'wiki','secretKey':values['S3_PASSWORD']}],'actions':['Admin','Read','Write','List','Tagging']}]}))
os.chown(root/'secrets'/'s3.json',1000,1000)
(root/'secrets'/'redis.env').write_text('REDIS_PASSWORD='+secrets.token_hex(32)+'\n')
os.chmod(root/'secrets'/'redis.env',0o600)
print('Created root-only .env and secrets/owner-access.json')
