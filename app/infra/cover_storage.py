"""Immutable private cover rendition storage in the existing ``wiki`` bucket.

Keys are derived only from typed fields:
``covers/v1/{workspace_uuid}/{asset_hex}/{banner|card}.webp``.  Puts append the
derived key to a caller-owned ledger *before* the unique-key PUT so an ambiguous
transport outcome still leaves a cleanup record.
"""
import hashlib
import re
import struct
import time
import uuid

from botocore.config import Config
from botocore.exceptions import ClientError

from . import storage as _storage

BUCKET = 'wiki'
MAX_BANNER_BYTES = 2 * 1024 * 1024
MAX_CARD_BYTES = 256 * 1024
SIZES = ('banner', 'card')
MAX_BYTES_BY_SIZE = {'banner': MAX_BANNER_BYTES, 'card': MAX_CARD_BYTES}
_ASSET_HEX_RE = re.compile(r'[0-9a-f]{32}', re.ASCII)
_SHA256_RE = re.compile(r'[0-9a-f]{64}', re.ASCII)
COVER_S3_CONFIG = Config(
    connect_timeout=2,
    read_timeout=5,
    retries={'total_max_attempts': 1, 'mode': 'standard'},
)
SLOW_TIMING_MS = 250.0


class CoverStorageError(Exception):
    """Fixed safe code only; never exposes URLs, keys or upstream bodies."""

    CODES = frozenset({'unavailable', 'invalid', 'missing'})

    def __init__(self, code='unavailable'):
        safe = code if code in self.CODES else 'unavailable'
        self.code = safe
        super().__init__(safe)


def _log_timing(operation, started):
    import logging
    elapsed_ms = (time.monotonic() - started) * 1000.0
    level = logging.WARNING if elapsed_ms >= SLOW_TIMING_MS else logging.DEBUG
    logging.getLogger('graphstead.covers').log(
        level, 'cover_storage_timing operation=%s elapsed_ms=%.2f', operation, elapsed_ms)


def make_client():
    return _storage.s3(config=COVER_S3_CONFIG)


def canonical_workspace_id(wid) -> str:
    try:
        parsed = uuid.UUID(str(wid))
    except (ValueError, TypeError, AttributeError):
        raise CoverStorageError('invalid') from None
    if str(parsed) != str(wid).lower():
        raise CoverStorageError('invalid')
    return str(parsed)


def validate_asset_hex(asset_hex) -> str:
    if type(asset_hex) is not str or not _ASSET_HEX_RE.fullmatch(asset_hex):
        raise CoverStorageError('invalid')
    return asset_hex


def validate_size(size) -> str:
    if size not in SIZES:
        raise CoverStorageError('invalid')
    return size


def cover_key(workspace_id, asset_hex, size) -> str:
    return f'covers/v1/{canonical_workspace_id(workspace_id)}/{validate_asset_hex(asset_hex)}/{validate_size(size)}.webp'


def is_webp(raw: bytes) -> bool:
    return (
        isinstance(raw, (bytes, bytearray))
        and len(raw) >= 12
        and bytes(raw[:4]) == b'RIFF'
        and bytes(raw[8:12]) == b'WEBP'
        and struct.unpack('<I', bytes(raw[4:8]))[0] + 8 == len(raw)
    )


def put_cover(client, workspace_id, asset_hex, size, data, *, ledger=None):
    """Upload one immutable rendition. Ledger entry precedes the single PUT."""
    if not isinstance(data, (bytes, bytearray)):
        raise CoverStorageError('invalid')
    payload = bytes(data)
    size = validate_size(size)
    key = cover_key(workspace_id, asset_hex, size)
    if not payload or len(payload) > MAX_BYTES_BY_SIZE[size] or not is_webp(payload):
        raise CoverStorageError('invalid')
    if ledger is not None:
        ledger.append((client, key))
    started = time.monotonic()
    try:
        client.put_object(
            Bucket=BUCKET,
            Key=key,
            Body=payload,
            ContentType='image/webp',
            CacheControl='private, no-store',
        )
    except Exception:
        raise CoverStorageError('unavailable') from None
    finally:
        _log_timing('s3_put_cover', started)
    return key


def read_cover(client, workspace_id, asset_hex, size, expected_sha256, max_bytes, *, ledger=None):
    """Bounded read (at most limit+1) with length, digest and WebP verification."""
    size = validate_size(size)
    key = cover_key(workspace_id, asset_hex, size)
    if type(allowed := max_bytes) is not int or allowed < 1 or allowed > MAX_BYTES_BY_SIZE[size]:
        raise CoverStorageError('invalid')
    if type(expected_sha256) is not str or not _SHA256_RE.fullmatch(expected_sha256):
        raise CoverStorageError('invalid')
    started = time.monotonic()
    body_stream = None
    try:
        try:
            resp = client.get_object(Bucket=BUCKET, Key=key)
        except ClientError as exc:
            code = ((exc.response or {}).get('Error') or {}).get('Code', '')
            if code in ('NoSuchKey', '404', 'NotFound'):
                raise CoverStorageError('missing') from None
            raise CoverStorageError('unavailable') from None
        except Exception:
            raise CoverStorageError('unavailable') from None
        if not isinstance(resp, dict):
            raise CoverStorageError('invalid')
        declared = resp.get('ContentLength')
        if declared is not None:
            if type(declared) is not int or declared < 0 or declared > allowed:
                raise CoverStorageError('invalid')
        body_stream = resp.get('Body')
        if body_stream is None or not callable(getattr(body_stream, 'read', None)):
            raise CoverStorageError('invalid')
        try:
            raw = body_stream.read(allowed + 1)
        except Exception:
            raise CoverStorageError('unavailable') from None
        if not isinstance(raw, (bytes, bytearray)) or len(raw) > allowed:
            raise CoverStorageError('invalid')
        if declared is not None and len(raw) != declared:
            raise CoverStorageError('invalid')
        raw = bytes(raw)
        if hashlib.sha256(raw).hexdigest() != expected_sha256:
            raise CoverStorageError('invalid')
        if not is_webp(raw):
            raise CoverStorageError('invalid')
        return raw
    finally:
        if body_stream is not None:
            close = getattr(body_stream, 'close', None)
            if callable(close):
                try:
                    close()
                except Exception:
                    pass
        _log_timing('s3_get_cover', started)


def delete_cover(client, workspace_id, asset_hex, size):
    key = cover_key(workspace_id, asset_hex, size)
    started = time.monotonic()
    try:
        client.delete_object(Bucket=BUCKET, Key=key)
    except ClientError as exc:
        code = ((exc.response or {}).get('Error') or {}).get('Code', '')
        if code in ('NoSuchKey', '404', 'NotFound'):
            return False
        raise CoverStorageError('unavailable') from None
    except Exception:
        raise CoverStorageError('unavailable') from None
    finally:
        _log_timing('s3_delete_cover', started)
    return True


def cleanup_keys(ledger):
    """Best-effort delete of ledger keys outside any database transaction."""
    for client, key in ledger or ():
        try:
            client.delete_object(Bucket=BUCKET, Key=key)
        except Exception:
            pass


def sha256_hex(data: bytes) -> str:
    return hashlib.sha256(bytes(data)).hexdigest()
