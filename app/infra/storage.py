import hashlib, os, pathlib
import boto3, psycopg
from psycopg.rows import dict_row
from neo4j import GraphDatabase
from fastembed import TextEmbedding

MODEL = 'sentence-transformers/paraphrase-multilingual-MiniLM-L12-v2'
_model = None
_embedding_version = None
def db(**options):
    return psycopg.connect(host=os.getenv('DB_HOST', 'db'), dbname='wiki', user='wiki', password=os.environ['DB_PASSWORD'], row_factory=dict_row, **options)
def graph():
    return GraphDatabase.driver('bolt://' + os.getenv('GRAPH_HOST', 'graph') + ':7687', auth=('neo4j', os.environ['GRAPH_PASSWORD']))
def s3(config=None):
    return boto3.client('s3', endpoint_url=os.environ['S3_ENDPOINT'], aws_access_key_id='wiki', aws_secret_access_key=os.environ['S3_PASSWORD'], region_name='us-east-1', config=config)
def embed(text, query=False):
    global _model
    if _model is None:
        _model = TextEmbedding(model_name=MODEL, cache_dir=os.getenv('MODEL_CACHE','/models'), threads=2)
    # Multilingual MiniLM uses unprefixed text. Long notes are
    # chunked in the durable indexer so their tail remains searchable.
    return list(_model.embed([text]))[0].tolist()
def vector(v):
    return '[' + ','.join(str(float(x)) for x in v) + ']'
def embedding_version():
    global _embedding_version
    if _embedding_version is None:
        if _model is None:embed('model metadata')
        paths=sorted(p for p in pathlib.Path(os.getenv('MODEL_CACHE','/models')).rglob('*.onnx') if 'multilingual' in str(p).lower())
        if len(paths)!=1:raise RuntimeError('Embedding weights are ambiguous; pin a single model cache')
        digest=hashlib.sha256()
        with paths[0].open('rb') as f:
            for block in iter(lambda:f.read(1024*1024),b''):digest.update(block)
        _embedding_version=MODEL+':fastembed0.10.0:sha256:'+digest.hexdigest()
    return _embedding_version
