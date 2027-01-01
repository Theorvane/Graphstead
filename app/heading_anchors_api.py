"""Authorized HTTP API for durable heading anchors and section links (migration 46).

Default-off behind HEADING_ANCHORS_ENABLED=1. Workspace comes from the session.
All reads intersect live source and target access before resolving labels, grouping,
counting or pagination. Every mutation runs under exclusive POLICY_LOCK; policy
version, session and token expiry are rechecked at the buffered PolicyBoundary gate.
Public share links never receive headings, section links, backlinks or counts.

Mutation bodies are strict JSON:
- POST: expected_source_rev, target_note_id, target_anchor_id,
  expected_target_rev, label_mode ('live' or 'static'), and caption required
  only when label_mode is 'static'.
- PATCH: the same fields as POST plus expected_old_target_rev and
  expected_link_version.
- DELETE: expected_source_rev, expected_old_target_rev and expected_link_version.
"""
from __future__ import annotations

import base64
from hashlib import sha256
import json
import math
import os
import uuid

from fastapi import Depends, HTTPException, Request
from fastapi.responses import JSONResponse
from starlette.concurrency import run_in_threadpool

from . import heading_anchor_store as anchor_store
from .access import version as policy_version
from .domain import heading_anchors as domain
from .domain.heading_anchors import PARSER_VERSION
from .infra.storage import db
from .workspace_api import mutation

MAX_BODY_BYTES = 8192
MAX_BIGINT = 9223372036854775807
_POST_FIELDS = frozenset({
    'expected_source_rev', 'target_note_id', 'target_anchor_id',
    'expected_target_rev', 'label_mode', 'caption',
})
_POST_REQUIRED = _POST_FIELDS - {'caption'}
_PATCH_FIELDS = _POST_FIELDS | {'expected_old_target_rev', 'expected_link_version'}
_PATCH_REQUIRED = _POST_REQUIRED | {'expected_old_target_rev', 'expected_link_version'}
_DELETE_FIELDS = frozenset({
    'expected_source_rev', 'expected_old_target_rev', 'expected_link_version',
})


def _require_enabled():
    if os.getenv('HEADING_ANCHORS_ENABLED') != '1':
        raise HTTPException(404, 'Not found')


def _bad(detail='Invalid section link request'):
    raise HTTPException(400, detail)


def _reject_constant(_value):
    raise ValueError('invalid constant')


def _reject_float(value):
    try:
        number = float(value)
    except (ValueError, OverflowError):
        raise ValueError('invalid number') from None
    if not math.isfinite(number):
        raise ValueError('invalid number')
    return number


def _reject_surrogates(value):
    if isinstance(value, str):
        try:
            value.encode('utf-8')
        except UnicodeEncodeError:
            raise ValueError('invalid unicode') from None
    elif isinstance(value, dict):
        for key, item in value.items():
            _reject_surrogates(key)
            _reject_surrogates(item)
    elif isinstance(value, list):
        for item in value:
            _reject_surrogates(item)


def _unique_object(pairs):
    out = {}
    for key, value in pairs:
        if key in out:
            raise ValueError('duplicate key')
        out[key] = value
    return out


async def _read_json(request: Request, detail='Invalid section link request'):
    if request.headers.get('content-encoding'):
        _bad(detail)
    raw = bytearray()
    async for chunk in request.stream():
        if not chunk:
            continue
        if len(raw) + len(chunk) > MAX_BODY_BYTES:
            _bad(detail)
        raw.extend(chunk)
    if not raw:
        _bad(detail)
    try:
        text = raw.decode('utf-8')
        body = json.loads(
            text,
            parse_constant=_reject_constant,
            parse_float=_reject_float,
            object_pairs_hook=_unique_object,
        )
        _reject_surrogates(body)
    except (UnicodeDecodeError, ValueError, TypeError):
        _bad(detail)
    if not isinstance(body, dict):
        _bad(detail)
    return body


def _canonical_uuid(value):
    if type(value) is not str or len(value) > 64:
        return None
    try:
        return str(uuid.UUID(value))
    except (ValueError, TypeError, AttributeError):
        return None


def _note_id(value, detail='Note not found or outside permitted scope'):
    parsed = _canonical_uuid(value)
    if parsed is None:
        raise HTTPException(404, detail)
    return parsed


def _link_id(value):
    parsed = _canonical_uuid(value)
    if parsed is None:
        raise HTTPException(404, 'Section link not found')
    return parsed


def _rev(value):
    if type(value) is not int or not 1 <= value <= MAX_BIGINT:
        _bad()
    return value


def _label(body):
    mode = body.get('label_mode')
    if mode == 'live':
        if 'caption' in body and body['caption'] is not None:
            _bad()
        return 'live', None
    if mode == 'static':
        if 'caption' not in body:
            _bad()
        caption = body['caption']
        if type(caption) is not str or '\x00' in caption or len(caption) > 500:
            _bad()
        if not caption.strip():
            _bad()
        return 'static', caption
    _bad()


def _parse_post(body):
    if set(body) - _POST_FIELDS or not _POST_REQUIRED <= set(body):
        _bad()
    target_note = _canonical_uuid(body['target_note_id'])
    target_anchor = _canonical_uuid(body['target_anchor_id'])
    if target_note is None or target_anchor is None:
        _bad()
    label_mode, caption = _label(body)
    return {
        'expected_source_rev': _rev(body['expected_source_rev']),
        'target_note_id': target_note,
        'target_anchor_id': target_anchor,
        'expected_target_rev': _rev(body['expected_target_rev']),
        'label_mode': label_mode,
        'caption': caption,
    }


def _parse_patch(body):
    if set(body) - _PATCH_FIELDS or not _PATCH_REQUIRED <= set(body):
        _bad()
    target_note = _canonical_uuid(body['target_note_id'])
    target_anchor = _canonical_uuid(body['target_anchor_id'])
    if target_note is None or target_anchor is None:
        _bad()
    label_mode, caption = _label(body)
    return {
        'expected_source_rev': _rev(body['expected_source_rev']),
        'expected_old_target_rev': _rev(body['expected_old_target_rev']),
        'expected_link_version': _rev(body['expected_link_version']),
        'target_note_id': target_note,
        'target_anchor_id': target_anchor,
        'expected_target_rev': _rev(body['expected_target_rev']),
        'label_mode': label_mode,
        'caption': caption,
    }


def _parse_delete(body):
    if set(body) != _DELETE_FIELDS:
        _bad()
    return {
        'expected_source_rev': _rev(body['expected_source_rev']),
        'expected_old_target_rev': _rev(body['expected_old_target_rev']),
        'expected_link_version': _rev(body['expected_link_version']),
    }


def _response(payload, status_code=200):
    return JSONResponse(
        status_code=status_code,
        content=payload,
        headers={'Cache-Control': 'no-store'},
    )


def _pending_response(note_id, rev=None):
    content = {
        'status': 'pending',
        'detail': 'Heading reconciliation pending',
        'note_id': note_id,
    }
    if rev is not None:
        content['rev'] = int(rev)
    return JSONResponse(status_code=202, content=content,
                        headers={'Cache-Control': 'no-store'})


def _sha256(raw: bytes) -> str:
    return sha256(raw).hexdigest()


def _check_read(scope, note_id):
    with db() as c:
        scope.authenticate(c)
        return scope.require(note_id, 'read', c)


def _preflight_write(scope, source_raw, target_id, detail):
    source_id = _note_id(source_raw, detail)
    with db() as c:
        scope.authenticate(c)
        try:
            source_id = scope.require(source_id, 'write', c)
        except HTTPException:
            raise HTTPException(404, detail) from None
        if target_id is not None:
            try:
                scope.require(target_id, 'read', c)
            except HTTPException:
                raise HTTPException(404, detail) from None
    return source_id


def _readable_headings(c, wid, note_id):
    note = c.execute(
        'SELECT id,rev,body FROM notes '
        'WHERE workspace_id=%s AND id=%s AND NOT deleted',
        (wid, note_id),
    ).fetchone()
    if not note:
        return None, None, None
    doc = domain.parse_headings(note['body'])
    status = c.execute(
        'SELECT evaluated_rev,parser_version FROM note_heading_anchor_status '
        'WHERE workspace_id=%s AND note_id=%s',
        (wid, note_id),
    ).fetchone()
    rev = int(note['rev'])
    if (
        status is None
        or int(status['evaluated_rev']) != rev
        or status['parser_version'] != PARSER_VERSION
    ):
        return note, doc, None
    rows = c.execute(
        """SELECT r.anchor_id,r.heading_start,r.heading_end,r.section_end,r.level,
                  r.parent_anchor_id,r.subtree_digest,r.source_hash,r.parser_version
             FROM note_heading_anchor_revisions r
             JOIN note_heading_anchors a
               ON a.workspace_id=r.workspace_id AND a.note_id=r.note_id
              AND a.anchor_id=r.anchor_id
            WHERE r.workspace_id=%s AND r.note_id=%s AND r.rev=%s
              AND a.state='live' AND a.last_evaluated_rev=%s
            ORDER BY r.heading_start""",
        (wid, note_id, rev, rev),
    ).fetchall()
    if len(rows) != len(doc.headings):
        return note, doc, None
    by_start = {}
    for row in rows:
        start = int(row['heading_start'])
        if start in by_start:
            return note, doc, None
        by_start[start] = row
    ordered = {}
    for heading in doc.headings:
        row = by_start.get(heading.start)
        if (
            row is None
            or int(row['heading_end']) != heading.end
            or int(row['section_end']) != heading.section_end
            or int(row['level']) != heading.level
            or row['subtree_digest'] != heading.body_digest
            or row['source_hash'] != doc.source_hash
            or row['parser_version'] != PARSER_VERSION
        ):
            return note, doc, None
        anchor_id = str(row['anchor_id'])
        ordered[anchor_id] = {
            'anchor_id': anchor_id,
            'title': heading.title,
            'level': heading.level,
            'start': heading.start,
            'end': heading.end,
            'section_end': heading.section_end,
            'parent_anchor_id': (
                str(row['parent_anchor_id'])
                if row['parent_anchor_id'] is not None else None
            ),
            'state': 'live',
        }
    ids = set(ordered)
    for info in ordered.values():
        if info['parent_anchor_id'] is not None and info['parent_anchor_id'] not in ids:
            return note, doc, None
    return note, doc, ordered


def _assert_live_anchor(c, wid, target_note_id, target_anchor_id, target_rev):
    note = c.execute(
        'SELECT body,rev FROM notes '
        'WHERE workspace_id=%s AND id=%s AND NOT deleted',
        (wid, target_note_id),
    ).fetchone()
    if not note or int(note['rev']) != int(target_rev):
        raise HTTPException(409, 'Destination heading unavailable')
    status = c.execute(
        'SELECT evaluated_rev,parser_version FROM note_heading_anchor_status '
        'WHERE workspace_id=%s AND note_id=%s',
        (wid, target_note_id),
    ).fetchone()
    if (
        status is None
        or int(status['evaluated_rev']) != int(target_rev)
        or status['parser_version'] != PARSER_VERSION
    ):
        raise HTTPException(409, 'Destination heading unavailable')
    anchor = c.execute(
        'SELECT state,last_evaluated_rev FROM note_heading_anchors '
        'WHERE workspace_id=%s AND note_id=%s AND anchor_id=%s',
        (wid, target_note_id, target_anchor_id),
    ).fetchone()
    if (
        anchor is None
        or anchor['state'] != 'live'
        or int(anchor['last_evaluated_rev']) != int(target_rev)
    ):
        raise HTTPException(409, 'Destination heading unavailable')
    record = c.execute(
        'SELECT source_hash,parser_version FROM note_heading_anchor_revisions '
        'WHERE workspace_id=%s AND note_id=%s AND anchor_id=%s AND rev=%s',
        (wid, target_note_id, target_anchor_id, int(target_rev)),
    ).fetchone()
    if (
        record is None
        or record['parser_version'] != PARSER_VERSION
        or record['source_hash'] != _sha256(note['body'].encode('utf-8'))
    ):
        raise HTTPException(409, 'Destination heading unavailable')
    return True


def _link_payload(row):
    return {
        'id': str(row['link_id']),
        'source_note_id': str(row['source_note_id']),
        'target_note_id': str(row['target_note_id']),
        'target_anchor_id': str(row['target_anchor_id']),
        'label_mode': row['label_mode'],
        'caption': row['caption'],
        'version': int(row['version']),
    }


_RETURNING = (
    'link_id,source_note_id,target_note_id,target_anchor_id,'
    'label_mode,caption,version'
)


def _group_metadata(anchor_row, live_info):
    if anchor_row['state'] == 'live':
        if live_info is None:
            return None
        return {
            'anchor_id': str(anchor_row['anchor_id']),
            'state': 'live',
            'title': live_info['title'],
            'level': live_info['level'],
            'start': live_info['start'],
            'end': live_info['end'],
            'section_end': live_info['section_end'],
            'parent_anchor_id': live_info['parent_anchor_id'],
            'retired_rev': None,
        }
    return {
        'anchor_id': str(anchor_row['anchor_id']),
        'state': anchor_row['state'],
        'title': None,
        'level': None,
        'start': None,
        'end': None,
        'section_end': None,
        'parent_anchor_id': None,
        'retired_rev': (
            int(anchor_row['retired_rev'])
            if anchor_row['retired_rev'] is not None else None
        ),
    }


def _cursor_binding(scope, rev, note_id, anchor_id, pv):
    principal = scope.principal
    material = (
        f"section-backlinks-v1\n{principal.user_id}\n{principal.workspace_id}\n"
        f"{principal.token_id or ''}\n{int(pv)}\n{note_id}\n{int(rev)}\n{anchor_id}"
    ).encode('utf-8')
    return sha256(material).hexdigest()


def _cursor_encode(scope, rev, note_id, anchor_id, pv, after_source, after_link):
    payload = {
        'v': 1,
        'after_source': after_source,
        'after_link': after_link,
        'binding': _cursor_binding(scope, rev, note_id, anchor_id, pv),
    }
    raw = json.dumps(payload, separators=(',', ':'), sort_keys=True).encode('utf-8')
    return base64.urlsafe_b64encode(raw).decode('ascii').rstrip('=')


def _cursor_decode(value):
    if type(value) is not str or not value or len(value) > 2048:
        raise HTTPException(400, 'Invalid cursor')
    try:
        raw = base64.urlsafe_b64decode(value + '=' * (-len(value) % 4))
        if len(raw) > 1024:
            raise ValueError('cursor length')
        payload = json.loads(
            raw.decode('utf-8'),
            parse_constant=_reject_constant,
            parse_float=_reject_float,
            object_pairs_hook=_unique_object,
        )
        if type(payload) is not dict or set(payload) != {
            'v', 'after_source', 'after_link', 'binding',
        }:
            raise ValueError('cursor shape')
        if payload['v'] != 1:
            raise ValueError('cursor version')
        source = _canonical_uuid(payload['after_source'])
        link = _canonical_uuid(payload['after_link'])
        binding = payload['binding']
        if (
            source is None or link is None
            or type(binding) is not str or len(binding) != 64
        ):
            raise ValueError('cursor values')
        return source, link, binding
    except HTTPException:
        raise
    except Exception:
        raise HTTPException(400, 'Invalid cursor') from None


def register_heading_anchors_api(app, current, write_guard):
    @app.get('/api/notes/{nid}/headings')
    def list_headings(nid: str, row=Depends(current)):
        _require_enabled()
        scope = row['scope']
        wid = scope.principal.workspace_id
        nid = _note_id(nid)
        _check_read(scope, nid)
        status = anchor_store.reconcile_pending(wid, nid)
        if not status.get('exists'):
            raise HTTPException(404, 'Note not found or outside permitted scope')
        if not status.get('ready'):
            return _pending_response(nid, status.get('rev'))
        with db() as c:
            c.execute('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ')
            scope.authenticate(c)
            nid = scope.require(nid, 'read', c)
            note, _doc, ordered = _readable_headings(c, wid, nid)
            if note is None:
                raise HTTPException(404, 'Note not found or outside permitted scope')
            if ordered is None:
                return _pending_response(nid, int(note['rev']))
            return _response({
                'note_id': nid,
                'rev': int(note['rev']),
                'parser_version': PARSER_VERSION,
                'headings': list(ordered.values()),
            })

    @app.get('/api/notes/{nid}/headings/{anchor}')
    def get_heading_anchor(nid: str, anchor: str, row=Depends(current)):
        _require_enabled()
        scope = row['scope']
        wid = scope.principal.workspace_id
        nid = _note_id(nid)
        anchor_id = _canonical_uuid(anchor)
        _check_read(scope, nid)
        if anchor_id is None:
            raise HTTPException(404, 'Heading anchor not found')
        status = anchor_store.reconcile_pending(wid, nid)
        if not status.get('exists'):
            raise HTTPException(404, 'Note not found or outside permitted scope')
        if not status.get('ready'):
            return _pending_response(nid, status.get('rev'))
        with db() as c:
            c.execute('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ')
            scope.authenticate(c)
            nid = scope.require(nid, 'read', c)
            note, _doc, ordered = _readable_headings(c, wid, nid)
            if note is None:
                raise HTTPException(404, 'Note not found or outside permitted scope')
            if ordered is None:
                return _pending_response(nid, int(note['rev']))
            anchor_row = c.execute(
                'SELECT anchor_id,state,retired_rev FROM note_heading_anchors '
                'WHERE workspace_id=%s AND note_id=%s AND anchor_id=%s',
                (wid, nid, anchor_id),
            ).fetchone()
            if anchor_row is None:
                raise HTTPException(404, 'Heading anchor not found')
            if anchor_row['state'] != 'live':
                return _response({
                    'note_id': nid,
                    'anchor_id': anchor_id,
                    'state': anchor_row['state'],
                    'retired_rev': (
                        int(anchor_row['retired_rev'])
                        if anchor_row['retired_rev'] is not None else None
                    ),
                }, 410)
            info = ordered.get(anchor_id)
            if info is None:
                return _pending_response(nid, int(note['rev']))
            payload = {
                'note_id': nid,
                'rev': int(note['rev']),
                **info,
            }
            return _response(payload)

    @app.get('/api/notes/{nid}/section-backlinks')
    def section_backlinks(
        nid: str,
        anchor: str | None = None,
        cursor: str | None = None,
        limit: int = 50,
        row=Depends(current),
    ):
        _require_enabled()
        if not 1 <= limit <= 100:
            raise HTTPException(400, 'Invalid section backlinks request')
        if anchor is None and cursor is not None:
            raise HTTPException(400, 'Invalid cursor')
        scope = row['scope']
        wid = scope.principal.workspace_id
        nid = _note_id(nid)
        _check_read(scope, nid)
        status = anchor_store.reconcile_pending(wid, nid)
        if not status.get('exists'):
            raise HTTPException(404, 'Note not found or outside permitted scope')
        if not status.get('ready'):
            return _pending_response(nid, status.get('rev'))
        with db() as c:
            c.execute('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ')
            scope.authenticate(c)
            nid = scope.require(nid, 'read', c)
            note, _doc, ordered = _readable_headings(c, wid, nid)
            if note is None:
                raise HTTPException(404, 'Note not found or outside permitted scope')
            if ordered is None:
                return _pending_response(nid, int(note['rev']))
            rev = int(note['rev'])
            readable_ids = scope.ids(c, 'read')
            if anchor is None:
                if not readable_ids:
                    return _response({
                        'note_id': nid, 'rev': rev,
                        'parser_version': PARSER_VERSION, 'groups': [],
                    })
                counts = c.execute(
                    """SELECT l.target_anchor_id,count(DISTINCT l.source_note_id) AS n
                         FROM note_section_links l
                        WHERE l.workspace_id=%s AND l.target_note_id=%s
                          AND l.source_note_id=ANY(%s::uuid[])
                        GROUP BY l.target_anchor_id""",
                    (wid, nid, readable_ids),
                ).fetchall()
                if not counts:
                    return _response({
                        'note_id': nid, 'rev': rev,
                        'parser_version': PARSER_VERSION, 'groups': [],
                    })
                anchor_ids = [str(r['target_anchor_id']) for r in counts]
                anchor_rows = c.execute(
                    'SELECT anchor_id,state,retired_rev FROM note_heading_anchors '
                    'WHERE workspace_id=%s AND note_id=%s AND anchor_id=ANY(%s::uuid[])',
                    (wid, nid, anchor_ids),
                ).fetchall()
                by_anchor = {str(r['anchor_id']): r for r in anchor_rows}
                groups = []
                for count_row in counts:
                    text = str(count_row['target_anchor_id'])
                    anchor_row = by_anchor.get(text)
                    if anchor_row is None:
                        return _pending_response(nid, rev)
                    meta = _group_metadata(anchor_row, ordered.get(text))
                    if meta is None:
                        return _pending_response(nid, rev)
                    source_count = int(count_row['n'])
                    if source_count <= 0:
                        continue
                    meta['source_count'] = source_count
                    groups.append(meta)
                groups.sort(key=lambda item: (
                    0, item['start'], item['anchor_id'],
                ) if item['state'] == 'live' else (
                    1, item['retired_rev'] or 0, item['anchor_id'],
                ))
                return _response({
                    'note_id': nid, 'rev': rev,
                    'parser_version': PARSER_VERSION, 'groups': groups,
                })
            anchor_id = _canonical_uuid(anchor)
            if anchor_id is None:
                raise HTTPException(404, 'Section backlinks not found')
            anchor_row = c.execute(
                'SELECT anchor_id,state,retired_rev FROM note_heading_anchors '
                'WHERE workspace_id=%s AND note_id=%s AND anchor_id=%s',
                (wid, nid, anchor_id),
            ).fetchone()
            if anchor_row is None:
                raise HTTPException(404, 'Section backlinks not found')
            meta = _group_metadata(anchor_row, ordered.get(anchor_id))
            if meta is None:
                return _pending_response(nid, rev)
            if not readable_ids:
                raise HTTPException(404, 'Section backlinks not found')
            count_row = c.execute(
                """SELECT count(DISTINCT source_note_id) AS n
                     FROM note_section_links
                    WHERE workspace_id=%s AND target_note_id=%s
                      AND target_anchor_id=%s AND source_note_id=ANY(%s::uuid[])""",
                (wid, nid, anchor_id, readable_ids),
            ).fetchone()
            source_count = int(count_row['n'])
            if source_count <= 0:
                raise HTTPException(404, 'Section backlinks not found')
            pv = int(policy_version(c))
            after = None
            if cursor is not None:
                after_source, after_link, provided_binding = _cursor_decode(cursor)
                expected_binding = _cursor_binding(scope, rev, nid, anchor_id, pv)
                if provided_binding != expected_binding:
                    raise HTTPException(409, 'Section backlinks changed; retry')
                after = (after_source, after_link)
            sql = (
                """SELECT l.link_id,l.source_note_id,l.label_mode,l.caption,l.version,
                          n.title AS source_title
                     FROM note_section_links l
                     JOIN notes n ON n.id=l.source_note_id
                      AND n.workspace_id=l.workspace_id AND NOT n.deleted
                    WHERE l.workspace_id=%s AND l.target_note_id=%s
                      AND l.target_anchor_id=%s AND l.source_note_id=ANY(%s::uuid[])"""
            )
            params = [wid, nid, anchor_id, readable_ids]
            if after is not None:
                sql += ' AND (l.source_note_id,l.link_id) > (%s::uuid,%s::uuid)'
                params.extend(after)
            sql += ' ORDER BY l.source_note_id,l.link_id LIMIT %s'
            params.append(limit + 1)
            rows = c.execute(sql, params).fetchall()
            has_more = len(rows) > limit
            emitted = rows[:limit]
            entries = [{
                'link_id': str(item['link_id']),
                'source_note_id': str(item['source_note_id']),
                'source_title': item['source_title'],
                'target_anchor_id': anchor_id,
                'label_mode': item['label_mode'],
                'caption': item['caption'],
                'link_version': int(item['version']),
            } for item in emitted]
            next_cursor = None
            if has_more and emitted:
                last = emitted[-1]
                next_cursor = _cursor_encode(
                    scope, rev, nid, anchor_id, pv,
                    str(last['source_note_id']), str(last['link_id']),
                )
            return _response({
                'note_id': nid,
                'rev': rev,
                'parser_version': PARSER_VERSION,
                'anchor': meta,
                'source_count': source_count,
                'entries': entries,
                'next_cursor': next_cursor,
                'has_more': has_more,
            })

    @app.post('/api/notes/{source}/section-links')
    async def create_section_link(source: str, request: Request, row=Depends(write_guard)):
        _require_enabled()
        scope = row['scope']
        wid = scope.principal.workspace_id
        body = await _read_json(request)
        parsed = _parse_post(body)
        source_id = await run_in_threadpool(
            _preflight_write, scope, source, parsed['target_note_id'],
            'Note not found or outside permitted scope',
        )
        await run_in_threadpool(
            anchor_store.reconcile_pending, wid, parsed['target_note_id'],
        )

        def run():
            with mutation(scope, False) as c:
                ids = sorted({source_id, parsed['target_note_id']})
                locked = {
                    str(item['id']): item
                    for item in c.execute(
                        'SELECT id,rev FROM notes WHERE workspace_id=%s '
                        'AND id=ANY(%s::uuid[]) ORDER BY id FOR UPDATE',
                        (wid, ids),
                    ).fetchall()
                }
                try:
                    src = scope.require(source_id, 'write', c)
                    dst = scope.require(parsed['target_note_id'], 'read', c)
                except HTTPException:
                    raise HTTPException(
                        404, 'Note not found or outside permitted scope',
                    ) from None
                if src not in locked or dst not in locked:
                    raise HTTPException(
                        404, 'Note not found or outside permitted scope',
                    )
                if int(locked[src]['rev']) != parsed['expected_source_rev']:
                    raise HTTPException(409, 'Source revision changed')
                if int(locked[dst]['rev']) != parsed['expected_target_rev']:
                    raise HTTPException(409, 'Destination revision changed')
                _assert_live_anchor(
                    c, wid, dst, parsed['target_anchor_id'],
                    int(locked[dst]['rev']),
                )
                link_id = str(uuid.uuid4())
                created = c.execute(
                    'INSERT INTO note_section_links('
                    'workspace_id,link_id,source_note_id,target_note_id,'
                    'target_anchor_id,label_mode,caption,version,created_at,updated_at) '
                    'VALUES(%s,%s,%s,%s,%s,%s,%s,1,now(),now()) RETURNING ' + _RETURNING,
                    (
                        wid, link_id, src, dst, parsed['target_anchor_id'],
                        parsed['label_mode'], parsed['caption'],
                    ),
                ).fetchone()
                return _link_payload(created)

        content = await run_in_threadpool(run)
        return _response(content, 201)

    @app.patch('/api/notes/{source}/section-links/{link}')
    async def update_section_link(
        source: str, link: str, request: Request, row=Depends(write_guard),
    ):
        _require_enabled()
        scope = row['scope']
        wid = scope.principal.workspace_id
        body = await _read_json(request)
        parsed = _parse_patch(body)
        source_id = await run_in_threadpool(
            _preflight_write, scope, source, parsed['target_note_id'],
            'Section link not found',
        )
        link_id = _link_id(link)
        await run_in_threadpool(
            anchor_store.reconcile_pending, wid, parsed['target_note_id'],
        )

        def run():
            with mutation(scope, False) as c:
                row_link = c.execute(
                    'SELECT * FROM note_section_links '
                    'WHERE workspace_id=%s AND source_note_id=%s AND link_id=%s',
                    (wid, source_id, link_id),
                ).fetchone()
                if not row_link:
                    raise HTTPException(404, 'Section link not found')
                old_target = str(row_link['target_note_id'])
                new_target = parsed['target_note_id']
                ids = sorted({source_id, old_target, new_target})
                locked = {
                    str(item['id']): item
                    for item in c.execute(
                        'SELECT id,rev FROM notes WHERE workspace_id=%s '
                        'AND id=ANY(%s::uuid[]) ORDER BY id FOR UPDATE',
                        (wid, ids),
                    ).fetchall()
                }
                try:
                    src = scope.require(source_id, 'write', c)
                    old = scope.require(old_target, 'read', c)
                    dst = scope.require(new_target, 'read', c)
                except HTTPException:
                    raise HTTPException(404, 'Section link not found') from None
                if src not in locked or old not in locked or dst not in locked:
                    raise HTTPException(404, 'Section link not found')
                if int(locked[src]['rev']) != parsed['expected_source_rev']:
                    raise HTTPException(409, 'Source revision changed')
                if int(locked[old]['rev']) != parsed['expected_old_target_rev']:
                    raise HTTPException(409, 'Old target revision changed')
                if int(locked[dst]['rev']) != parsed['expected_target_rev']:
                    raise HTTPException(409, 'Destination revision changed')
                if int(row_link['version']) != parsed['expected_link_version']:
                    raise HTTPException(409, 'Section link changed')
                _assert_live_anchor(
                    c, wid, dst, parsed['target_anchor_id'],
                    int(locked[dst]['rev']),
                )
                updated = c.execute(
                    'UPDATE note_section_links SET target_note_id=%s,'
                    'target_anchor_id=%s,label_mode=%s,caption=%s,'
                    'version=version+1,updated_at=now() '
                    'WHERE workspace_id=%s AND source_note_id=%s AND link_id=%s '
                    'AND version=%s RETURNING ' + _RETURNING,
                    (
                        dst, parsed['target_anchor_id'], parsed['label_mode'],
                        parsed['caption'], wid, src, link_id,
                        parsed['expected_link_version'],
                    ),
                ).fetchone()
                if not updated:
                    raise HTTPException(409, 'Section link changed')
                return _link_payload(updated)

        content = await run_in_threadpool(run)
        return _response(content)

    @app.delete('/api/notes/{source}/section-links/{link}')
    async def delete_section_link(
        source: str, link: str, request: Request, row=Depends(write_guard),
    ):
        _require_enabled()
        scope = row['scope']
        wid = scope.principal.workspace_id
        body = await _read_json(request)
        parsed = _parse_delete(body)
        source_id = await run_in_threadpool(
            _preflight_write, scope, source, None, 'Section link not found',
        )
        link_id = _link_id(link)

        def run():
            with mutation(scope, False) as c:
                row_link = c.execute(
                    'SELECT * FROM note_section_links '
                    'WHERE workspace_id=%s AND source_note_id=%s AND link_id=%s',
                    (wid, source_id, link_id),
                ).fetchone()
                if not row_link:
                    raise HTTPException(404, 'Section link not found')
                old_target = str(row_link['target_note_id'])
                ids = sorted({source_id, old_target})
                locked = {
                    str(item['id']): item
                    for item in c.execute(
                        'SELECT id,rev FROM notes WHERE workspace_id=%s '
                        'AND id=ANY(%s::uuid[]) ORDER BY id FOR UPDATE',
                        (wid, ids),
                    ).fetchall()
                }
                try:
                    src = scope.require(source_id, 'write', c)
                    old = scope.require(old_target, 'read', c)
                except HTTPException:
                    raise HTTPException(404, 'Section link not found') from None
                if src not in locked or old not in locked:
                    raise HTTPException(404, 'Section link not found')
                if int(locked[src]['rev']) != parsed['expected_source_rev']:
                    raise HTTPException(409, 'Source revision changed')
                if int(locked[old]['rev']) != parsed['expected_old_target_rev']:
                    raise HTTPException(409, 'Old target revision changed')
                if int(row_link['version']) != parsed['expected_link_version']:
                    raise HTTPException(409, 'Section link changed')
                deleted = c.execute(
                    'DELETE FROM note_section_links '
                    'WHERE workspace_id=%s AND source_note_id=%s AND link_id=%s '
                    'AND version=%s RETURNING link_id',
                    (wid, src, link_id, parsed['expected_link_version']),
                ).fetchone()
                if not deleted:
                    raise HTTPException(409, 'Section link changed')
                return {'id': link_id, 'deleted': True}

        content = await run_in_threadpool(run)
        return _response(content)
