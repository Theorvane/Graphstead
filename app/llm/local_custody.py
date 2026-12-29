"""Env-key local encrypted secret custody for A2 LLM connectors.

Uses only the maintained ``cryptography`` Fernet authenticated-encryption
primitive already pinned in ``requirements.lock`` and used by
``app/agent_api.py``. No custom crypto, external KMS, database, network or
logging is used here. Master keys come from a documented environment variable
(and an optional previous key for rotation) and fail closed with fixed,
non-secret fixed codes.
"""
from __future__ import annotations

import base64
import binascii
import hashlib
import json
import os
import re
import stat
import tempfile
from dataclasses import dataclass, field
from datetime import datetime, timezone
from typing import NoReturn

from cryptography.fernet import Fernet, InvalidToken

MASTER_KEY_ENV = 'GRAPHSTEAD_LLM_KEY'
PREVIOUS_MASTER_KEY_ENV = 'GRAPHSTEAD_LLM_KEY_PREVIOUS'
STORAGE_PREFIX = 'enc:v1:'
ENVELOPE_FORMAT_VERSION = 1
MAX_SECRET_BYTES = 8192
MAX_SECRET_FILE_BYTES = 65536
FILE_MODE = 0o600

_KEY_ID_RE = re.compile(r'^sha256:[0-9a-f]{16}$')
_ISO_UTC_RE = re.compile(r'^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?Z$')
_STORAGE_KEYS = frozenset({'key_id', 'version', 'ciphertext', 'updated_at'})


class LocalCustodyError(Exception):
    """Fixed local diagnostic code only; never echoes key or secret material."""

    HTTP_STATUS = {
        'llm_encryption_key_unavailable': 503,
        'llm_credential_unreadable': 503,
        'llm_custody_file_insecure': 503,
        'llm_custody_file_invalid': 503,
        'llm_custody_io_error': 503,
        'llm_custody_invalid': 400,
    }
    CODES = frozenset(HTTP_STATUS)

    def __init__(self, code: str) -> None:
        safe_code = code if type(code) is str and code in self.CODES else 'llm_custody_invalid'
        self.code = safe_code
        self.status_code = self.HTTP_STATUS[safe_code]
        super().__init__(safe_code)

    def __repr__(self) -> str:
        return f'LocalCustodyError({self.code!r})'


def fail(code: str) -> NoReturn:
    """Raise a fresh fixed-code error detached from any active exception graph."""
    safe_code = code if type(code) is str and code in LocalCustodyError.CODES else 'llm_custody_invalid'
    error = LocalCustodyError(safe_code)
    try:
        raise error from None
    except LocalCustodyError:
        error.__context__ = None
        error.__cause__ = None
        raise


def scrub_bytearray(buffer: bytearray) -> None:
    """Zero-fill and clear a mutable bytearray in place."""
    for index in range(len(buffer)):
        buffer[index] = 0
    buffer.clear()


def _utc_now() -> str:
    return datetime.now(timezone.utc).replace(microsecond=0).isoformat().replace('+00:00', 'Z')


def _parse_key_from_env(name: str, *, required: bool) -> tuple[Fernet, str] | None:
    raw = os.environ.get(name)
    if raw is None or (raw == '' and not required):
        if required:
            fail('llm_encryption_key_unavailable')
        return None
    try:
        if not isinstance(raw, str) or not raw:
            raise ValueError
        decoded = base64.b64decode(raw.encode('ascii'), altchars=b'-_', validate=True)
        if (len(decoded) != 32
                or base64.urlsafe_b64encode(decoded).decode('ascii') != raw):
            raise ValueError
        key_id = 'sha256:' + hashlib.sha256(decoded).hexdigest()[:16]
        return Fernet(raw.encode('ascii')), key_id
    except (ValueError, TypeError, UnicodeError, binascii.Error):
        fail('llm_encryption_key_unavailable')


def current_key() -> tuple[Fernet, str]:
    """Load and validate the required current master key from the environment."""
    key = _parse_key_from_env(MASTER_KEY_ENV, required=True)
    if key is None:
        fail('llm_encryption_key_unavailable')
    return key


def previous_key() -> tuple[Fernet, str] | None:
    """Load the optional previous master key used only for rotation/unwrapping."""
    return _parse_key_from_env(PREVIOUS_MASTER_KEY_ENV, required=False)


@dataclass(frozen=True)
class CustodyMetadata:
    """Versioned public metadata for an encrypted secret (zero plaintext/ciphertext)."""

    key_id: str
    version: int
    present: bool
    updated_at: str

    def validate(self) -> None:
        if type(self.key_id) is not str or not _KEY_ID_RE.fullmatch(self.key_id):
            fail('llm_custody_invalid')
        if type(self.version) is not int or self.version < 1:
            fail('llm_custody_invalid')
        if type(self.present) is not bool:
            fail('llm_custody_invalid')
        if type(self.updated_at) is not str or not _ISO_UTC_RE.fullmatch(self.updated_at):
            fail('llm_custody_invalid')

    def to_public_dict(self) -> dict:
        self.validate()
        return {
            'key_id': self.key_id,
            'version': self.version,
            'present': self.present,
            'updated_at': self.updated_at,
        }

    def __repr__(self) -> str:
        return (
            f'CustodyMetadata(key_id={self.key_id!r}, version={self.version!r}, '
            f'present={self.present!r}, updated_at={self.updated_at!r})'
        )

    def __str__(self) -> str:
        return self.__repr__()


@dataclass(frozen=True)
class EncryptedSecret:
    """Opaque encrypted secret envelope; ciphertext is omitted from repr/str/public dict."""

    key_id: str
    version: int
    ciphertext: str = field(repr=False)
    updated_at: str

    def validate(self) -> None:
        if type(self.key_id) is not str or not _KEY_ID_RE.fullmatch(self.key_id):
            fail('llm_custody_invalid')
        if type(self.version) is not int or self.version < 1:
            fail('llm_custody_invalid')
        if type(self.updated_at) is not str or not _ISO_UTC_RE.fullmatch(self.updated_at):
            fail('llm_custody_invalid')
        if (type(self.ciphertext) is not str
                or not self.ciphertext.startswith(STORAGE_PREFIX)
                or len(self.ciphertext) <= len(STORAGE_PREFIX)
                or len(self.ciphertext) > MAX_SECRET_FILE_BYTES):
            fail('llm_custody_invalid')

    def metadata(self) -> CustodyMetadata:
        self.validate()
        return CustodyMetadata(
            key_id=self.key_id,
            version=self.version,
            present=True,
            updated_at=self.updated_at,
        )

    def to_public_dict(self) -> dict:
        return self.metadata().to_public_dict()

    def to_storage_dict(self) -> dict:
        self.validate()
        return {
            'key_id': self.key_id,
            'version': self.version,
            'ciphertext': self.ciphertext,
            'updated_at': self.updated_at,
        }

    def __repr__(self) -> str:
        return (
            f'EncryptedSecret(key_id={self.key_id!r}, version={self.version!r}, '
            f'present=True, updated_at={self.updated_at!r})'
        )

    def __str__(self) -> str:
        return self.__repr__()


def _encrypt_bytes(data: bytes, updated_at: str | None, version: int) -> EncryptedSecret:
    cipher, key_id = current_key()
    if type(version) is not int or version < 1:
        fail('llm_custody_invalid')
    if updated_at is None:
        updated_at = _utc_now()
    if type(updated_at) is not str or not _ISO_UTC_RE.fullmatch(updated_at):
        fail('llm_custody_invalid')
    if not 1 <= len(data) <= MAX_SECRET_BYTES:
        fail('llm_custody_invalid')
    payload = bytearray(f'{ENVELOPE_FORMAT_VERSION}\x00{key_id}\x00{version}\x00'.encode('ascii'))
    try:
        payload.extend(data)
        try:
            token = cipher.encrypt(bytes(payload)).decode('ascii')
        except Exception:
            fail('llm_custody_invalid')
    finally:
        scrub_bytearray(payload)
    return EncryptedSecret(
        key_id=key_id,
        version=version,
        ciphertext=STORAGE_PREFIX + token,
        updated_at=updated_at,
    )


def encrypt_secret(
    plaintext: bytearray | bytes | str,
    *,
    updated_at: str | None = None,
    version: int = 1,
) -> EncryptedSecret:
    """Encrypt a secret under the current env master key.

    Mutable ``bytearray`` input is zero-filled and cleared in a ``finally`` block
    on both success and failure. Immutable ``bytes``/``str`` input cannot be
    scrubbed in place; callers should prefer ``bytearray`` for high-value keys.
    """
    if type(plaintext) is bytearray:
        buffer = plaintext
        try:
            return _encrypt_bytes(bytes(buffer), updated_at, version)
        finally:
            scrub_bytearray(buffer)
    if type(plaintext) is bytes:
        return _encrypt_bytes(plaintext, updated_at, version)
    if type(plaintext) is str:
        try:
            encoded = plaintext.encode('utf-8')
        except UnicodeError:
            fail('llm_custody_invalid')
        return _encrypt_bytes(encoded, updated_at, version)
    fail('llm_custody_invalid')


def decrypt_secret(envelope: EncryptedSecret) -> bytearray:
    """Decrypt an envelope with the current or optional previous master key.

    Returns a mutable bytearray the caller must scrub when done. Any tamper,
    wrong-key, malformed-envelope or key-mismatch condition fails closed with a
    fixed non-secret code.
    """
    if type(envelope) is not EncryptedSecret:
        fail('llm_credential_unreadable')
    try:
        try:
            envelope.validate()
        except LocalCustodyError:
            fail('llm_credential_unreadable')
        current = current_key()
        candidates: list[tuple[Fernet, str]] = []
        if envelope.key_id == current[1]:
            candidates.append(current)
        else:
            previous = previous_key()
            if previous is not None and envelope.key_id == previous[1]:
                candidates.append(previous)
        if not candidates:
            fail('llm_credential_unreadable')
        if not envelope.ciphertext.startswith(STORAGE_PREFIX):
            fail('llm_credential_unreadable')
        raw_token = envelope.ciphertext[len(STORAGE_PREFIX):].encode('ascii')
    except LocalCustodyError:
        raise
    except (UnicodeError, ValueError, TypeError):
        fail('llm_credential_unreadable')

    for cipher, key_id in candidates:
        try:
            decrypted = cipher.decrypt(raw_token)
        except (InvalidToken, ValueError, TypeError, UnicodeError):
            continue
        try:
            parts = decrypted.split(b'\x00', 3)
            if len(parts) != 4:
                continue
            if parts[0] != str(ENVELOPE_FORMAT_VERSION).encode('ascii'):
                continue
            if parts[1].decode('ascii') != key_id or parts[1].decode('ascii') != envelope.key_id:
                continue
            if parts[2].decode('ascii') != str(envelope.version):
                continue
            secret = bytearray(parts[3])
            if not 1 <= len(secret) <= MAX_SECRET_BYTES:
                scrub_bytearray(secret)
                continue
            return secret
        except (UnicodeError, ValueError):
            continue
    fail('llm_credential_unreadable')


def rotate_secret(envelope: EncryptedSecret, *, updated_at: str | None = None) -> EncryptedSecret:
    """Re-wrap an existing envelope under the current key, incrementing version."""
    if type(envelope) is not EncryptedSecret:
        fail('llm_custody_invalid')
    try:
        envelope.validate()
    except LocalCustodyError:
        fail('llm_custody_invalid')
    plaintext = decrypt_secret(envelope)
    try:
        return encrypt_secret(
            plaintext,
            updated_at=updated_at,
            version=envelope.version + 1,
        )
    finally:
        scrub_bytearray(plaintext)


def needs_key_rotation(envelope: EncryptedSecret) -> bool:
    """Return True when an envelope is not encrypted under the current master key."""
    if type(envelope) is not EncryptedSecret:
        fail('llm_custody_invalid')
    envelope.validate()
    return envelope.key_id != current_key()[1]


def _path_str(path: str | os.PathLike[str]) -> str:
    try:
        value = os.fspath(path)
    except TypeError:
        fail('llm_custody_invalid')
    if type(value) is not str or not value or '\x00' in value:
        fail('llm_custody_invalid')
    return value


def save_encrypted_secret(path: str | os.PathLike[str], envelope: EncryptedSecret) -> None:
    """Atomically write an encrypted envelope with strict owner-only 0o600 mode.

    Writes a same-directory temp file, fsyncs, enforces 0o600 and uses
    ``os.replace``; rejects symlink targets before replacement.
    """
    if type(envelope) is not EncryptedSecret:
        fail('llm_custody_invalid')
    envelope.validate()
    target = _path_str(path)
    if os.path.islink(target):
        fail('llm_custody_file_insecure')
    parent = os.path.dirname(os.path.abspath(target))
    if not os.path.isdir(parent):
        fail('llm_custody_io_error')
    try:
        encoded = json.dumps(
            envelope.to_storage_dict(),
            sort_keys=True,
            separators=(',', ':'),
        ).encode('utf-8')
    except (TypeError, ValueError, UnicodeError):
        fail('llm_custody_invalid')
    if len(encoded) > MAX_SECRET_FILE_BYTES:
        fail('llm_custody_invalid')

    fd = -1
    temp_path: str | None = None
    try:
        fd, temp_path = tempfile.mkstemp(prefix='.graphstead-llm-key-', dir=parent)
        os.fchmod(fd, FILE_MODE)
        with os.fdopen(fd, 'wb') as stream:
            fd = -1
            stream.write(encoded)
            stream.flush()
            os.fsync(stream.fileno())
        os.chmod(temp_path, FILE_MODE)
        if os.path.islink(target):
            fail('llm_custody_file_insecure')
        os.replace(temp_path, target)
        temp_path = None
    except LocalCustodyError:
        raise
    except OSError:
        fail('llm_custody_io_error')
    finally:
        if fd >= 0:
            try:
                os.close(fd)
            except OSError:
                pass
        if temp_path is not None:
            try:
                os.unlink(temp_path)
            except OSError:
                pass


def load_encrypted_secret(path: str | os.PathLike[str]) -> EncryptedSecret:
    """Load an encrypted envelope, rejecting symlinks and non-0o600 files."""
    target = _path_str(path)
    if os.path.islink(target):
        fail('llm_custody_file_insecure')
    flags = os.O_RDONLY | getattr(os, 'O_NOFOLLOW', 0)
    try:
        fd = os.open(target, flags)
    except OSError:
        if os.path.islink(target):
            fail('llm_custody_file_insecure')
        fail('llm_custody_io_error')
    raw = b''
    try:
        info = os.fstat(fd)
        if not stat.S_ISREG(info.st_mode):
            fail('llm_custody_file_insecure')
        if stat.S_IMODE(info.st_mode) != FILE_MODE:
            fail('llm_custody_file_insecure')
        with os.fdopen(fd, 'rb') as stream:
            fd = -1
            raw = stream.read(MAX_SECRET_FILE_BYTES + 1)
        if len(raw) > MAX_SECRET_FILE_BYTES:
            fail('llm_custody_file_invalid')
    except LocalCustodyError:
        raise
    except OSError:
        fail('llm_custody_io_error')
    finally:
        if fd >= 0:
            try:
                os.close(fd)
            except OSError:
                pass

    try:
        data = json.loads(raw.decode('utf-8'))
    except (UnicodeError, ValueError, TypeError):
        fail('llm_custody_file_invalid')
    if type(data) is not dict or set(data) != _STORAGE_KEYS:
        fail('llm_custody_file_invalid')
    try:
        envelope = EncryptedSecret(
            key_id=data['key_id'],
            version=data['version'],
            ciphertext=data['ciphertext'],
            updated_at=data['updated_at'],
        )
        envelope.validate()
    except LocalCustodyError:
        fail('llm_custody_file_invalid')
    except (TypeError, ValueError):
        fail('llm_custody_file_invalid')
    return envelope
