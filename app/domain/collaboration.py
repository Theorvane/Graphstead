"""Bounded source-only Yjs V1 admission. No native decoder runs in this module.

This deliberately accepts less than general Yjs: strings/deleted structs, no
formatting, maps, nested types, embeds, subdocuments or unknown roots. Wire layout
follows yjs 13.6.x UpdateDecoderV1/encoding.js. Native integration is separately
checked against the admitted frontier; scanning alone is not an integration proof.
"""
import base64
import binascii
from uuid import UUID

MAX_UPDATE = 384 * 1024
MAX_STATE = 8 * 1024 * 1024
MAX_LOG = 16 * 1024 * 1024
MAX_FRAME = 512 * 1024
MAX_ITEMS = 32768
MAX_CLIENTS = 1024
PROTOCOL = 'graphstead-source-v1'


class SyncError(Exception):
    def __init__(self, code):
        super().__init__(code)
        self.code = code


def identifier(value):
    if not isinstance(value, str):
        raise SyncError('invalid_message')
    try:
        return str(UUID(value))
    except ValueError:
        raise SyncError('invalid_message') from None


def decode(value, limit=MAX_UPDATE):
    if not isinstance(value, str) or len(value) > 4 * ((limit + 2) // 3):
        raise SyncError('capacity')
    try:
        raw = base64.b64decode(value, validate=True)
    except (ValueError, binascii.Error):
        raise SyncError('invalid_message') from None
    if len(raw) > limit:
        raise SyncError('capacity')
    return raw


def encode(value):
    return base64.b64encode(value).decode('ascii')


def fields(message, required):
    if not isinstance(message, dict) or set(message) != set(required):
        raise SyncError('invalid_message')


class Reader:
    def __init__(self, raw):
        self.raw, self.offset = raw, 0

    def byte(self):
        if self.offset >= len(self.raw):
            raise SyncError('invalid_update')
        value = self.raw[self.offset]
        self.offset += 1
        return value

    def uint(self):
        value = 0
        for shift in range(0, 56, 7):
            part = self.byte()
            value |= (part & 127) << shift
            if not part & 128:
                if value > (1 << 53) - 1:
                    break
                return value
        raise SyncError('invalid_update')

    def count(self, maximum=MAX_ITEMS):
        value = self.uint()
        if value > maximum or value > len(self.raw) - self.offset:
            raise SyncError('capacity')
        return value

    def string(self):
        length = self.uint()
        if length > len(self.raw) - self.offset:
            raise SyncError('invalid_update')
        value = self.raw[self.offset:self.offset + length]
        self.offset += length
        try:
            return value.decode('utf-8')
        except UnicodeDecodeError:
            raise SyncError('invalid_update') from None

    def done(self):
        if self.offset != len(self.raw):
            raise SyncError('invalid_update')


def frontier(raw):
    reader = Reader(raw)
    result = {}
    for _ in range(reader.count(MAX_CLIENTS)):
        client, clock = reader.uint(), reader.uint()
        if client in result or clock > 0x7fffffff:
            raise SyncError('invalid_update')
        result[client] = clock
    reader.done()
    return result


def scan(raw, base):
    """Reject missing struct/reference/delete dependencies before native apply.

    Return expected integrated frontier. Delete-only updates also require every
    deleted clock to exist; state-vector comparisons alone cannot establish that.
    """
    if len(raw) > MAX_STATE:
        raise SyncError('capacity')
    reader = Reader(raw)
    result, references, deletes, clients = dict(base), [], [], set()
    total = 0
    for _ in range(reader.count(MAX_CLIENTS)):
        count, client, clock = reader.count(), reader.uint(), reader.uint()
        total += count
        if total > MAX_ITEMS or client in clients or clock > base.get(client, 0):
            raise SyncError('resync_required')
        clients.add(client)
        for _ in range(count):
            info = reader.byte()
            kind = info & 31
            if kind in (0, 10):  # GC / Skip; no item flags are valid.
                if info != kind:
                    raise SyncError('invalid_update')
                length = reader.uint()
                if kind == 10 and clock + length > base.get(client, 0):
                    raise SyncError('resync_required')
            else:
                if kind not in (1, 4) or info & 32:
                    raise SyncError('unsupported_schema')
                if info & 128:
                    references.append((reader.uint(), reader.uint()))
                if info & 64:
                    references.append((reader.uint(), reader.uint()))
                if not info & 192:
                    # Only root shared source texts; nested parent IDs forbidden.
                    if reader.uint() != 1 or reader.string() not in ('body', 'title'):
                        raise SyncError('unsupported_schema')
                length = reader.uint() if kind == 1 else len(reader.string().encode('utf-16-le')) // 2
            if not 0 < length <= MAX_STATE or clock + length > 0x7fffffff:
                raise SyncError('capacity')
            clock += length
        result[client] = max(clock, result.get(client, 0))
    deleted_clients = set()
    for _ in range(reader.count(MAX_CLIENTS)):
        client = reader.uint()
        if client in deleted_clients:
            raise SyncError('invalid_update')
        deleted_clients.add(client)
        previous_end = -1
        for _ in range(reader.count()):
            total += 1
            if total > MAX_ITEMS:
                raise SyncError('capacity')
            start, length = reader.uint(), reader.uint()
            if length <= 0 or start < previous_end:
                raise SyncError('invalid_update')
            previous_end = start + length
            deletes.append((client, start + length))
    reader.done()
    if any(clock >= result.get(client, 0) for client, clock in references):
        raise SyncError('resync_required')
    if any(end > result.get(client, 0) for client, end in deletes):
        raise SyncError('resync_required')
    return result
