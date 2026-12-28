"""Pure canonical projection identities; no normalization or authorization grant."""
import hashlib
import json

RULE_VERSION = 'canonical-knowledge-v1'
MAX_ATTEMPTS = 6


def digest(value):
    return hashlib.sha256(value.encode('utf-8')).hexdigest()


def identity(note, policy_epoch):
    return {
        'workspace_id': str(note['workspace_id']), 'note_id': str(note['id']),
        'revision': note['rev'], 'content_sha256': digest(note['body']),
        'projection_sha256': digest(json.dumps([note['title'], note['body'], note['deleted']], ensure_ascii=False)),
        'policy_epoch': policy_epoch,
    }


def embedding_key(title, heading, content, model_version, chunker_version):
    # Tuple framing prevents concatenation ambiguity and includes every input.
    return digest(json.dumps([title, heading, content, model_version, chunker_version, RULE_VERSION], ensure_ascii=False))


def retry_delay(attempt, jitter):
    return min(300, 2 ** min(attempt, 9)) + max(0, min(1, jitter))


def state(note, job, projection):
    if job and (job.get('cancelled') or job['attempts'] >= MAX_ATTEMPTS):
        return 'needs_attention'
    if job or not projection or projection['revision'] != note['rev']:
        return 'compiling'
    return 'ready' if note['indexed'] == note['rev'] else 'compiling'
