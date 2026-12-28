"""Disposable native inference process; no credentials or runtime downloads."""
import hashlib
import json
import math
import os
import pathlib
import subprocess
import sys
import tempfile

if __name__ == '__main__':
    sys.path.insert(0, str(pathlib.Path(__file__).resolve().parents[2]))
from app.infra.inference_admission import admit, child_limits

MODEL = 'sentence-transformers/paraphrase-multilingual-MiniLM-L12-v2'
INPUT_LIMIT = 4 * 1024 * 1024
OUTPUT_LIMIT = 32 * 1024 * 1024
WALL_SECONDS = 30


def batch_size(profile=None):
    if profile is not None:
        if type(profile) is not int or profile not in (8,16,32): raise RuntimeError('Unsupported local inference profile')
        return profile
    value = os.environ.get('EMBEDDING_BATCH_SIZE', '32')
    if value not in ('8', '16', '32'): raise RuntimeError('Unsupported local inference profile')
    return int(value)


def asset_root(cache):
    # Directory names are placement, not model identity. A read-only task mount
    # may be /models even when the host snapshot has a descriptive name.
    paths = sorted(pathlib.Path(cache).rglob('*.onnx'))
    if len(paths) != 1:
        raise RuntimeError('Local model assets unavailable or ambiguous')
    root = paths[0].parent
    if root.name == 'onnx': root = root.parent
    return root


def fingerprint(cache, profile=None):
    root = asset_root(cache)
    assets = sorted(p for p in root.rglob('*') if p.is_file() and p.suffix in ('.onnx', '.json', '.txt', '.model'))
    if not {'tokenizer.json', 'config.json'} <= {p.name for p in assets}:
        raise RuntimeError('Local tokenizer assets unavailable')
    digest = hashlib.sha256()
    for path in assets:
        digest.update(str(path.relative_to(root)).encode() + b'\0')
        with path.open('rb') as stream:
            for block in iter(lambda: stream.read(1024*1024), b''): digest.update(block)
        digest.update(b'\0')
    return MODEL + ':fastembed0.10.0:tokenizers0.23.3:onnxruntime1.32.0:numpy2.5.5:dim384:cpu:batch'+str(batch_size(profile))+':threads2:unprefixed:assets-v2:sha256:' + digest.hexdigest()


def run_embeddings(texts, cache, expected=None, profile=None):
    # Linux resource limits are part of the real-inference gate. macOS tests
    # can exercise parent termination without claiming native memory isolation.
    if sys.platform != 'linux':
        raise RuntimeError('Local inference requires the bounded Linux process')
    if not isinstance(texts, list) or not 1 <= len(texts) <= 2048 or any(not isinstance(text, str) for text in texts) or sum(map(len,texts)) > INPUT_LIMIT:
        raise RuntimeError('Local embedding batch exceeds capacity')
    with admit() as descriptor:
        return _run_embeddings(texts, cache, expected, descriptor, batch_size(profile))


def _run_embeddings(texts, cache, expected, descriptor, profile):
    current = fingerprint(cache, profile)
    if expected is not None and expected != current:
        raise RuntimeError('Local embedding generation changed')
    expected = current
    if not isinstance(texts, list) or not 1 <= len(texts) <= 2048 or any(not isinstance(text, str) for text in texts):
        raise RuntimeError('Local embedding batch exceeds capacity')
    request = json.dumps({'texts': texts, 'fingerprint': expected}, ensure_ascii=True).encode()
    if len(request) > INPUT_LIMIT:
        raise RuntimeError('Local embedding input exceeds capacity')
    try:
        with tempfile.TemporaryFile() as output:
            # subprocess.run kills and reaps the actual native process on wall
            # timeout. No thread timeout or cooperative cancellation is claimed.
            result = subprocess.run([sys.executable, '-I', str(pathlib.Path(__file__).resolve())],
                input=request, stdout=output, stderr=subprocess.DEVNULL,
                timeout=WALL_SECONDS, check=False, close_fds=True, pass_fds=(descriptor,),
                env={'PATH': os.defpath, 'LANG': 'C.UTF-8', 'MODEL_CACHE': str(pathlib.Path(cache).resolve()),
                     'INFERENCE_PARENT_PID': str(os.getpid()),
                     'EMBEDDING_BATCH_SIZE': str(profile),
                     'HF_HUB_OFFLINE': '1', 'HF_HOME': str(pathlib.Path(cache).resolve()),
                     'OMP_NUM_THREADS': '2', 'OPENBLAS_NUM_THREADS': '2'})
            output.seek(0); raw = output.read(OUTPUT_LIMIT + 1)
        if result.returncode or len(raw) > OUTPUT_LIMIT:
            raise ValueError()
        response = json.loads(raw)
        value = response['embeddings']
        if response['fingerprint'] != expected or fingerprint(cache, profile) != expected:
            raise ValueError()
        if not isinstance(value, list) or len(value) != len(texts) or any(not isinstance(row, list) or len(row) != 384 or any(type(x) not in (int, float) or not math.isfinite(x) for x in row) for row in value):
            raise ValueError()
        return value
    except (subprocess.TimeoutExpired, OSError, ValueError, KeyError, TypeError):
        raise RuntimeError('Local embedding unavailable or resource limit exceeded') from None


def child():
    if sys.platform != 'linux': return
    child_limits(int(os.environ['INFERENCE_PARENT_PID']), output_bytes=OUTPUT_LIMIT)
    try:
        raw = sys.stdin.buffer.read(INPUT_LIMIT + 1)
        if len(raw) > INPUT_LIMIT: return
        payload = json.loads(raw)
        cache = os.environ['MODEL_CACHE']
        before = fingerprint(cache)
        texts = payload['texts']
        if before != payload['fingerprint'] or not isinstance(texts, list) or not 1 <= len(texts) <= 2048 or any(not isinstance(text, str) for text in texts): return
        from fastembed import TextEmbedding
        model = TextEmbedding(model_name=MODEL, cache_dir=cache, threads=2,
            providers=['CPUExecutionProvider'], local_files_only=True,
            specific_model_path=str(asset_root(cache)))
        value = [row.tolist() for row in model.embed(texts, batch_size=batch_size())]
        if fingerprint(cache) != before: return
        result = json.dumps({'embeddings': value, 'fingerprint': before}, allow_nan=False).encode()
        if len(result) <= OUTPUT_LIMIT: sys.stdout.buffer.write(result)
    except BaseException:
        # Never return private inputs, local paths or native/provider errors.
        return


if __name__ == '__main__': child()
