import os
import boto3, psycopg
from psycopg.rows import dict_row
from neo4j import GraphDatabase
from .embedding_runtime import MODEL, fingerprint, run_embeddings

DEFAULT_IDLE_IN_TX_TIMEOUT_MS = 60000
MAX_IDLE_IN_TX_TIMEOUT_MS = 2147483647


def idle_in_tx_timeout_ms():
    raw = os.getenv('GRAPHSTEAD_IDLE_IN_TX_TIMEOUT_MS')
    if raw is None or raw == '':
        return DEFAULT_IDLE_IN_TX_TIMEOUT_MS
    text = raw.strip()
    if not text or not text.isascii() or not text.isdigit():
        raise ValueError('GRAPHSTEAD_IDLE_IN_TX_TIMEOUT_MS must be a non-negative integer')
    value = int(text)
    if value > MAX_IDLE_IN_TX_TIMEOUT_MS:
        raise ValueError('GRAPHSTEAD_IDLE_IN_TX_TIMEOUT_MS exceeds PostgreSQL limit')
    return value


def db(**options):
    connect_options = dict(options)
    timeout_ms = idle_in_tx_timeout_ms()
    if timeout_ms > 0:
        existing = connect_options.get('options') or ''
        if 'idle_in_transaction_session_timeout' not in existing:
            flag = f'-c idle_in_transaction_session_timeout={timeout_ms}'
            connect_options['options'] = f'{existing} {flag}'.strip()
    return psycopg.connect(
        host=os.getenv('DB_HOST', 'db'),
        dbname='wiki',
        user='wiki',
        password=os.environ['DB_PASSWORD'],
        row_factory=dict_row,
        **connect_options,
    )
def graph():
    return GraphDatabase.driver('bolt://' + os.getenv('GRAPH_HOST', 'graph') + ':7687', auth=('neo4j', os.environ['GRAPH_PASSWORD']), connection_timeout=3, connection_acquisition_timeout=3, max_transaction_retry_time=3)
def s3(config=None):
    return boto3.client('s3', endpoint_url=os.environ['S3_ENDPOINT'], aws_access_key_id='wiki', aws_secret_access_key=os.environ['S3_PASSWORD'], region_name='us-east-1', config=config)
def embed(text, query=False, model_version=None, profile=None):
    return embed_many([text], model_version=model_version, profile=profile)[0]
def embed_many(texts, model_version=None, profile=None):
    return run_embeddings(texts, os.getenv('MODEL_CACHE','/models'), expected=model_version, profile=profile)
def vector(v):
    return '[' + ','.join(str(float(x)) for x in v) + ']'
def embedding_version(profile=None):
    return fingerprint(os.getenv('MODEL_CACHE','/models'),profile)
