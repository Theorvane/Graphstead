"""Run synthetic acceptance on a fresh local Docker project; never deploy.

Requires the repository Python lock installed. --keep retains the isolated stack
for browser verification; --cleanup takes its protected receipt path.
"""
import argparse, base64, json, os, pathlib, secrets, shutil, subprocess, sys, tempfile, time
from argon2 import PasswordHasher
from cryptography.fernet import Fernet
import httpx
from acceptance_model_fixture import stage_fixture, mount_fixture, InvalidModelFixture, REVISION as MODEL_REVISION

ROOT = pathlib.Path(__file__).resolve().parent.parent
parser = argparse.ArgumentParser()
parser.add_argument('--keep', action='store_true')
parser.add_argument('--cleanup', type=pathlib.Path)
parser.add_argument('--port', type=int, default=18436)
parser.add_argument('--workspace-access', action='store_true', help='Also run the synthetic workspace isolation and revocation suite')
parser.add_argument('--owner-setup', action='store_true', help='Also run first-owner setup in isolated real-store databases')
parser.add_argument('--collaboration', action='store_true', help='Run experimental collaboration only in this fresh synthetic stack')
parser.add_argument('--model-fixture', type=pathlib.Path, help='Approved private five-file task cache; verify/copy and mount read-only in this fresh fixture only')
args = parser.parse_args()
if args.cleanup and args.model_fixture: parser.error('--model-fixture cannot be combined with --cleanup')
# Reject remote contexts before any mutation, including cleanup.
endpoint = subprocess.check_output(['docker', 'context', 'inspect', '--format', '{{.Endpoints.docker.Host}}'], text=True).strip()
if not endpoint.startswith('unix://'): raise SystemExit('Acceptance requires a local Unix-socket Docker context')

def compose(receipt, *command, **kwargs):
    return subprocess.run(['docker', 'compose', '-p', receipt['project'], '--project-directory', receipt['root'], '-f', str(pathlib.Path(receipt['root'])/'compose.yml'), *command], check=True, **kwargs)

if args.cleanup:
    receipt = json.loads(args.cleanup.read_text())
    if not receipt['project'].startswith('graphstead-acceptance-') or pathlib.Path(receipt['root']).parent != pathlib.Path(tempfile.gettempdir()):
        raise SystemExit('Not an acceptance receipt')
    compose(receipt, 'down', '-v', '--remove-orphans')
    shutil.rmtree(receipt['root'])
    raise SystemExit(0)

os.umask(0o077)
directory = pathlib.Path(tempfile.mkdtemp(prefix='graphstead-acceptance--'))
model_fixture = None
receipt = {'root': str(directory), 'project': 'graphstead-acceptance-'+secrets.token_hex(4), 'origin': f'https://127.0.0.1:{args.port}'}
receipt_path = directory/'receipt.json'
receipt_path.write_text(json.dumps(receipt))
print('Acceptance receipt: '+str(receipt_path), flush=True)
# Export only tracked paths from the current worktree, never Git objects, ignored
# secrets, audit artifacts, owner access files, node_modules or Finder metadata.
tracked = subprocess.check_output(['git', 'ls-files', '-z'], cwd=ROOT).decode().split('\0')
for name in tracked:
    source = ROOT/name
    if not name or not source.is_file() or source.name.startswith('._'): continue
    destination = directory/name
    destination.parent.mkdir(parents=True, exist_ok=True)
    parent = destination.parent
    while parent != directory:
        parent.chmod(0o755)  # source must be readable by the image's non-root user
        parent = parent.parent
    shutil.copyfile(source, destination)
    destination.chmod(0o644 | (source.stat().st_mode & 0o111))

password = secrets.token_urlsafe(30)
revision = subprocess.check_output(['git', 'rev-parse', 'HEAD'], cwd=ROOT, text=True).strip()
if subprocess.run(['git', 'diff', '--quiet', 'HEAD', '--'], cwd=ROOT).returncode: revision += '-worktree'
values = {'DB_PASSWORD': secrets.token_hex(32), 'GRAPH_PASSWORD': secrets.token_hex(32), 'S3_PASSWORD': secrets.token_hex(32), 'CHAT_OUTBOX_KEY': Fernet.generate_key().decode(), 'OWNER_USERNAME': 'owner', 'OWNER_PASSWORD_HASH_B64': base64.b64encode(PasswordHasher().hash(password).encode()).decode(), 'BIND_IP': '127.0.0.1', 'ORIGIN': receipt['origin'], 'SOURCE_REVISION': revision}
if args.collaboration:values['COLLABORATION_ENABLED']='1'
(directory/'.env').write_text(''.join(f'{key}={value}\n' for key,value in values.items()))
(directory/'secrets').mkdir(mode=0o700)
access = {'username': 'owner', 'password': password, 'url': receipt['origin']}
(directory/'secrets/owner-access.json').write_text(json.dumps(access))
(directory/'secrets/s3.json').write_text(json.dumps({'identities':[{'name':'wiki','credentials':[{'accessKey':'wiki','secretKey':values['S3_PASSWORD']}],'actions':['Admin','Read','Write','List','Tagging']}]}))
(directory/'secrets/s3.json').chmod(0o644)  # sandbox directory stays 0700; service UID can read mount
(directory/'secrets/redis.env').write_text('REDIS_PASSWORD='+secrets.token_hex(32)+'\n')
(directory/'secrets/redis.env').chmod(0o600)
compose_path = directory/'compose.yml'
compose_path.write_text(compose_path.read_text().replace('${BIND_IP:?}:443:443', f'127.0.0.1:{args.port}:443'))
if args.collaboration:
    # Only the disposable fixture selects the experimental bounded launcher.
    # The checked-in Compose/image launch command remains unchanged/default off.
    compose_path.write_text(compose_path.read_text().replace('  app:\n    build: .', '  app:\n    command: python -m app.collaboration_server\n    build: .'))
nginx = directory/'nginx.conf'
nginx.write_text(nginx.read_text().replace('proxy_set_header Host $host;', 'proxy_set_header Host $http_host;'))
if args.collaboration:
    nginx.write_text(nginx.read_text().replace('proxy_pass http://app:8000;', 'proxy_pass http://app:8000;\n        proxy_http_version 1.1;\n        proxy_set_header Upgrade $http_upgrade;\n        proxy_set_header Connection "upgrade";'))
tls = directory/'secrets/tls'
tls.mkdir(mode=0o700)
# Dedicated fixture CA with complete extensions, including strict OpenSSL clients.
(tls/'ca.conf').write_text('[req]\nprompt=no\ndistinguished_name=dn\nx509_extensions=ca\n[dn]\nCN=Graphstead acceptance CA\n[ca]\nbasicConstraints=critical,CA:TRUE\nkeyUsage=critical,keyCertSign,cRLSign\nsubjectKeyIdentifier=hash\nauthorityKeyIdentifier=keyid:always\n')
(tls/'extensions').write_text('subjectAltName=IP:127.0.0.1\nbasicConstraints=critical,CA:FALSE\nkeyUsage=critical,digitalSignature,keyEncipherment\nextendedKeyUsage=serverAuth\nsubjectKeyIdentifier=hash\nauthorityKeyIdentifier=keyid,issuer\n')
def openssl(*command):
    subprocess.run(['openssl', *command], cwd=tls, check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
openssl('req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '2', '-config', 'ca.conf', '-keyout', 'ca.key', '-out', 'ca.crt')
openssl('req', '-newkey', 'rsa:2048', '-nodes', '-subj', '/CN=Graphstead acceptance', '-keyout', 'server.key', '-out', 'server.csr')
openssl('x509', '-req', '-in', 'server.csr', '-CA', 'ca.crt', '-CAkey', 'ca.key', '-CAcreateserial', '-days', '2', '-extfile', 'extensions', '-out', 'server.crt')
ca = directory/'secrets/tls/ca.crt'
ca.chmod(0o644)  # public test CA must also be readable inside the app container
output = ROOT/'test-results/acceptance'
output.mkdir(parents=True, exist_ok=True)
try:
    if args.model_fixture:
        try:
            model_fixture = stage_fixture(args.model_fixture, directory)
            compose_path.write_text(mount_fixture(compose_path.read_text(), model_fixture))
        except InvalidModelFixture:
            raise SystemExit('Invalid approved model fixture') from None
        receipt['model_fixture'] = {'revision': MODEL_REVISION, 'relative_path': 'test-results/model-fixture'}
        receipt_path.write_text(json.dumps(receipt))
    compose(receipt, 'build')
    compose(receipt, 'run', '--rm', '--no-deps', 'app', 'python', '-c', 'import app.main, app.worker')
    compose(receipt, 'up', '-d')
    with httpx.Client(verify=str(ca), timeout=5) as client:
        for attempt in range(120):
            try:
                if client.get(receipt['origin']+'/api/notes').status_code == 401: break
            except httpx.HTTPError: pass
            time.sleep(2)
        else: raise RuntimeError('Isolated API did not become ready')
    compose(receipt, 'cp', str(ca), 'app:/tmp/wiki-ca.crt')
    compose(receipt, 'cp', str(ROOT/'tests/stage_integration.py'), 'app:/tmp/stage_integration.py')
    compose(receipt, 'exec', '-T', '-e', 'PYTHONPATH=/srv', 'app', 'python', '/tmp/stage_integration.py', input=json.dumps(access), text=True)
    compose(receipt, 'cp', 'app:/tmp/stage-integration-report.json', str(output/'services-mcp.json'))
    subprocess.run([sys.executable, str(ROOT/'tests/e2e.py')], env={**os.environ, 'WIKI_ACCESS':str(directory/'secrets/owner-access.json'), 'WIKI_CA':str(ca), 'WIKI_REPORT':str(output/'api-e2e.json')}, check=True)
    if args.workspace_access:
        compose(receipt, 'cp', str(ROOT/'tests/workspace_access.py'), 'app:/tmp/workspace_access.py')
        compose(receipt, 'exec', '-T', '-e', 'PYTHONPATH=/srv', 'app', 'python', '/tmp/workspace_access.py', input=json.dumps(access), text=True)
        compose(receipt, 'cp', 'app:/tmp/workspace-access-report.json', str(output/'workspace-access.json'))
    if args.owner_setup:
        compose(receipt, 'cp', str(ROOT/'tests/owner_setup_acceptance.py'), 'app:/tmp/owner_setup_acceptance.py')
        compose(receipt, 'exec', '-T', '-e', 'PYTHONPATH=/srv', 'app', 'python', '/tmp/owner_setup_acceptance.py')
        compose(receipt, 'cp', 'app:/tmp/owner-setup-report.json', str(output/'owner-setup.json'))
    if args.collaboration:
        compose(receipt, 'cp', str(ROOT/'tests/collaboration_acceptance.py'), 'app:/tmp/collaboration_acceptance.py')
        compose(receipt, 'exec', '-T', '-e', 'PYTHONPATH=/srv', 'app', 'python', '/tmp/collaboration_acceptance.py', input=json.dumps(access), text=True)
        # Restart only this receipt's new synthetic app. PostgreSQL/S3 persist.
        compose(receipt, 'restart', 'app')
        with httpx.Client(verify=str(ca), timeout=5) as client:
            for attempt in range(60):
                try:
                    if client.get(receipt['origin']+'/api/notes').status_code == 401:break
                except httpx.HTTPError:pass
                time.sleep(1)
            else:raise RuntimeError('Synthetic collaboration app did not restart')
        compose(receipt, 'exec', '-T', '-e', 'PYTHONPATH=/srv', 'app', 'python', '/tmp/collaboration_acceptance.py', '--resume', input=json.dumps(access), text=True)
        compose(receipt, 'cp', 'app:/tmp/collaboration-report.json', str(output/'collaboration.json'))
    print('Synthetic acceptance passed. Evidence: '+str(output), flush=True)
finally:
    if args.keep:
        print('Retained isolated stack; cleanup: python scripts/acceptance.py --cleanup '+str(receipt_path), flush=True)
    else:
        compose(receipt, 'down', '-v', '--remove-orphans')
        shutil.rmtree(directory)
