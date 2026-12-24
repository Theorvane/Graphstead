"""Interactive password rotation; run via docker-compose run --rm -u 0 -v "$PWD:/setup" app python scripts/owner-password.py"""
import base64,getpass,pathlib,sys
sys.path.insert(0,str(pathlib.Path(__file__).resolve().parent.parent))
from argon2 import PasswordHasher
from app.store import db
p=getpass.getpass('New owner password (at least 16 characters): ')
if len(p)<16 or p!=getpass.getpass('Confirm password: '): raise SystemExit('Password mismatch or too short')
path=pathlib.Path('/setup/.env')
lines=path.read_text().splitlines()
value=base64.b64encode(PasswordHasher().hash(p).encode()).decode()
path.write_text('\n'.join('OWNER_PASSWORD_HASH_B64='+value if x.startswith('OWNER_PASSWORD_HASH_B64=') else x for x in lines)+'\n')
with db() as c: c.execute('DELETE FROM sessions')
pathlib.Path('/setup/secrets/owner-access.json').unlink(missing_ok=True)
print('Rotated password and invalidated sessions. Recreate app and worker to load .env.')
