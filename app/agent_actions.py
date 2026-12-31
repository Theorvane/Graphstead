"""Canonical agent proposal preparation and the human-only proposal API."""
from __future__ import annotations

import asyncio
import hashlib
import hmac
import json
import re
import secrets
import unicodedata
from datetime import datetime, timedelta, timezone
import uuid
from uuid import UUID

from cryptography.fernet import InvalidToken
from fastapi import Depends, HTTPException, Request
from psycopg import DatabaseError, OperationalError
from psycopg.errors import LockNotAvailable, QueryCanceled

from . import cover_store
from .domain import cover_rules
from . import chat_outbox, chat_store, collection_store, note_template_store as template_store, property_store, store
from .application import collection_commands as commands
from .application import note_template_commands as template_commands
from .domain import collection_rules as rules
from .domain import note_template_rules as template_rules
from .domain.titles import title_ok
from .infra.storage import db
from .workspace_migration import POLICY_LOCK

PROPOSAL_PURPOSE = 'graphstead.agent.proposal'
MAX_SAFE_INT = 9007199254740991
MAX_PROPERTIES = 30
MAX_OPTIONS = 40
MAX_DESCENDANTS = 500
MAX_CIPHERTEXT_BYTES = 131072
PROPOSAL_TTL = timedelta(minutes=15)
UUID_RE = re.compile(r'^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$')
STAMP_RE = re.compile(r'^[0-9a-f]{64}$')
ISO_Z_RE = re.compile(r'^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$')
CREATE_KINDS = frozenset({
    'create_page', 'create_collection', 'create_collection_item',
    'create_note_template', 'create_page_from_template',
})
PROPOSAL_KINDS = (
    'create_page', 'update_page', 'move_page', 'trash_page',
    'create_collection', 'add_collection_property', 'create_collection_item',
    'update_collection_item', 'delete_collection_item',
    'create_note_template', 'update_note_template', 'delete_note_template',
    'create_page_from_template',
)
RENDER_INSTANT_KEY = '_render_instant'
ENVELOPE_KEYS = frozenset({
    'v', 'purpose', 'proposal_id', 'user_id', 'workspace_id', 'session_id',
    'turn_id', 'expected_session_rev', 'request_hash_hex', 'config_id',
    'desktop', 'created_at', 'expires_at', 'kind', 'args', 'new_entity_id',
    'source_ids', 'preview_sha256', 'review_token',
})



def _agent_cover_copyable(c, scope, wid, value):
    if cover_rules.is_cover_handle(value):
        return cover_store.verify_copyable(c, scope, wid, value)
    return value

def _canonical_json(value) -> str:
    return json.dumps(value, sort_keys=True, ensure_ascii=False, separators=(',', ':'), allow_nan=False)


def _sha256_json(value) -> str:
    return hashlib.sha256(_canonical_json(value).encode('utf-8')).hexdigest()


def _json_dump(value) -> str:
    return json.dumps(value, ensure_ascii=False, separators=(',', ':'), allow_nan=False)


def _aware(value) -> datetime:
    if isinstance(value, str):
        parsed = datetime.fromisoformat(value.replace('Z', '+00:00'))
    else:
        parsed = value
    if not isinstance(parsed, datetime):
        raise ValueError('Invalid timestamp')
    if parsed.tzinfo is None:
        parsed = parsed.replace(tzinfo=timezone.utc)
    return parsed.astimezone(timezone.utc)


def _iso_z(value) -> str:
    return _aware(value).strftime('%Y-%m-%dT%H:%M:%S.%fZ')


def _parse_iso_z(value) -> datetime:
    if not isinstance(value, str) or not ISO_Z_RE.fullmatch(value):
        raise ValueError('Invalid timestamp')
    return datetime.strptime(value, '%Y-%m-%dT%H:%M:%S.%fZ').replace(tzinfo=timezone.utc)


def _canon_uuid(value, label='id') -> str:
    if not isinstance(value, str) or not UUID_RE.fullmatch(value):
        raise ValueError(f'Invalid {label}')
    if str(UUID(value)) != value:
        raise ValueError(f'Invalid {label}')
    return value


def _optional_uuid(value, label='id'):
    if value is None:
        return None
    return _canon_uuid(value, label)


def _strict_int(value, *, minimum, maximum, label='value') -> int:
    if type(value) is not int or value < minimum or value > maximum:
        raise ValueError(f'Invalid {label}')
    return value


def _reject_label_chars(value: str):
    for ch in value:
        if unicodedata.category(ch) in ('Cc', 'Cf'):
            raise ValueError('Invalid control character')


def _check_label(value, *, minimum: int, maximum: int, label: str) -> str:
    if not isinstance(value, str):
        raise ValueError(f'Invalid {label}')
    try:
        value.encode('utf-8')
    except UnicodeEncodeError:
        raise ValueError(f'Invalid {label}') from None
    if not minimum <= len(value) <= maximum:
        raise ValueError(f'Invalid {label}')
    if '\x00' in value:
        raise ValueError(f'Invalid {label}')
    _reject_label_chars(value)
    return value


def _check_content(value, *, maximum: int, label: str) -> str:
    if not isinstance(value, str):
        raise ValueError(f'Invalid {label}')
    try:
        value.encode('utf-8')
    except UnicodeEncodeError:
        raise ValueError(f'Invalid {label}') from None
    if len(value) > maximum or '\x00' in value:
        raise ValueError(f'Invalid {label}')
    return value


def _check_multiline_label(value, *, minimum: int, maximum: int, label: str) -> str:
    if not isinstance(value, str):
        raise ValueError(f'Invalid {label}')
    try:
        value.encode('utf-8')
    except UnicodeEncodeError:
        raise ValueError(f'Invalid {label}') from None
    if not minimum <= len(value) <= maximum or '\x00' in value:
        raise ValueError(f'Invalid {label}')
    for ch in value:
        if ch in '\n\r\t':
            continue
        if unicodedata.category(ch) in ('Cc', 'Cf'):
            raise ValueError(f'Invalid {label}')
    return value


def _reject_secret_values(value):
    if isinstance(value, str):
        if chat_outbox._SECRET_RE.search(value):
            raise ValueError('Sensitive value not allowed')
    elif isinstance(value, dict):
        for key, item in value.items():
            if isinstance(key, str) and chat_outbox._SECRET_RE.search(key):
                raise ValueError('Sensitive value not allowed')
            _reject_secret_values(item)
    elif isinstance(value, list):
        for item in value:
            _reject_secret_values(item)


def _exact_keys(args, keys):
    if not isinstance(args, dict) or set(args.keys()) != set(keys):
        raise ValueError('Invalid arguments')


def _schema_stamp(row, properties=None) -> str:
    return rules.effective_collection_stamp(row, properties)


def _item_stamp(row, properties=None) -> str:
    return rules.effective_item_stamp(row, properties)


def _normalize_property(raw) -> dict:
    if not isinstance(raw, dict) or set(raw.keys()) != {'id', 'name', 'type', 'options'}:
        raise ValueError('Invalid property')
    pid = raw['id']
    if not isinstance(pid, str) or not rules.PROP_ID_RE.fullmatch(pid):
        raise ValueError('Invalid property id')
    ptype = raw['type']
    if not isinstance(ptype, str) or ptype not in rules.PROP_TYPES:
        raise ValueError('Invalid property type')
    name = raw['name']
    if not isinstance(name, str) or len(name) > 60:
        raise ValueError('Invalid property name')
    _reject_label_chars(name)
    if '\x00' in name:
        raise ValueError('Invalid property name')
    name = name.strip()
    if not 1 <= len(name) <= 60:
        raise ValueError('Invalid property name')
    opts = raw['options']
    if ptype in ('select', 'multi_select'):
        if not isinstance(opts, list) or len(opts) > MAX_OPTIONS:
            raise ValueError('Invalid property options')
        clean_opts = []
        seen_opts = set()
        for opt in opts:
            if not isinstance(opt, dict) or set(opt.keys()) != {'value', 'color'}:
                raise ValueError('Invalid option')
            val = opt['value']
            if not isinstance(val, str) or len(val) > 60:
                raise ValueError('Invalid option value')
            _reject_label_chars(val)
            if '\x00' in val:
                raise ValueError('Invalid option value')
            val = val.strip()
            if not 1 <= len(val) <= 60 or val in seen_opts:
                raise ValueError('Invalid or duplicate option')
            color = opt['color']
            if not isinstance(color, str) or color not in rules.COLORS:
                raise ValueError('Invalid option color')
            seen_opts.add(val)
            clean_opts.append({'value': val, 'color': color})
        entry = {'id': pid, 'name': name, 'type': ptype, 'options': clean_opts}
        validated = rules.validate_properties([
            {'id': pid, 'name': name, 'type': ptype, 'options': clean_opts}
        ])[0]
    else:
        if opts is not None:
            raise ValueError('Options must be null for this property type')
        entry = {'id': pid, 'name': name, 'type': ptype}
        validated = rules.validate_properties([
            {'id': pid, 'name': name, 'type': ptype, 'options': None}
        ])[0]
    if validated != entry:
        raise ValueError('Property normalization mismatch')
    return entry


def _normalize_properties_list(properties) -> list[dict]:
    if not isinstance(properties, list) or len(properties) > MAX_PROPERTIES:
        raise ValueError('Invalid properties')
    clean = []
    seen = set()
    for raw in properties:
        entry = _normalize_property(raw)
        if entry['id'] in seen:
            raise ValueError('Duplicate property id')
        seen.add(entry['id'])
        clean.append(entry)
    return clean


def _property_map(properties):
    if not isinstance(properties, list):
        raise ValueError('Invalid collection schema')
    mapping = {}
    ordered = []
    for item in properties:
        if (not isinstance(item, dict) or not isinstance(item.get('id'), str)
                or not isinstance(item.get('name'), str) or not isinstance(item.get('type'), str)
                or item.get('type') not in rules.PROP_TYPES):
            raise ValueError('Unmappable schema')
        if item['id'] in mapping:
            raise ValueError('Unmappable schema')
        mapping[item['id']] = item
        ordered.append(item)
    return mapping, ordered


def _merge_item_cells(properties: list[dict], cells, *, create: bool, old_values=None) -> dict:
    prop_map, _ordered = _property_map(properties)
    if not isinstance(cells, list) or len(cells) > 30:
        raise ValueError('Invalid cells')
    if create:
        merged = {}
    else:
        if old_values is not None and not isinstance(old_values, dict):
            raise ValueError('Unmappable row values')
        merged = dict(old_values or {})
    seen = set()
    for cell in cells:
        if not isinstance(cell, dict) or set(cell.keys()) != {'property_id', 'value'}:
            raise ValueError('Invalid cell')
        pid = cell['property_id']
        if not isinstance(pid, str) or pid not in prop_map or pid in seen:
            raise ValueError('Invalid or duplicate cell property')
        seen.add(pid)
        value = cell['value']
        if value is None:
            if create:
                raise ValueError('Null cell not allowed on create')
            merged.pop(pid, None)
            continue
        existing = merged[pid] if (not create and pid in merged) else rules.UNSET
        merged[pid] = rules.validate_cell_value(prop_map[pid], value, existing=existing)
    if create:
        clean = rules.validate_item_values(merged, properties)
        if _canonical_json(clean) != _canonical_json(merged):
            raise ValueError('Lossy item values')
        return clean
    return merged


def _item_snapshot(row, properties) -> dict:
    prop_map, ordered = _property_map(properties)
    raw_values = row['values'] if isinstance(row['values'], dict) else {}
    values = {k: v for k, v in raw_values.items() if k in prop_map}
    cells = []
    for prop in ordered:
        if prop['id'] in values:
            value = values[prop['id']]
            if type(value) is int and abs(value) > MAX_SAFE_INT:
                value = str(value)
            cells.append({
                'property_id': prop['id'],
                'name': prop['name'],
                'type': prop['type'],
                'value': value,
            })
    position = row.get('visible_position') if hasattr(row, 'get') else None
    if position is None:
        position = row['position']
    return {
        'title': row['title'],
        'icon': row['icon'],
        'cover': row['cover'],
        'position': int(position),
        'cells': cells,
    }


def _item_document_id(item_id: str) -> str:
    return rules.deterministic_document_id(item_id)


def _visible_item_count(c, collection_id: str, wid: str, readable) -> int:
    row = c.execute(
        collection_store.EFFECTIVE_ITEMS_CTE + 'SELECT count(*) AS n FROM effective_rows',
        (collection_id, wid, sorted({str(x) for x in readable})),
    ).fetchone()
    return int(row['n'])


def _collection_snapshot(row) -> dict:
    props = row['properties'] if isinstance(row['properties'], list) else []
    return {
        'name': row['name'],
        'description': row['description'],
        'icon': row['icon'],
        'default_view_kind': row['fallback_view_kind'],
        'properties': json.loads(_json_dump(props)),
    }


def _local_readable_ids(scope, c) -> set[str]:
    scope.member(c)
    ids = scope.ids(c)
    if not ids:
        return set()
    rows = c.execute(
        'SELECT id FROM notes WHERE workspace_id=%s AND NOT deleted AND id=ANY(%s::uuid[])',
        (scope.principal.workspace_id, ids),
    ).fetchall()
    return {str(row['id']) for row in rows}


def _ancestor_chain(c, wid: str, parent_id, allowed_set: set[str]):
    if parent_id is None:
        return [], 'ok'
    chain = []
    seen = set()
    cursor = str(parent_id)
    while cursor:
        if cursor in seen:
            return None, 'cycle'
        seen.add(cursor)
        row = c.execute(
            'SELECT id, workspace_id, parent_id, deleted, title, rev FROM notes WHERE id=%s',
            (cursor,),
        ).fetchone()
        if (not row or str(row['workspace_id']) != str(wid) or row['deleted']
                or str(row['id']) not in allowed_set):
            return None, 'missing'
        chain.append({'id': str(row['id']), 'title': row['title'], 'rev': int(row['rev'])})
        if len(chain) > 32:
            return None, 'deep'
        cursor = str(row['parent_id']) if row['parent_id'] else None
    chain.reverse()
    return chain, 'ok'


def _require_path_ok(status: str):
    if status == 'missing':
        raise HTTPException(404, 'Note not found or outside permitted scope')
    if status in ('cycle', 'deep'):
        raise HTTPException(409, 'invalid_ancestry')


def _subtree_rows(c, wid: str, note_id: str):
    rows = c.execute(
        """WITH RECURSIVE sub(id, parent_id, path) AS (
             SELECT id, parent_id, ARRAY[id] FROM notes
              WHERE workspace_id=%s AND id=%s
             UNION ALL
             SELECT n.id, n.parent_id, s.path || n.id
               FROM notes n JOIN sub s ON n.parent_id=s.id
              WHERE n.workspace_id=%s AND NOT n.id=ANY(s.path)
           )
           SELECT id, parent_id FROM sub WHERE id<>%s ORDER BY id""",
        (wid, note_id, wid, note_id),
    ).fetchall()
    return [{'id': str(row['id']), 'parent_id': str(row['parent_id']) if row['parent_id'] else None} for row in rows]


def _active_link_ids(c, note_id: str):
    rows = c.execute(
        'SELECT id FROM share_links WHERE note_id=%s AND NOT revoked ORDER BY id',
        (note_id,),
    ).fetchall()
    return [str(row['id']) for row in rows]


def _has_descendants(c, wid: str, note_id: str) -> bool:
    row = c.execute(
        """WITH RECURSIVE sub(id, path) AS (
             SELECT id, ARRAY[id] FROM notes WHERE workspace_id=%s AND id=%s
             UNION ALL
             SELECT n.id, s.path || n.id FROM notes n JOIN sub s ON n.parent_id=s.id
              WHERE n.workspace_id=%s AND NOT n.id=ANY(s.path)
           )
           SELECT 1 AS present FROM sub WHERE id<>%s LIMIT 1""",
        (wid, note_id, wid, note_id),
    ).fetchone()
    return row is not None


def _workspace_info(c, scope) -> dict:
    wid = str(scope.principal.workspace_id)
    row = c.execute('SELECT id, name FROM workspaces WHERE id=%s', (wid,)).fetchone()
    if not row:
        raise HTTPException(404, 'Workspace not found')
    return {'id': str(row['id']), 'name': row['name']}


def _base_preview(kind: str, workspace: dict) -> dict:
    return {
        'kind': kind,
        'workspace': workspace,
        'target_id': '',
        'collection': None,
        'from_path': None,
        'to_path': None,
        'expected_rev': None,
        'mode': None,
        'before': None,
        'after': None,
        'warnings': [],
    }


def _template_snapshot(c, wid, row):
    detail = template_store._detail(c, wid, row)
    collections, _unavailable = template_store._stored_collections(c, wid, str(row["id"]))
    detail["collections"] = collections
    return detail


def _template_snapshot_fields(template_id, rev, fields, collections, *, issues=None):
    return {
        "id": template_id,
        "rev": rev,
        "name": fields["name"],
        "description": fields["description"],
        "title_pattern": fields["title_pattern"],
        "body": fields["body"],
        "icon": fields["icon"],
        "cover": fields["cover"],
        "properties": json.loads(_json_dump(fields["properties"])),
        "collection_ids": list(fields["collection_ids"]),
        "collections": json.loads(_json_dump(collections)),
        "issues": list(issues or []),
    }


def _template_guard_fields(definitions, raw_fields):
    fields = template_rules.validate_fields(raw_fields, definitions)
    return fields


def _template_guard_definitions(definitions, fields):
    snapshot = template_store._definition_snapshot(definitions, fields["properties"].keys())
    return json.loads(_json_dump(snapshot))


def _template_collections(c, wid, fields):
    return template_store._resolve_collections(c, wid, fields["collection_ids"])


def _template_fields_from_agent_args(args, definitions):
    description = "" if args["description"] is None else args["description"]
    title_pattern = "" if args["title_pattern"] is None else args["title_pattern"]
    body = "" if args["body"] is None else args["body"]
    icon = "" if args["icon"] is None else args["icon"]
    cover = "" if args["cover"] is None else args["cover"]
    properties = template_commands.property_cells_to_map(args["properties"], definitions)
    collection_ids = [] if args["collection_ids"] is None else args["collection_ids"]
    return _template_guard_fields(definitions, {
        "name": args["name"],
        "description": description,
        "title_pattern": title_pattern,
        "body": body,
        "icon": icon,
        "cover": cover,
        "properties": properties,
        "collection_ids": collection_ids,
    })


def _template_note_source(c, scope, wid, source_note_id, expected_rev, name, definitions):
    allowed = _local_readable_ids(scope, c)
    if source_note_id not in allowed:
        raise HTTPException(404, "Note not found or outside permitted scope")
    note = c.execute(
        """SELECT id, workspace_id, title, body, icon, cover, rev, deleted
             FROM notes WHERE id=%s AND workspace_id=%s AND NOT deleted""",
        (source_note_id, wid),
    ).fetchone()
    if not note:
        raise HTTPException(404, "Note not found or outside permitted scope")
    if int(note["rev"]) != expected_rev:
        raise HTTPException(409, "proposal_stale")
    np_row = c.execute(
        "SELECT properties, rev FROM note_properties WHERE workspace_id=%s AND note_id=%s",
        (wid, source_note_id),
    ).fetchone()
    props = dict(np_row["properties"]) if np_row and isinstance(np_row["properties"], dict) else {}
    properties_rev = int(np_row["rev"]) if np_row else 0
    try:
        properties = template_rules.validate_property_values(props, definitions)
    except template_rules.NoteTemplateError:
        raise ValueError("Invalid source properties") from None
    memberships = [
        str(r["collection_id"]) for r in c.execute(
            """SELECT DISTINCT r.collection_id FROM collection_items r
                 JOIN collections col ON col.id=r.collection_id AND col.workspace_id=r.workspace_id
                WHERE r.workspace_id=%s AND r.note_id=%s ORDER BY r.collection_id""",
            (wid, source_note_id),
        ).fetchall()
    ]
    raw_cover = note["cover"] or ""
    photo_excluded = bool(raw_cover and not template_rules.cover_rules.is_preset(raw_cover))
    template_cover = raw_cover if (raw_cover == "" or template_rules.cover_rules.is_preset(raw_cover)) else ""
    fields = _template_guard_fields(definitions, {
        "name": name,
        "description": "",
        "title_pattern": template_rules.escape_title_literal(note["title"]),
        "body": note["body"],
        "icon": note["icon"] or "",
        "cover": template_cover,
        "properties": properties,
        "collection_ids": memberships,
    })
    collections = _template_collections(c, wid, fields)
    snapshot = {
        "id": source_note_id,
        "title": note["title"],
        "rev": int(note["rev"]),
        "body": note["body"],
        "icon": note["icon"] or "",
        "cover": raw_cover,
        "properties": json.loads(_json_dump(properties)),
        "properties_rev": properties_rev,
        "collection_ids": memberships,
    }
    warnings = ["workspace_visibility"]
    if photo_excluded:
        warnings.append("excluded_photo")
    return fields, collections, snapshot, properties_rev, memberships, warnings


def prepare_action(c, scope, kind: str, args: dict, new_entity_id) -> dict:
    """Validate one operation and build its canonical preview, guard, and sources."""
    if kind not in PROPOSAL_KINDS:
        raise ValueError('Unknown action')
    scope.member(c)
    if not isinstance(args, dict):
        raise ValueError('Invalid arguments')
    _reject_secret_values(args)
    rules.reject_nul(args)
    scope.can_create(c)
    if kind == 'move_page':
        scope.admin(c)
    wid = str(scope.principal.workspace_id)
    uid = scope.principal.user_id
    workspace = _workspace_info(c, scope)
    if kind in CREATE_KINDS:
        new_entity_id = _canon_uuid(new_entity_id, 'new_entity_id')
    elif new_entity_id is not None:
        raise ValueError('Unexpected new_entity_id')
    allowed = _local_readable_ids(scope, c)

    if kind == 'create_page':
        _exact_keys(args, ('parent_id', 'title', 'body', 'icon'))
        parent_id = _optional_uuid(args['parent_id'], 'parent_id')
        title = args['title']
        if not isinstance(title, str):
            raise ValueError('Invalid title')
        _reject_label_chars(title)
        title = title_ok(title)
        body = _check_content(args['body'], maximum=4096, label='body')
        icon = args['icon']
        if icon is not None:
            icon = _check_label(icon, minimum=0, maximum=16, label='icon')
        else:
            icon = ''
        if parent_id is not None:
            if parent_id not in allowed:
                raise HTTPException(404, 'Note not found or outside permitted scope')
            scope.require(parent_id, 'write', c)
            parent_row = c.execute(
                'SELECT id FROM notes WHERE id=%s AND workspace_id=%s AND NOT deleted',
                (parent_id, wid),
            ).fetchone()
            if not parent_row:
                raise HTTPException(404, 'Note not found or outside permitted scope')
        _validate_title_body = store._validate_note_input(title, body)
        title = _validate_title_body
        chain, status = _ancestor_chain(c, wid, parent_id, allowed)
        _require_path_ok(status)
        sources = {entry['id'] for entry in (chain or [])}
        preview = _base_preview(kind, workspace)
        preview.update({
            'target_id': new_entity_id,
            'to_path': chain or [],
            'after': {
                'title': title,
                'icon': icon,
                'rev': 1,
                'parent_id': parent_id,
                'body': body,
                'byte_count': len(body.encode('utf-8')),
            },
            'warnings': ['inherits_access'],
        })
        guard = {
            'target_id': new_entity_id,
            'parent_id': parent_id,
            'title': title,
            'body': body,
            'icon': icon,
        }
        return {'preview': preview, 'guard': guard, 'source_ids': sorted(sources)}

    if kind == 'update_page':
        _exact_keys(args, ('note_id', 'expected_rev', 'mode', 'title', 'body', 'find'))
        note_id = _canon_uuid(args['note_id'], 'note_id')
        expected_rev = _strict_int(args['expected_rev'], minimum=1, maximum=MAX_SAFE_INT, label='expected_rev')
        mode = args['mode']
        if mode not in ('append', 'replace', 'patch'):
            raise ValueError('Invalid mode')
        title_arg = args['title']
        if title_arg is not None:
            if not isinstance(title_arg, str):
                raise ValueError('Invalid title')
            _reject_label_chars(title_arg)
            title_arg = title_ok(title_arg)
        body_arg = _check_content(args['body'], maximum=4096, label='body')
        find = args['find']
        if mode == 'patch':
            if not isinstance(find, str) or not 1 <= len(find) <= 4096:
                raise ValueError('Invalid find')
            _check_content(find, maximum=4096, label='find')
        elif find is not None:
            raise ValueError('find must be null for this mode')
        if note_id not in allowed:
            raise HTTPException(404, 'Note not found or outside permitted scope')
        scope.require(note_id, 'write', c)
        row = c.execute(
            """SELECT id, workspace_id, title, body, rev, icon, cover, parent_id, deleted
               FROM notes WHERE id=%s AND workspace_id=%s AND NOT deleted""",
            (note_id, wid),
        ).fetchone()
        if not row:
            raise HTTPException(404, 'Note not found or outside permitted scope')
        if c.execute('SELECT 1 FROM collaboration_documents WHERE note_id=%s', (note_id,)).fetchone():
            raise HTTPException(409, 'collaboration_required')
        if int(row['rev']) != expected_rev:
            raise HTTPException(409, 'proposal_stale')
        old_title = row['title']
        old_body = row['body']
        old_icon = row['icon'] or ''
        new_title = title_arg if title_arg is not None else old_title
        if mode == 'append':
            new_body = old_body + body_arg
        elif mode == 'replace':
            new_body = body_arg
        else:
            first = old_body.find(find)
            if first < 0:
                raise ValueError('Patch target not found')
            if old_body.find(find, first + 1) >= 0:
                raise ValueError('Ambiguous patch target')
            new_body = old_body[:first] + body_arg + old_body[first + len(find):]
        if new_title == old_title and new_body == old_body:
            raise ValueError('No-op update')
        new_title = store._validate_note_input(new_title, new_body)
        chain, status = _ancestor_chain(c, wid, str(row['parent_id']) if row['parent_id'] else None, allowed)
        _require_path_ok(status)
        sources = {entry['id'] for entry in (chain or [])}
        sources.add(note_id)
        preview = _base_preview(kind, workspace)
        warnings = []
        if new_body == '' and old_body != '':
            warnings.append('clears_body')
        preview.update({
            'target_id': note_id,
            'from_path': chain or [],
            'expected_rev': expected_rev,
            'mode': mode,
            'before': {
                'title': old_title,
                'icon': old_icon,
                'rev': expected_rev,
                'parent_id': str(row['parent_id']) if row['parent_id'] else None,
                'body': old_body,
                'byte_count': len(old_body.encode('utf-8')),
            },
            'after': {
                'title': new_title,
                'icon': old_icon,
                'rev': expected_rev + 1,
                'parent_id': str(row['parent_id']) if row['parent_id'] else None,
                'body': new_body,
                'byte_count': len(new_body.encode('utf-8')),
                'mode': mode,
            },
            'warnings': warnings,
        })
        guard = {
            'note_id': note_id,
            'expected_rev': expected_rev,
            'old_title': old_title,
            'old_body': old_body,
            'old_icon': old_icon,
            'old_cover': row['cover'] or '',
            'old_parent_id': str(row['parent_id']) if row['parent_id'] else None,
            'new_title': new_title,
            'new_body': new_body,
            'mode': mode,
            'find': find,
        }
        return {'preview': preview, 'guard': guard, 'source_ids': sorted(sources)}

    if kind == 'move_page':
        _exact_keys(args, ('note_id', 'expected_rev', 'parent_id'))
        note_id = _canon_uuid(args['note_id'], 'note_id')
        expected_rev = _strict_int(args['expected_rev'], minimum=1, maximum=MAX_SAFE_INT, label='expected_rev')
        parent_id = _optional_uuid(args['parent_id'], 'parent_id')
        if note_id not in allowed:
            raise HTTPException(404, 'Note not found or outside permitted scope')
        scope.require(note_id, 'write', c)
        row = c.execute(
            """SELECT id, workspace_id, title, icon, rev, parent_id, deleted
               FROM notes WHERE id=%s AND workspace_id=%s AND NOT deleted""",
            (note_id, wid),
        ).fetchone()
        if not row:
            raise HTTPException(404, 'Note not found or outside permitted scope')
        if int(row['rev']) != expected_rev:
            raise HTTPException(409, 'proposal_stale')
        old_parent_id = str(row['parent_id']) if row['parent_id'] else None
        if parent_id is not None:
            if parent_id == note_id:
                raise HTTPException(409, 'invalid_ancestry')
            if parent_id not in allowed:
                raise HTTPException(404, 'Note not found or outside permitted scope')
            scope.require(parent_id, 'write', c)
            parent_row = c.execute(
                'SELECT id FROM notes WHERE id=%s AND workspace_id=%s AND NOT deleted',
                (parent_id, wid),
            ).fetchone()
            if not parent_row:
                raise HTTPException(404, 'Note not found or outside permitted scope')
        if old_parent_id == parent_id:
            raise ValueError('Page is already at that parent')
        old_path, status = _ancestor_chain(c, wid, old_parent_id, allowed)
        _require_path_ok(status)
        new_path, status = _ancestor_chain(c, wid, parent_id, allowed)
        _require_path_ok(status)
        if any(entry['id'] == note_id for entry in (new_path or [])):
            raise HTTPException(409, 'invalid_ancestry')
        subtree = _subtree_rows(c, wid, note_id)
        if len(subtree) > MAX_DESCENDANTS:
            raise ValueError('Subtree is too large')
        subtree_digest = _sha256_json([wid, note_id, subtree])
        descendants = len(subtree)
        sources = {entry['id'] for entry in (old_path or [])}
        sources.update(entry['id'] for entry in (new_path or []))
        sources.add(note_id)
        preview = _base_preview(kind, workspace)
        preview.update({
            'target_id': note_id,
            'from_path': old_path or [],
            'to_path': new_path or [],
            'expected_rev': expected_rev,
            'before': {
                'title': row['title'],
                'icon': row['icon'] or '',
                'rev': expected_rev,
                'parent_id': old_parent_id,
                'descendant_count': descendants,
            },
            'after': {
                'title': row['title'],
                'icon': row['icon'] or '',
                'rev': expected_rev,
                'parent_id': parent_id,
                'descendant_count': descendants,
            },
            'warnings': ['changes_subtree_access'],
        })
        guard = {
            'note_id': note_id,
            'expected_rev': expected_rev,
            'old_parent_id': old_parent_id,
            'new_parent_id': parent_id,
            'descendant_count': descendants,
            'subtree_digest': subtree_digest,
        }
        return {'preview': preview, 'guard': guard, 'source_ids': sorted(sources)}

    if kind == 'trash_page':
        _exact_keys(args, ('note_id', 'expected_rev'))
        note_id = _canon_uuid(args['note_id'], 'note_id')
        expected_rev = _strict_int(args['expected_rev'], minimum=1, maximum=MAX_SAFE_INT, label='expected_rev')
        if note_id not in allowed:
            raise HTTPException(404, 'Note not found or outside permitted scope')
        scope.require(note_id, 'write', c)
        row = c.execute(
            """SELECT id, workspace_id, title, body, rev, icon, parent_id, deleted
               FROM notes WHERE id=%s AND workspace_id=%s AND NOT deleted""",
            (note_id, wid),
        ).fetchone()
        if not row:
            raise HTTPException(404, 'Note not found or outside permitted scope')
        if c.execute('SELECT 1 FROM collaboration_documents WHERE note_id=%s', (note_id,)).fetchone():
            raise HTTPException(409, 'collaboration_required')
        if int(row['rev']) != expected_rev:
            raise HTTPException(409, 'proposal_stale')
        old_parent_id = str(row['parent_id']) if row['parent_id'] else None
        chain, status = _ancestor_chain(c, wid, old_parent_id, allowed)
        _require_path_ok(status)
        link_ids = _active_link_ids(c, note_id)
        has_desc = _has_descendants(c, wid, note_id)
        sources = {entry['id'] for entry in (chain or [])}
        sources.add(note_id)
        warnings = []
        if has_desc:
            warnings.append('changes_subtree_access')
        if link_ids:
            warnings.append('revokes_page_links')
        preview = _base_preview(kind, workspace)
        preview.update({
            'target_id': note_id,
            'from_path': chain or [],
            'expected_rev': expected_rev,
            'before': {
                'title': row['title'],
                'icon': row['icon'] or '',
                'rev': expected_rev,
                'parent_id': old_parent_id,
                'deleted': False,
            },
            'after': {
                'title': row['title'],
                'icon': row['icon'] or '',
                'rev': expected_rev + 1,
                'parent_id': old_parent_id,
                'deleted': True,
            },
            'warnings': warnings,
        })
        guard = {
            'note_id': note_id,
            'expected_rev': expected_rev,
            'title': row['title'],
            'body': row['body'],
            'parent_id': old_parent_id,
            'link_ids': link_ids,
            'link_digest': _sha256_json(link_ids),
            'has_descendants': has_desc,
        }
        return {'preview': preview, 'guard': guard, 'source_ids': sorted(sources)}

    if kind == 'create_collection':
        _exact_keys(args, ('name', 'description', 'icon', 'default_view_kind', 'properties'))
        name = _check_label(args['name'], minimum=1, maximum=100, label='name').strip()
        if not 1 <= len(name) <= 100:
            raise ValueError('Invalid name')
        desc_arg = args['description']
        if desc_arg is None:
            description = ''
        else:
            description = _check_multiline_label(desc_arg, minimum=0, maximum=300, label='description').strip()
            if len(description) > 300:
                raise ValueError('Invalid description')
        icon_arg = args['icon']
        if icon_arg is None:
            icon = 'i:table'
        else:
            icon = _check_label(icon_arg, minimum=0, maximum=16, label='icon')
        default_view_kind = args['default_view_kind']
        if not isinstance(default_view_kind, str) or default_view_kind not in rules.VIEW_TYPES:
            raise ValueError('Invalid default_view_kind')
        properties = _normalize_properties_list(args['properties'])
        property_store.validate_catalog_option_order_color(c, wid, properties)
        property_store.property_definition_compat(c, wid, properties)
        for prop in properties:
            if not property_store.definition_exists(c, wid, prop['id']):
                property_store.assert_fresh_property_allowed(c, wid, prop['id'])
        preview = _base_preview(kind, workspace)
        preview.update({
            'target_id': new_entity_id,
            'collection': {'id': new_entity_id, 'name': name},
            'after': {
                'name': name,
                'description': description,
                'icon': icon,
                'default_view_kind': default_view_kind,
                'properties': json.loads(_json_dump(properties)),
            },
        })
        guard = {
            'new_collection_id': new_entity_id,
            'name': name,
            'description': description,
            'icon': icon,
            'default_view_kind': default_view_kind,
            'properties': properties,
        }
        return {'preview': preview, 'guard': guard, 'source_ids': []}

    if kind == 'add_collection_property':
        _exact_keys(args, ('collection_id', 'expected_schema', 'property'))
        collection_id = _canon_uuid(args['collection_id'], 'collection_id')
        expected_schema = args['expected_schema']
        if not isinstance(expected_schema, str) or not STAMP_RE.fullmatch(expected_schema):
            raise ValueError('Invalid expected_schema')
        prop = _normalize_property(args['property'])
        drow = c.execute(
            '''SELECT * FROM collections WHERE id=%s AND workspace_id=%s''',
            (collection_id, wid),
        ).fetchone()
        if not drow:
            raise HTTPException(404, 'Collection not found')
        old_props = drow['properties'] if isinstance(drow['properties'], list) else []
        display_props = property_store.canonical_properties(c, wid, old_props)
        stamp = _schema_stamp(drow, display_props)
        if not hmac.compare_digest(stamp, expected_schema):
            raise HTTPException(409, 'proposal_stale')
        if len(old_props) >= MAX_PROPERTIES:
            raise ValueError('Collection already has the maximum number of properties')
        if any(isinstance(item, dict) and item.get('id') == prop['id'] for item in old_props):
            raise ValueError('Duplicate property id')
        property_store.assert_fresh_property_allowed(c, wid, prop['id'], collection_id=collection_id)
        new_props = list(old_props) + [prop]
        property_store.property_definition_compat(c, wid, new_props)
        preview = _base_preview(kind, workspace)
        preview.update({
            'target_id': collection_id,
            'collection': {'id': collection_id, 'name': drow['name']},
            'before': _collection_snapshot(drow),
            'after': _collection_snapshot({**dict(drow), 'properties': new_props}),
        })
        guard = {
            'collection_id': collection_id,
            'collection_rev': int(drow['rev']),
            'content_rev': int(drow['content_rev']),
            'schema_stamp': stamp,
            'old_properties': old_props,
            'new_properties': new_props,
            'property': prop,
        }
        return {'preview': preview, 'guard': guard, 'source_ids': []}

    if kind == 'create_collection_item':
        required_keys = {'collection_id', 'expected_schema', 'title', 'icon', 'cover', 'values'}
        extra = set(args.keys()) - required_keys - {'create_document'}
        if extra or not required_keys.issubset(set(args.keys())):
            raise ValueError('Invalid arguments')
        create_document = args.get('create_document', True)
        if type(create_document) is not bool:
            raise ValueError('create_document must be a boolean')
        collection_id = _canon_uuid(args['collection_id'], 'collection_id')
        expected_schema = args['expected_schema']
        if not isinstance(expected_schema, str) or not STAMP_RE.fullmatch(expected_schema):
            raise ValueError('Invalid expected_schema')
        title = title_ok(args['title'])
        raw_icon = '' if args['icon'] is None else rules.strict_icon(args['icon'])
        raw_cover = '' if args['cover'] is None else rules.strict_cover(args['cover'])
        if create_document:
            icon = rules.normalize_note_icon(raw_icon)
            cover = rules.normalize_note_cover(raw_cover)
        else:
            icon = raw_icon
            cover = raw_cover
        cover = _agent_cover_copyable(c, scope, wid, cover)
        drow = c.execute(
            '''SELECT * FROM collections WHERE id=%s AND workspace_id=%s''',
            (collection_id, wid),
        ).fetchone()
        if not drow:
            raise HTTPException(404, 'Collection not found')
        props = property_store.canonical_properties(
            c, wid, drow['properties'] if isinstance(drow['properties'], list) else [])
        stamp = _schema_stamp(drow, props)
        if not hmac.compare_digest(stamp, expected_schema):
            raise HTTPException(409, 'proposal_stale')
        values = _merge_item_cells(props, args['values'], create=True)
        pos_row = c.execute(
            '''SELECT COALESCE(MAX(position), -1) + 1 AS next_pos FROM collection_items
               WHERE collection_id=%s AND workspace_id=%s''',
            (collection_id, wid),
        ).fetchone()
        position = int(pos_row['next_pos'])
        visible = _local_readable_ids(scope, c)
        visible_position = _visible_item_count(c, collection_id, wid, visible)
        note_id = _item_document_id(new_entity_id) if create_document else None
        if note_id == new_entity_id:
            raise ValueError('Invalid item document identity')
        summary_body = None
        if create_document:
            summary_body = rules.summary_body(
                drow['name'], rules.visible_values(values, props), props,
            )
        new_item = {
            'id': new_entity_id,
            'title': title,
            'icon': icon,
            'cover': cover,
            'values': values,
            'position': position,
            'visible_position': visible_position,
        }
        preview = _base_preview(kind, workspace)
        preview.update({
            'target_id': new_entity_id,
            'collection': {'id': collection_id, 'name': drow['name']},
            'after': _item_snapshot(new_item, props),
            'warnings': ['creates_linked_document'] if create_document else [],
        })
        guard = {
            'collection_id': collection_id,
            'collection_rev': int(drow['rev']),
            'content_rev': int(drow['content_rev']),
            'schema_stamp': stamp,
            'item_id': new_entity_id,
            'create_document': create_document,
            'note_id': note_id,
            'summary_body': summary_body,
            'title': title,
            'icon': icon,
            'cover': cover,
            'values': values,
            'position': position,
        }
        plan = {'preview': preview, 'guard': guard, 'source_ids': []}
        if create_document:
            plan['upload'] = {'target_id': note_id, 'rev': 1, 'body': summary_body}
        return plan

    if kind == 'update_collection_item':
        _exact_keys(args, (
            'collection_id', 'expected_schema', 'item_id', 'expected_item',
            'title', 'icon', 'cover', 'values',
        ))
        collection_id = _canon_uuid(args['collection_id'], 'collection_id')
        item_id = _canon_uuid(args['item_id'], 'item_id')
        expected_schema = args['expected_schema']
        expected_item = args['expected_item']
        if not isinstance(expected_schema, str) or not STAMP_RE.fullmatch(expected_schema):
            raise ValueError('Invalid expected_schema')
        if not isinstance(expected_item, str) or not STAMP_RE.fullmatch(expected_item):
            raise ValueError('Invalid expected_item')
        drow = c.execute(
            '''SELECT * FROM collections WHERE id=%s AND workspace_id=%s''',
            (collection_id, wid),
        ).fetchone()
        if not drow:
            raise HTTPException(404, 'Collection not found')
        props = property_store.canonical_properties(
            c, wid, drow['properties'] if isinstance(drow['properties'], list) else [])
        stamp = _schema_stamp(drow, props)
        if not hmac.compare_digest(stamp, expected_schema):
            raise HTTPException(409, 'proposal_stale')
        readable = _local_readable_ids(scope, c)
        eff = collection_store.load_effective_item(c, wid, collection_id, item_id, readable)
        if not eff:
            raise HTTPException(404, 'Item not found')
        current_item_stamp = _item_stamp(eff, props)
        if not hmac.compare_digest(current_item_stamp, expected_item):
            raise HTTPException(409, 'proposal_stale')
        linked_nid = str(eff['note_id']) if eff.get('note_id') else None
        lnote = None
        if linked_nid:
            lnote = c.execute(
                '''SELECT id, title, body, icon, cover, rev FROM notes
                   WHERE id=%s AND workspace_id=%s AND NOT deleted''',
                (linked_nid, wid),
            ).fetchone()
            if not lnote:
                raise HTTPException(404, 'Item not found')
        visible_old = rules.visible_values(
            eff['values'] if isinstance(eff['values'], dict) else {}, props,
        )
        edits = args['title'] is not None or args['icon'] is not None or args['cover'] is not None or bool(args['values'])
        if linked_nid and edits:
            scope.require(linked_nid, 'write', c)
        before_snapshot = _item_snapshot({**dict(eff), 'values': eff['values']}, props)
        old_title = eff['title']
        old_icon = eff['icon'] or ''
        old_cover = eff['cover'] or ''
        if args['title'] is None:
            title = old_title
        elif linked_nid:
            title = title_ok(args['title'])
        else:
            title = _check_label(args['title'], minimum=1, maximum=200, label='title').strip()
            if not 1 <= len(title) <= 200:
                raise ValueError('Invalid title')
        if args['icon'] is None:
            icon = old_icon
        elif linked_nid:
            icon = rules.normalize_note_icon(args['icon'])
        else:
            icon = _check_label(args['icon'], minimum=0, maximum=16, label='icon')
        if args['cover'] is None:
            cover = old_cover
        else:
            cover = rules.strict_cover(args['cover'])
            cover = _agent_cover_copyable(c, scope, wid, cover)
        physical_old = eff['values'] if isinstance(eff.get('values'), dict) else {}
        value_changes = {}
        if linked_nid:
            new_values = _merge_item_cells(props, args['values'], create=False, old_values=visible_old)
        else:
            merged_physical = _merge_item_cells(props, args['values'], create=False, old_values=physical_old)
            new_values = rules.visible_values(merged_physical, props)
            for cell in args['values']:
                pid = cell['property_id']
                value_changes[pid] = merged_physical.get(pid) if pid in merged_physical else None
        title_changed = bool(linked_nid and title != lnote['title'])
        icon_changed = bool(linked_nid and icon != (lnote['icon'] or ''))
        cover_changed = bool(linked_nid and cover != (lnote['cover'] or ''))
        values_changed = _canonical_json(new_values) != _canonical_json(visible_old)
        if (title == old_title and icon == old_icon and cover == old_cover
                and _canonical_json(new_values) == _canonical_json(visible_old)):
            raise ValueError('No-op update')
        if title_changed and c.execute(
            'SELECT 1 FROM collaboration_documents WHERE note_id=%s', (linked_nid,),
        ).fetchone():
            raise HTTPException(409, 'collaboration_required')
        note_changes = {}
        if linked_nid and values_changed:
            note_changes = commands.attempted_note_changes(visible_old, new_values, props)
        new_item = {
            'id': item_id,
            'title': title,
            'icon': icon,
            'cover': cover,
            'values': new_values,
            'position': int(eff['position']),
            'visible_position': int(eff['visible_position']) if eff.get('visible_position') is not None else None,
        }
        warnings = []
        if linked_nid and (title_changed or icon_changed or cover_changed or values_changed):
            warnings.append('updates_linked_document')
        preview = _base_preview(kind, workspace)
        preview.update({
            'target_id': item_id,
            'collection': {'id': collection_id, 'name': drow['name']},
            'before': before_snapshot,
            'after': _item_snapshot(new_item, props),
            'warnings': warnings,
        })
        guard = {
            'collection_id': collection_id,
            'schema_stamp': stamp,
            'item_stamp': current_item_stamp,
            'item_id': item_id,
            'collection_rev': int(drow['rev']),
            'content_rev': int(drow['content_rev']),
            'item_rev': int(eff['rev']),
            'old_title': old_title,
            'old_icon': old_icon,
            'old_cover': old_cover,
            'old_values': visible_old,
            'old_position': int(eff['position']),
            'old_note_id': linked_nid,
            'linked_note_rev': int(lnote['rev']) if lnote else None,
            'linked_body_sha256': (
                hashlib.sha256(lnote['body'].encode('utf-8')).hexdigest() if lnote else None
            ),
            'title': title,
            'icon': icon,
            'cover': cover,
            'values': new_values,
            'value_changes': value_changes,
            'note_changes': note_changes,
            'title_changed': title_changed,
            'icon_changed': icon_changed,
            'cover_changed': cover_changed,
            'values_changed': values_changed,
        }
        sources = {linked_nid} if linked_nid else set()
        plan = {'preview': preview, 'guard': guard, 'source_ids': sorted(sources)}
        if linked_nid and title_changed:
            plan['upload'] = {
                'target_id': linked_nid,
                'rev': int(lnote['rev']) + 1,
                'body': lnote['body'],
            }
        return plan

    if kind == 'delete_collection_item':
        _exact_keys(args, ('collection_id', 'expected_schema', 'item_id', 'expected_item'))
        collection_id = _canon_uuid(args['collection_id'], 'collection_id')
        item_id = _canon_uuid(args['item_id'], 'item_id')
        expected_schema = args['expected_schema']
        expected_item = args['expected_item']
        if not isinstance(expected_schema, str) or not STAMP_RE.fullmatch(expected_schema):
            raise ValueError('Invalid expected_schema')
        if not isinstance(expected_item, str) or not STAMP_RE.fullmatch(expected_item):
            raise ValueError('Invalid expected_item')
        drow = c.execute(
            '''SELECT * FROM collections WHERE id=%s AND workspace_id=%s''',
            (collection_id, wid),
        ).fetchone()
        if not drow:
            raise HTTPException(404, 'Collection not found')
        props = property_store.canonical_properties(
            c, wid, drow['properties'] if isinstance(drow['properties'], list) else [])
        stamp = _schema_stamp(drow, props)
        if not hmac.compare_digest(stamp, expected_schema):
            raise HTTPException(409, 'proposal_stale')
        readable = _local_readable_ids(scope, c)
        eff = collection_store.load_effective_item(c, wid, collection_id, item_id, readable)
        if not eff:
            raise HTTPException(404, 'Item not found')
        current_item_stamp = _item_stamp(eff, props)
        if not hmac.compare_digest(current_item_stamp, expected_item):
            raise HTTPException(409, 'proposal_stale')
        linked_nid = str(eff['note_id']) if eff.get('note_id') else None
        before_snapshot = _item_snapshot({**dict(eff), 'values': eff['values']}, props)
        warnings = ['removes_from_collection']
        if linked_nid:
            warnings.append('linked_document_unchanged')
        else:
            warnings.append('permanent_item_delete')
        preview = _base_preview(kind, workspace)
        preview.update({
            'target_id': item_id,
            'collection': {'id': collection_id, 'name': drow['name']},
            'before': before_snapshot,
            'after': None,
            'warnings': warnings,
        })
        visible_values = rules.visible_values(
            eff['values'] if isinstance(eff['values'], dict) else {}, props,
        )
        guard = {
            'collection_id': collection_id,
            'schema_stamp': stamp,
            'item_stamp': current_item_stamp,
            'item_id': item_id,
            'collection_rev': int(drow['rev']),
            'content_rev': int(drow['content_rev']),
            'item_rev': int(eff['rev']),
            'old_title': eff['title'],
            'old_icon': eff['icon'] or '',
            'old_cover': eff['cover'] or '',
            'old_values': visible_values,
            'old_position': int(eff['position']),
            'old_note_id': linked_nid,
        }
        sources = {linked_nid} if linked_nid else set()
        return {'preview': preview, 'guard': guard, 'source_ids': sorted(sources)}

    if kind == 'create_note_template':
        _exact_keys(args, (
            'name', 'description', 'title_pattern', 'body', 'icon', 'cover',
            'properties', 'collection_ids', 'source_template_id',
            'source_note_id', 'expected_rev',
        ))
        if any(key.startswith('_') for key in args):
            raise ValueError('Invalid arguments')
        definitions = template_store.load_definitions(c, wid)
        name = template_rules.validate_name(args['name'])
        source_template_id = _optional_uuid(args['source_template_id'], 'source_template_id')
        source_note_id = _optional_uuid(args['source_note_id'], 'source_note_id')
        if source_template_id is not None and source_note_id is not None:
            raise ValueError('Only one source may be supplied')
        expected_rev = args['expected_rev']
        content_keys = ('description', 'title_pattern', 'body', 'icon', 'cover',
                        'properties', 'collection_ids')
        if source_template_id is not None or source_note_id is not None:
            if type(expected_rev) is not int or expected_rev < 1 or expected_rev > MAX_SAFE_INT:
                raise ValueError('Invalid expected_rev')
            if any(args[key] is not None for key in content_keys):
                raise ValueError('Content fields must be null when copying a source')
        else:
            if expected_rev is not None:
                raise ValueError('expected_rev must be null without a source')
            if any(args[key] is None for key in ('name',)):
                raise ValueError('Invalid name')

        preview = _base_preview(kind, workspace)
        if source_template_id is not None:
            row = c.execute(
                'SELECT * FROM note_templates WHERE workspace_id=%s AND id=%s',
                (wid, source_template_id),
            ).fetchone()
            if not row:
                raise HTTPException(404, 'template_not_found')
            if int(row['rev']) != expected_rev:
                raise HTTPException(409, 'proposal_stale')
            stored_props = row['properties'] if isinstance(row['properties'], dict) else {}
            if not template_rules.property_values_valid(stored_props, definitions):
                raise HTTPException(409, 'template_dependencies_changed')
            collections, unavailable = template_store._stored_collections(c, wid, source_template_id)
            if unavailable:
                raise HTTPException(409, 'template_dependencies_changed')
            fields = _template_guard_fields(definitions, {
                **template_store._row_fields(row),
                'name': name,
                'collection_ids': [item['id'] for item in collections],
            })
            before = _template_snapshot(c, wid, row)
            after = _template_snapshot_fields(
                new_entity_id, 1, fields, collections, issues=[],
            )
            preview.update({
                'target_id': new_entity_id,
                'before': before,
                'after': after,
                'warnings': ['workspace_visibility'],
            })
            guard = {
                'write_operation': 'duplicate',
                'template_id': new_entity_id,
                'source_template_id': source_template_id,
                'source_rev': expected_rev,
                'name': name,
                'source_snapshot': before,
                'fields': json.loads(_json_dump(fields)),
                'collections': json.loads(_json_dump(collections)),
                'definitions': _template_guard_definitions(definitions, fields),
            }
            return {'preview': preview, 'guard': guard, 'source_ids': []}

        if source_note_id is not None:
            fields, collections, source_snapshot, properties_rev, memberships, warnings = (
                _template_note_source(c, scope, wid, source_note_id, expected_rev, name, definitions)
            )
            after = _template_snapshot_fields(new_entity_id, 1, fields, collections, issues=[])
            preview.update({
                'target_id': new_entity_id,
                'before': source_snapshot,
                'after': after,
                'warnings': warnings,
            })
            guard = {
                'write_operation': 'create',
                'template_id': new_entity_id,
                'source_note_id': source_note_id,
                'source_rev': expected_rev,
                'source_properties_rev': properties_rev,
                'source_memberships': memberships,
                'source_snapshot': source_snapshot,
                'fields': json.loads(_json_dump(fields)),
                'collections': json.loads(_json_dump(collections)),
                'definitions': _template_guard_definitions(definitions, fields),
            }
            return {'preview': preview, 'guard': guard, 'source_ids': [source_note_id]}

        fields = _template_fields_from_agent_args(args, definitions)
        collections = _template_collections(c, wid, fields)
        after = _template_snapshot_fields(new_entity_id, 1, fields, collections, issues=[])
        preview.update({
            'target_id': new_entity_id,
            'before': None,
            'after': after,
            'warnings': ['workspace_visibility'],
        })
        guard = {
            'write_operation': 'create',
            'template_id': new_entity_id,
            'fields': json.loads(_json_dump(fields)),
            'collections': json.loads(_json_dump(collections)),
            'definitions': _template_guard_definitions(definitions, fields),
        }
        return {'preview': preview, 'guard': guard, 'source_ids': []}

    if kind == 'update_note_template':
        _exact_keys(args, (
            'template_id', 'expected_rev', 'name', 'description', 'title_pattern',
            'body', 'icon', 'cover', 'properties', 'collection_ids',
        ))
        if any(key.startswith('_') for key in args):
            raise ValueError('Invalid arguments')
        template_id = _canon_uuid(args['template_id'], 'template_id')
        expected_rev = _strict_int(args['expected_rev'], minimum=1, maximum=MAX_SAFE_INT, label='expected_rev')
        row = c.execute(
            'SELECT * FROM note_templates WHERE workspace_id=%s AND id=%s',
            (wid, template_id),
        ).fetchone()
        if not row:
            raise HTTPException(404, 'template_not_found')
        if int(row['rev']) != expected_rev:
            raise HTTPException(409, 'proposal_stale')
        _cols, unavailable = template_store._stored_collections(c, wid, template_id)
        if unavailable:
            raise HTTPException(409, 'template_dependencies_changed')
        definitions = template_store.load_definitions(c, wid)
        fields = _template_fields_from_agent_args(args, definitions)
        collections = _template_collections(c, wid, fields)
        before = _template_snapshot(c, wid, row)
        after = _template_snapshot_fields(
            template_id, expected_rev + 1, fields, collections, issues=[],
        )
        preview = _base_preview(kind, workspace)
        preview.update({
            'target_id': template_id,
            'before': before,
            'after': after,
            'expected_rev': expected_rev,
            'warnings': ['workspace_visibility', 'existing_pages_unchanged'],
        })
        guard = {
            'write_operation': 'update',
            'template_id': template_id,
            'expected_rev': expected_rev,
            'before': before,
            'fields': json.loads(_json_dump(fields)),
            'collections': json.loads(_json_dump(collections)),
            'definitions': _template_guard_definitions(definitions, fields),
        }
        return {'preview': preview, 'guard': guard, 'source_ids': []}

    if kind == 'delete_note_template':
        _exact_keys(args, ('template_id', 'expected_rev'))
        if any(key.startswith('_') for key in args):
            raise ValueError('Invalid arguments')
        template_id = _canon_uuid(args['template_id'], 'template_id')
        expected_rev = _strict_int(args['expected_rev'], minimum=1, maximum=MAX_SAFE_INT, label='expected_rev')
        row = c.execute(
            'SELECT * FROM note_templates WHERE workspace_id=%s AND id=%s',
            (wid, template_id),
        ).fetchone()
        if not row:
            raise HTTPException(404, 'template_not_found')
        if int(row['rev']) != expected_rev:
            raise HTTPException(409, 'proposal_stale')
        before = _template_snapshot(c, wid, row)
        preview = _base_preview(kind, workspace)
        preview.update({
            'target_id': template_id,
            'before': before,
            'after': None,
            'expected_rev': expected_rev,
            'warnings': ['permanent_template_delete', 'existing_pages_unchanged'],
        })
        guard = {
            'write_operation': 'delete',
            'template_id': template_id,
            'expected_rev': expected_rev,
            'before': before,
        }
        return {'preview': preview, 'guard': guard, 'source_ids': []}

    if kind == 'create_page_from_template':
        _exact_keys(args, (
            'template_id', 'expected_rev', 'parent_id', 'title', 'timezone',
            RENDER_INSTANT_KEY,
        ))
        if any(key.startswith('_') and key != RENDER_INSTANT_KEY for key in args):
            raise ValueError('Invalid arguments')
        instant_text = args.get(RENDER_INSTANT_KEY)
        if not isinstance(instant_text, str):
            raise ValueError('Missing render instant')
        instant = _parse_iso_z(instant_text)
        template_id = _canon_uuid(args['template_id'], 'template_id')
        expected_rev = _strict_int(args['expected_rev'], minimum=1, maximum=MAX_SAFE_INT, label='expected_rev')
        parent_id = _optional_uuid(args['parent_id'], 'parent_id')
        title_arg = args['title']
        title = '' if title_arg is None else template_rules.validate_title_input(title_arg)
        timezone_arg = args['timezone']
        if timezone_arg is None:
            timezone_name = template_rules.DEFAULT_TIMEZONE
        else:
            timezone_name = template_rules.validate_timezone(timezone_arg)
        command = {
            'template_id': template_id,
            'expected_rev': expected_rev,
            'parent_id': parent_id,
            'title': title,
            'timezone': timezone_name,
            'request_id': None,
            'fingerprint': None,
            'note_id': new_entity_id,
        }
        try:
            template_plan = template_store.plan_apply(c, scope, command, instant, lock=False)
        except HTTPException as exc:
            if exc.status_code == 422 and exc.detail == 'template_title_invalid':
                raise ValueError('Invalid title') from None
            raise
        if not isinstance(template_plan, dict) or template_plan.get('replay') is not None:
            raise HTTPException(409, 'proposal_stale')
        template_fields = template_plan['template_fields']
        template_before = _template_snapshot_fields(
            template_id,
            template_plan['template_rev'],
            {
                'name': template_fields['name'],
                'description': template_fields['description'],
                'title_pattern': template_fields['title_pattern'],
                'body': template_fields['body'],
                'icon': template_fields['icon'],
                'cover': template_fields['cover'],
                'properties': template_fields['properties'],
                'collection_ids': template_fields['collection_ids'],
            },
            template_plan['collections'],
            issues=[],
        )
        page_after = {
            'title': template_plan['rendered_title'],
            'icon': template_plan['icon'],
            'cover': template_plan['cover'],
            'rev': 1,
            'parent_id': template_plan['parent_id'],
            'body': template_plan['body'],
            'byte_count': len(template_plan['body'].encode('utf-8')),
            'properties': json.loads(_json_dump(template_plan['properties'])),
            'collection_ids': [item['id'] for item in template_plan['collections']],
            'template_id': template_id,
            'template_rev': template_plan['template_rev'],
        }
        preview = _base_preview(kind, workspace)
        preview.update({
            'target_id': template_plan['note_id'],
            'template': template_before,
            'collections': template_plan['collections'],
            'to_path': template_plan['parent_path'],
            'expected_rev': template_plan['template_rev'],
            'before': template_before,
            'after': page_after,
            'warnings': ['inherits_access'],
        })
        guard = {
            'note_id': template_plan['note_id'],
            'template_id': template_id,
            'template_rev': template_plan['template_rev'],
            'template_fields': json.loads(_json_dump(template_fields)),
            'definitions': json.loads(_json_dump(template_plan['definitions'])),
            'collections': json.loads(_json_dump(template_plan['collections'])),
            'parent_id': template_plan['parent_id'],
            'parent_path': json.loads(_json_dump(template_plan['parent_path'])),
            'title_input': template_plan['title_input'],
            'timezone': template_plan['timezone'],
            'render_instant': _iso_z(instant),
            'rendered_title': template_plan['rendered_title'],
            'body': template_plan['body'],
            'icon': template_plan['icon'],
            'cover': template_plan['cover'],
            'properties': json.loads(_json_dump(template_plan['properties'])),
            'before': template_before,
            'after': page_after,
        }
        source_ids = [entry['id'] for entry in (template_plan['parent_path'] or [])]
        return {'preview': preview, 'guard': guard, 'source_ids': sorted(set(source_ids))}

    raise ValueError('Unknown action')


def plan_digest(plan: dict) -> str:
    return _sha256_json({
        'preview': plan['preview'],
        'guard': plan['guard'],
        'source_ids': plan['source_ids'],
    })


def seal_proposal_envelope(envelope: dict) -> bytes:
    if not isinstance(envelope, dict) or set(envelope.keys()) != ENVELOPE_KEYS:
        raise chat_outbox.OutboxDataError('Invalid proposal envelope')
    raw = _canonical_json(envelope).encode('utf-8')
    if len(raw) > 200000:
        raise chat_outbox.OutboxDataError('Proposal too large')
    try:
        ciphertext = chat_outbox._fernet().encrypt(raw)
    except InvalidToken:
        raise chat_outbox.OutboxUnavailable() from None
    if not 1 <= len(ciphertext) <= MAX_CIPHERTEXT_BYTES:
        raise chat_outbox.OutboxDataError('Invalid proposal size')
    return ciphertext


def _as_bytes(value):
    if value is None:
        return None
    if isinstance(value, memoryview):
        return value.tobytes()
    if isinstance(value, (bytes, bytearray)):
        return bytes(value)
    return None


def _decrypt_proposal_envelope(raw_payload, row, turn_payload: dict) -> dict:
    payload = _as_bytes(raw_payload)
    if not payload:
        raise chat_outbox.OutboxCorrupt()
    try:
        raw = chat_outbox._fernet().decrypt(payload)
    except (InvalidToken, ValueError):
        raise chat_outbox.OutboxCorrupt() from None
    try:
        envelope = json.loads(raw.decode('utf-8'))
    except (ValueError, UnicodeDecodeError):
        raise chat_outbox.OutboxCorrupt() from None
    if not isinstance(envelope, dict) or set(envelope.keys()) != ENVELOPE_KEYS:
        raise chat_outbox.OutboxCorrupt()
    if type(envelope.get('v')) is not int or envelope['v'] != 1:
        raise chat_outbox.OutboxCorrupt()
    if envelope.get('purpose') != PROPOSAL_PURPOSE:
        raise chat_outbox.OutboxCorrupt()
    for field, column in (
        ('proposal_id', 'proposal_id'), ('user_id', 'user_id'),
        ('workspace_id', 'workspace_id'), ('session_id', 'session_id'),
        ('turn_id', 'turn_id'),
    ):
        try:
            value = _canon_uuid(envelope.get(field), field)
        except ValueError:
            raise chat_outbox.OutboxCorrupt() from None
        if value != str(row[column]):
            raise chat_outbox.OutboxCorrupt()
    try:
        expected_rev = _strict_int(envelope.get('expected_session_rev'), minimum=1, maximum=9223372036854775806, label='rev')
    except ValueError:
        raise chat_outbox.OutboxCorrupt() from None
    if expected_rev != int(row['expected_rev']):
        raise chat_outbox.OutboxCorrupt()
    row_hash = _as_bytes(row['request_hash'])
    if row_hash is None or len(row_hash) != 32:
        raise chat_outbox.OutboxCorrupt()
    hash_hex = envelope.get('request_hash_hex')
    if not isinstance(hash_hex, str) or not STAMP_RE.fullmatch(hash_hex):
        raise chat_outbox.OutboxCorrupt()
    if not hmac.compare_digest(hash_hex, row_hash.hex()):
        raise chat_outbox.OutboxCorrupt()
    config_id = envelope.get('config_id')
    if config_id is not None:
        try:
            config_id = _canon_uuid(config_id, 'config_id')
        except ValueError:
            raise chat_outbox.OutboxCorrupt() from None
    if config_id != turn_payload.get('config_id'):
        raise chat_outbox.OutboxCorrupt()
    if type(envelope.get('desktop')) is not bool:
        raise chat_outbox.OutboxCorrupt()
    if envelope['desktop'] != turn_payload.get('desktop'):
        raise chat_outbox.OutboxCorrupt()
    try:
        created = _parse_iso_z(envelope.get('created_at'))
        expires = _parse_iso_z(envelope.get('expires_at'))
    except ValueError:
        raise chat_outbox.OutboxCorrupt() from None
    if expires != created + PROPOSAL_TTL:
        raise chat_outbox.OutboxCorrupt()
    if created != _aware(row['created_at']) or expires != _aware(row['expires_at']):
        raise chat_outbox.OutboxCorrupt()
    kind = envelope.get('kind')
    if kind not in PROPOSAL_KINDS:
        raise chat_outbox.OutboxCorrupt()
    if not isinstance(envelope.get('args'), dict):
        raise chat_outbox.OutboxCorrupt()
    new_id = envelope.get('new_entity_id')
    if kind in CREATE_KINDS:
        try:
            new_id = _canon_uuid(new_id, 'new_entity_id')
        except ValueError:
            raise chat_outbox.OutboxCorrupt() from None
    elif new_id is not None:
        raise chat_outbox.OutboxCorrupt()
    source_ids = envelope.get('source_ids')
    if not isinstance(source_ids, list):
        raise chat_outbox.OutboxCorrupt()
    clean_sources = []
    for item in source_ids:
        try:
            clean_sources.append(_canon_uuid(item, 'source_id'))
        except ValueError:
            raise chat_outbox.OutboxCorrupt() from None
    if clean_sources != sorted(set(clean_sources)):
        raise chat_outbox.OutboxCorrupt()
    digest = envelope.get('preview_sha256')
    if not isinstance(digest, str) or not STAMP_RE.fullmatch(digest):
        raise chat_outbox.OutboxCorrupt()
    token = envelope.get('review_token')
    if (not isinstance(token, str) or not 16 <= len(token) <= 128
            or any(ch.isspace() for ch in token)):
        raise chat_outbox.OutboxCorrupt()
    return envelope


def _turn_binding(env: dict, row, turn_payload: dict):
    if turn_payload.get('scope') != 'workspace':
        raise chat_outbox.OutboxCorrupt()
    if str(turn_payload.get('turn_id')) != str(row['turn_id']):
        raise chat_outbox.OutboxCorrupt()
    if turn_payload.get('expected_rev') != int(row['expected_rev']):
        raise chat_outbox.OutboxCorrupt()
    if turn_payload.get('config_id') != env.get('config_id'):
        raise chat_outbox.OutboxCorrupt()
    if turn_payload.get('desktop') is not env.get('desktop'):
        raise chat_outbox.OutboxCorrupt()
    payload_sources = turn_payload.get('sources')
    if not isinstance(payload_sources, list):
        raise chat_outbox.OutboxCorrupt()
    try:
        payload_source_set = {_canon_uuid(item, 'source') for item in payload_sources}
    except ValueError:
        raise chat_outbox.OutboxCorrupt() from None
    if not set(env['source_ids']).issubset(payload_source_set):
        raise chat_outbox.OutboxCorrupt()


def _upload_spec(kind: str, plan: dict):
    guard = plan['guard']
    if kind == 'create_page':
        return {
            'target_id': guard['target_id'], 'rev': 1,
            'title': guard['title'], 'body': guard['body'],
            'parent_id': guard['parent_id'], 'icon': guard['icon'],
        }
    if kind == 'update_page':
        return {
            'target_id': guard['note_id'], 'rev': guard['expected_rev'] + 1,
            'title': guard['new_title'], 'body': guard['new_body'],
        }
    if kind == 'trash_page':
        return {
            'target_id': guard['note_id'], 'rev': guard['expected_rev'] + 1,
            'title': guard['title'], 'body': guard['body'],
        }
    if kind in ('create_collection_item', 'update_collection_item') and isinstance(plan.get('upload'), dict):
        up = plan['upload']
        return {'target_id': up['target_id'], 'rev': up['rev'], 'body': up['body']}
    if kind == 'create_page_from_template':
        return {
            'target_id': guard['note_id'], 'rev': 1,
            'title': guard['rendered_title'], 'body': guard['body'],
            'parent_id': guard['parent_id'], 'icon': guard['icon'],
        }
    return None


def _snapshot_key(row) -> tuple:
    return (
        str(row['proposal_id']), str(row['turn_id']), str(row['user_id']),
        str(row['workspace_id']), str(row['session_id']), row['status'],
        _as_bytes(row['payload']), _aware(row['created_at']), _aware(row['expires_at']),
        _aware(row['decided_at']) if row['decided_at'] is not None else None,
        row['turn_status'], int(row['expected_rev']),
        _as_bytes(row['request_hash']), _as_bytes(row['turn_payload']),
    )


def _proposal_ref(row, status: str, expires_at=None) -> dict:
    expires = expires_at if expires_at is not None else row['expires_at']
    return {
        'proposal_id': str(row['proposal_id']),
        'turn_id': str(row['turn_id']),
        'status': status,
        'expires_at': _iso_z(expires),
    }


def _logical_status(status: str, expires_at, now) -> str:
    if status == 'pending' and now is not None and _aware(expires_at) <= _aware(now):
        return 'expired'
    return status


def _canon_route_uuid(value: str) -> str:
    try:
        return _canon_uuid(value, 'id')
    except ValueError:
        raise HTTPException(404, 'Proposal not found') from None


def _verify_session_meta(uid: str, wid: str, sid: str):
    try:
        chat_store.get_session_meta(uid, wid, sid)
    except chat_store.ChatNotFound:
        raise HTTPException(404, 'Proposal not found') from None
    except (chat_store.ChatStoreError, chat_store.ChatConflict):
        raise HTTPException(503, 'action_unavailable') from None


def _load_scoped_proposal(c, uid: str, wid: str, sid: str, pid: str, tid: str | None = None):
    base = """SELECT p.proposal_id, p.user_id, p.workspace_id, p.session_id, p.turn_id,
                     p.status, p.payload, p.created_at, p.expires_at, p.decided_at,
                     t.status AS turn_status, t.expected_rev, t.request_hash,
                     t.payload AS turn_payload, t.settled_at
                FROM agent_action_proposals p
                JOIN chat_turn_commits t
                  ON t.user_id=p.user_id AND t.workspace_id=p.workspace_id
                 AND t.session_id=p.session_id AND t.turn_id=p.turn_id
               WHERE p.user_id=%s AND p.workspace_id=%s AND p.session_id=%s
                 AND p.proposal_id=%s"""
    args = [uid, wid, sid, pid]
    if tid is not None:
        base += ' AND p.turn_id=%s'
        args.append(tid)
    return c.execute(base, tuple(args)).fetchone()


def _decision_from_request(raw: bytes):
    if len(raw) > 1024:
        raise HTTPException(400, 'invalid_action_request')
    try:
        text = raw.decode('utf-8')
    except UnicodeDecodeError:
        raise HTTPException(400, 'invalid_action_request') from None
    try:
        body = json.loads(
            text,
            object_pairs_hook=_no_duplicate_keys,
            parse_constant=lambda _x: (_ for _ in ()).throw(ValueError('Non-finite number')),
        )
    except (ValueError, TypeError):
        raise HTTPException(400, 'invalid_action_request') from None
    if not isinstance(body, dict):
        raise HTTPException(400, 'invalid_action_request')
    decision = body.get('decision')
    if decision == 'approve':
        if set(body.keys()) != {'decision', 'turn_id', 'review_token'}:
            raise HTTPException(400, 'invalid_action_request')
    elif decision == 'reject':
        if set(body.keys()) != {'decision', 'turn_id'}:
            raise HTTPException(400, 'invalid_action_request')
    else:
        raise HTTPException(400, 'invalid_action_request')
    try:
        turn_id = _canon_uuid(body.get('turn_id'), 'turn_id')
    except ValueError:
        raise HTTPException(400, 'invalid_action_request') from None
    review_token = None
    if decision == 'approve':
        review_token = body.get('review_token')
        if not isinstance(review_token, str) or not 1 <= len(review_token) <= 256:
            raise HTTPException(400, 'invalid_action_request')
    return decision, turn_id, review_token


def _no_duplicate_keys(pairs):
    out = {}
    for key, value in pairs:
        if key in out:
            raise ValueError('Duplicate key')
        out[key] = value
    return out


def register_agent_actions(app, current, write_guard):
    from .agent_api import _validate_turn_authorization

    def _error_map_common(exc):
        if isinstance(exc, HTTPException):
            raise exc
        if isinstance(exc, (chat_outbox.OutboxUnavailable, chat_outbox.OutboxCorrupt,
                            chat_outbox.OutboxDataError, InvalidToken, ValueError)):
            raise HTTPException(503, 'action_unavailable') from None
        if isinstance(exc, (TimeoutError, LockNotAvailable, QueryCanceled,
                            OperationalError, DatabaseError)):
            raise HTTPException(503, 'action_unavailable') from None
        raise HTTPException(503, 'action_unavailable') from None

    @app.get('/api/agent/sessions/{sid}/proposals/{proposal_id}')
    def get_proposal_route(sid: str, proposal_id: str, row=Depends(current)):
        scope = row['scope']
        uid = str(scope.principal.user_id)
        wid = str(scope.principal.workspace_id)
        sid = _canon_route_uuid(sid)
        pid = _canon_route_uuid(proposal_id)
        _verify_session_meta(uid, wid, sid)
        try:
            snapshot = None
            terminal = None
            raw_payload = None
            with db() as c:
                c.execute("SET LOCAL lock_timeout = '3000ms'")
                c.execute("SET LOCAL statement_timeout = '4000ms'")
                scope.authenticate(c)
                scope.member(c)
                if chat_outbox.has_deletion_marker(c, uid, wid, sid):
                    raise HTTPException(404, 'Proposal not found')
                prow = _load_scoped_proposal(c, uid, wid, sid, pid)
                if not prow:
                    raise HTTPException(404, 'Proposal not found')
                if prow['turn_status'] == 'pending_projection':
                    raise HTTPException(409, 'proposal_not_projected')
                if prow['turn_status'] in ('deleted', 'legacy') or prow['turn_status'] != 'projected':
                    raise HTTPException(404, 'Proposal not found')
                now_row = c.execute('SELECT clock_timestamp() AS now').fetchone()
                status = _logical_status(prow['status'], prow['expires_at'], now_row['now'])
                if status != 'pending':
                    terminal = _proposal_ref(prow, status)
                else:
                    scope.can_create(c)
                    snapshot = _snapshot_key(prow)
                    raw_payload = _as_bytes(prow['payload'])
                    turn_payload_cipher = _as_bytes(prow['turn_payload'])
                    row_hash = _as_bytes(prow['request_hash'])
            if terminal is not None:
                return terminal
            if raw_payload is None or turn_payload_cipher is None or row_hash is None or len(row_hash) != 32:
                raise HTTPException(503, 'action_unavailable')
            key = chat_outbox.TurnKey(uid, wid, sid, str(prow['turn_id']))
            turn_payload = chat_outbox.open_turn(key, row_hash, turn_payload_cipher)
            env = _decrypt_proposal_envelope(raw_payload, prow, turn_payload)
            _turn_binding(env, prow, turn_payload)
            with db() as c:
                c.execute("SET LOCAL lock_timeout = '3000ms'")
                c.execute("SET LOCAL statement_timeout = '4000ms'")
                scope.authenticate(c)
                scope.member(c)
                if chat_outbox.has_deletion_marker(c, uid, wid, sid):
                    raise HTTPException(404, 'Proposal not found')
                fresh = _load_scoped_proposal(c, uid, wid, sid, pid)
                if not fresh:
                    raise HTTPException(404, 'Proposal not found')
                if fresh['turn_status'] == 'pending_projection':
                    raise HTTPException(409, 'proposal_not_projected')
                if fresh['turn_status'] in ('deleted', 'legacy') or fresh['turn_status'] != 'projected':
                    raise HTTPException(404, 'Proposal not found')
                now_row = c.execute('SELECT clock_timestamp() AS now').fetchone()
                current_status = _logical_status(fresh['status'], fresh['expires_at'], now_row['now'])
                if current_status != 'pending':
                    scope.stamp(c)
                    return _proposal_ref(fresh, current_status)
                if _snapshot_key(fresh) != snapshot:
                    raise HTTPException(409, 'proposal_stale')
                scope.can_create(c)
                _validate_turn_authorization(scope, c, turn_payload)
                plan = prepare_action(c, scope, env['kind'], env['args'], env['new_entity_id'])
                digest_hex = plan_digest(plan)
                if not hmac.compare_digest(digest_hex, env['preview_sha256']):
                    raise HTTPException(409, 'proposal_stale')
                if plan['source_ids'] != env['source_ids']:
                    raise HTTPException(409, 'proposal_stale')
                ref = _proposal_ref(fresh, 'pending')
                return {
                    **ref,
                    'preview': plan['preview'],
                    'review_token': env['review_token'],
                }
        except HTTPException:
            raise
        except ValueError:
            raise HTTPException(409, 'proposal_stale') from None
        except Exception as exc:
            _error_map_common(exc)

    @app.post('/api/agent/sessions/{sid}/proposals/{proposal_id}')
    async def decide_proposal_route(request: Request, sid: str, proposal_id: str, row=Depends(write_guard)):
        ctype = request.headers.get('content-type', '').split(';', 1)[0].strip().lower()
        if ctype != 'application/json' or request.query_params:
            raise HTTPException(400, 'invalid_action_request')
        body = await request.body()
        decision, turn_id, review_token = _decision_from_request(body)
        scope = row['scope']
        uid = str(scope.principal.user_id)
        wid = str(scope.principal.workspace_id)
        sid = _canon_route_uuid(sid)
        pid = _canon_route_uuid(proposal_id)

        def decide():
            _verify_session_meta(uid, wid, sid)

            uploads = []
            uploaded_key = None
            commit_attempted = False
            linked_applied = False
            result_ref = None
            try:
                env = None
                turn_payload = None
                preflight_snapshot = None
                preflight_spec = None
                preflight_digest = None
                with db() as c:
                    c.execute("SET LOCAL lock_timeout = '3000ms'")
                    c.execute("SET LOCAL statement_timeout = '4000ms'")
                    scope.authenticate(c)
                    scope.member(c)
                    if chat_outbox.has_deletion_marker(c, uid, wid, sid):
                        raise HTTPException(404, 'Proposal not found')
                    prow = _load_scoped_proposal(c, uid, wid, sid, pid, turn_id)
                    if not prow:
                        raise HTTPException(404, 'Proposal not found')
                    if prow['turn_status'] == 'pending_projection':
                        raise HTTPException(409, 'proposal_not_projected')
                    if prow['turn_status'] in ('deleted', 'legacy') or prow['turn_status'] != 'projected':
                        raise HTTPException(404, 'Proposal not found')
                    now_row = c.execute('SELECT clock_timestamp() AS now').fetchone()
                    status = _logical_status(prow['status'], prow['expires_at'], now_row['now'])
                    if status in ('expired', 'cancelled'):
                        raise HTTPException(410, 'proposal_expired')
                    if status == 'approved':
                        if decision == 'approve':
                            scope.stamp(c)
                            return _proposal_ref(prow, 'approved')
                        raise HTTPException(409, 'proposal_already_decided')
                    if status == 'rejected':
                        if decision == 'reject':
                            scope.stamp(c)
                            return _proposal_ref(prow, 'rejected')
                        raise HTTPException(409, 'proposal_already_decided')
                    if status != 'pending':
                        raise HTTPException(503, 'action_unavailable')
                    scope.can_create(c)
                    if decision == 'approve':
                        preflight_snapshot = _snapshot_key(prow)
                        raw_payload = _as_bytes(prow['payload'])
                        turn_payload_cipher = _as_bytes(prow['turn_payload'])
                        row_hash = _as_bytes(prow['request_hash'])
                    else:
                        raw_payload = turn_payload_cipher = row_hash = None
                if decision == 'approve':
                    if raw_payload is None or turn_payload_cipher is None or row_hash is None or len(row_hash) != 32:
                        raise HTTPException(503, 'action_unavailable')
                    key = chat_outbox.TurnKey(uid, wid, sid, turn_id)
                    turn_payload = chat_outbox.open_turn(key, row_hash, turn_payload_cipher)
                    env = _decrypt_proposal_envelope(raw_payload, prow, turn_payload)
                    _turn_binding(env, prow, turn_payload)
                    if not hmac.compare_digest(review_token.encode('utf-8'), env['review_token'].encode('utf-8')):
                        raise HTTPException(403, 'invalid_review_token')
                    with db() as c:
                        c.execute("SET LOCAL lock_timeout = '3000ms'")
                        c.execute("SET LOCAL statement_timeout = '4000ms'")
                        scope.authenticate(c)
                        scope.member(c)
                        if chat_outbox.has_deletion_marker(c, uid, wid, sid):
                            raise HTTPException(404, 'Proposal not found')
                        fresh = _load_scoped_proposal(c, uid, wid, sid, pid, turn_id)
                        if not fresh:
                            raise HTTPException(404, 'Proposal not found')
                        if fresh['turn_status'] == 'pending_projection':
                            raise HTTPException(409, 'proposal_not_projected')
                        if fresh['turn_status'] in ('deleted', 'legacy') or fresh['turn_status'] != 'projected':
                            raise HTTPException(404, 'Proposal not found')
                        now_row = c.execute('SELECT clock_timestamp() AS now').fetchone()
                        current_status = _logical_status(fresh['status'], fresh['expires_at'], now_row['now'])
                        if current_status in ('expired', 'cancelled'):
                            raise HTTPException(410, 'proposal_expired')
                        if current_status in ('approved', 'rejected'):
                            if (current_status == 'approved' and decision == 'approve') or (
                                    current_status == 'rejected' and decision == 'reject'):
                                scope.stamp(c)
                                return _proposal_ref(fresh, current_status)
                            raise HTTPException(409, 'proposal_already_decided')
                        if current_status != 'pending':
                            raise HTTPException(503, 'action_unavailable')
                        if _snapshot_key(fresh) != preflight_snapshot:
                            raise HTTPException(409, 'proposal_stale')
                        scope.can_create(c)
                        _validate_turn_authorization(scope, c, turn_payload)
                        try:
                            plan = prepare_action(c, scope, env['kind'], env['args'], env['new_entity_id'])
                        except ValueError:
                            raise HTTPException(409, 'proposal_stale') from None
                        preflight_digest = plan_digest(plan)
                        if not hmac.compare_digest(preflight_digest, env['preview_sha256']):
                            raise HTTPException(409, 'proposal_stale')
                        if plan['source_ids'] != env['source_ids']:
                            raise HTTPException(409, 'proposal_stale')
                        preflight_spec = _upload_spec(env['kind'], plan)
                    if preflight_spec is not None:
                        try:
                            _, uploaded_key = store.upload_note_object(
                                preflight_spec['target_id'], preflight_spec['rev'],
                                preflight_spec['body'], ledger=uploads,
                            )
                        except Exception:
                            if uploads:
                                store.cleanup_note_objects(uploads)
                                uploads = []
                            raise HTTPException(503, 'action_unavailable') from None

                with db() as c:
                    c.execute("SET LOCAL lock_timeout = '3000ms'")
                    c.execute("SET LOCAL statement_timeout = '4000ms'")
                    c.execute('SELECT pg_advisory_xact_lock(%s)', (POLICY_LOCK,))
                    scope.authenticate(c)
                    scope.member(c)
                    scope.can_create(c)
                    chat_outbox.insertion_lock(c, sid)
                    if chat_outbox.has_deletion_marker(c, uid, wid, sid):
                        raise HTTPException(404, 'Proposal not found')
                    parent_row = c.execute(
                        """SELECT * FROM chat_turn_commits
                           WHERE user_id=%s AND workspace_id=%s AND session_id=%s AND turn_id=%s
                           FOR UPDATE""",
                        (uid, wid, sid, turn_id),
                    ).fetchone()
                    if not parent_row:
                        raise HTTPException(404, 'Proposal not found')
                    if parent_row['status'] == 'pending_projection':
                        raise HTTPException(409, 'proposal_not_projected')
                    if parent_row['status'] in ('deleted', 'legacy') or parent_row['status'] != 'projected':
                        raise HTTPException(404, 'Proposal not found')
                    locked = c.execute(
                        """SELECT * FROM agent_action_proposals
                           WHERE user_id=%s AND workspace_id=%s AND session_id=%s
                             AND turn_id=%s AND proposal_id=%s FOR UPDATE""",
                        (uid, wid, sid, turn_id, pid),
                    ).fetchone()
                    if not locked:
                        raise HTTPException(404, 'Proposal not found')
                    now_row = c.execute('SELECT clock_timestamp() AS now').fetchone()
                    status = _logical_status(locked['status'], locked['expires_at'], now_row['now'])
                    if status in ('expired', 'cancelled'):
                        raise HTTPException(410, 'proposal_expired')
                    if status in ('approved', 'rejected'):
                        if (status == 'approved' and decision == 'approve') or (
                                status == 'rejected' and decision == 'reject'):
                            result_ref = _proposal_ref(locked, status)
                            scope.stamp(c)
                        else:
                            raise HTTPException(409, 'proposal_already_decided')
                    elif status != 'pending':
                        raise HTTPException(503, 'action_unavailable')
                    else:
                        if decision == 'reject':
                            updated = c.execute(
                                """UPDATE agent_action_proposals
                                   SET status='rejected', decided_at=clock_timestamp(), payload=NULL
                                   WHERE user_id=%s AND workspace_id=%s AND session_id=%s
                                     AND turn_id=%s AND proposal_id=%s AND status='pending'
                                     AND expires_at>clock_timestamp()
                                   RETURNING proposal_id""",
                                (uid, wid, sid, turn_id, pid),
                            ).fetchone()
                            if not updated:
                                raise HTTPException(409, 'proposal_already_decided')
                            scope.stamp(c)
                            commit_attempted = True
                            linked_applied = True
                            result_ref = _proposal_ref(locked, 'rejected')
                        else:
                            locked_joined = _load_scoped_proposal(c, uid, wid, sid, pid, turn_id)
                            if not locked_joined or _snapshot_key(locked_joined) != preflight_snapshot:
                                raise HTTPException(409, 'proposal_stale')
                            if _as_bytes(locked['payload']) != (preflight_snapshot[6] if preflight_snapshot else None):
                                raise HTTPException(409, 'proposal_stale')
                            _validate_turn_authorization(scope, c, turn_payload)
                            kind = env['kind']
                            args = env['args']
                            if kind == 'create_page':
                                parent_id = args['parent_id']
                                if parent_id is not None:
                                    c.execute(
                                        'SELECT id FROM notes WHERE workspace_id=%s AND id=%s FOR UPDATE',
                                        (wid, parent_id),
                                    ).fetchone()
                            elif kind in ('update_page', 'trash_page'):
                                c.execute(
                                    'SELECT id FROM notes WHERE workspace_id=%s AND id=%s FOR UPDATE',
                                    (wid, args['note_id']),
                                ).fetchone()
                            elif kind == 'move_page':
                                ids = [args['note_id']]
                                if args['parent_id'] is not None:
                                    ids.append(args['parent_id'])
                                c.execute(
                                    'SELECT id FROM notes WHERE workspace_id=%s AND id=ANY(%s::uuid[]) ORDER BY id FOR UPDATE',
                                    (wid, ids),
                                ).fetchall()
                            elif kind in ('add_collection_property', 'create_collection_item'):
                                c.execute(
                                    'SELECT id FROM collections WHERE workspace_id=%s AND id=%s FOR UPDATE',
                                    (wid, args['collection_id']),
                                ).fetchone()
                            elif kind in ('update_collection_item', 'delete_collection_item'):
                                c.execute(
                                    'SELECT id FROM collections WHERE workspace_id=%s AND id=%s FOR UPDATE',
                                    (wid, args['collection_id']),
                                ).fetchone()
                                c.execute(
                                    """SELECT id FROM collection_items
                                       WHERE workspace_id=%s AND collection_id=%s AND id=%s FOR UPDATE""",
                                    (wid, args['collection_id'], args['item_id']),
                                ).fetchone()
                            elif kind == 'create_page_from_template':
                                template_store.lock_apply_inputs(
                                    c, scope, args['template_id'], args['parent_id'],
                                )
                            elif kind in ('update_note_template', 'delete_note_template'):
                                c.execute(
                                    'SELECT id FROM note_templates WHERE workspace_id=%s AND id=%s FOR UPDATE',
                                    (wid, args['template_id']),
                                ).fetchone()
                            elif kind == 'create_note_template':
                                if args.get('source_template_id'):
                                    c.execute(
                                        'SELECT id FROM note_templates WHERE workspace_id=%s AND id=%s FOR UPDATE',
                                        (wid, args['source_template_id']),
                                    ).fetchone()
                                elif args.get('source_note_id'):
                                    c.execute(
                                        'SELECT id FROM notes WHERE workspace_id=%s AND id=%s FOR UPDATE',
                                        (wid, args['source_note_id']),
                                    ).fetchone()
                                    c.execute(
                                        'SELECT rev FROM note_properties WHERE workspace_id=%s AND note_id=%s FOR UPDATE',
                                        (wid, args['source_note_id']),
                                    ).fetchone()
                            if kind in (
                                'create_note_template', 'update_note_template',
                                'delete_note_template', 'create_page_from_template',
                            ):
                                c.execute(
                                    'SELECT id FROM property_definitions WHERE workspace_id=%s ORDER BY id FOR UPDATE',
                                    (wid,),
                                ).fetchall()
                            try:
                                plan = prepare_action(c, scope, kind, args, env['new_entity_id'])
                            except ValueError:
                                raise HTTPException(409, 'proposal_stale') from None
                            locked_digest = plan_digest(plan)
                            if not hmac.compare_digest(locked_digest, env['preview_sha256']):
                                raise HTTPException(409, 'proposal_stale')
                            if plan['source_ids'] != env['source_ids']:
                                raise HTTPException(409, 'proposal_stale')
                            locked_spec = _upload_spec(kind, plan)
                            if locked_spec != preflight_spec:
                                raise HTTPException(409, 'proposal_stale')
                            if locked_spec is not None:
                                if not uploads or len(uploads) != 1 or not uploaded_key:
                                    raise HTTPException(503, 'action_unavailable')
                            guard = plan['guard']
                            if kind == 'create_page':
                                try:
                                    store.commit_uploaded_note(
                                        guard['title'], guard['body'], uploaded_key,
                                        connection=c, scope=scope, parent_id=guard['parent_id'],
                                        new_note_id=guard['target_id'], acquire_lock=False,
                                        stamp_scope=False,
                                    )
                                except RuntimeError as exc:
                                    if str(exc) == 'collaboration_required':
                                        raise HTTPException(409, 'collaboration_required') from None
                                    raise HTTPException(409, 'proposal_stale') from None
                                except LookupError:
                                    raise HTTPException(404, 'Note not found or outside permitted scope') from None
                                if guard.get('icon'):
                                    icon_row = c.execute(
                                        'UPDATE notes SET icon=%s WHERE workspace_id=%s AND id=%s RETURNING id',
                                        (guard['icon'], wid, guard['target_id']),
                                    ).fetchone()
                                    if not icon_row:
                                        raise HTTPException(409, 'proposal_stale')
                            elif kind == 'update_page':
                                try:
                                    store.commit_uploaded_note(
                                        guard['new_title'], guard['new_body'], uploaded_key,
                                        connection=c, note_id=guard['note_id'],
                                        expected=guard['expected_rev'], deleted=False,
                                        scope=scope, acquire_lock=False, verify_scope=True,
                                        stamp_scope=False,
                                    )
                                except RuntimeError as exc:
                                    if str(exc) == 'collaboration_required':
                                        raise HTTPException(409, 'collaboration_required') from None
                                    raise HTTPException(409, 'proposal_stale') from None
                                except LookupError:
                                    raise HTTPException(404, 'Note not found or outside permitted scope') from None
                            elif kind == 'trash_page':
                                try:
                                    store.commit_uploaded_note(
                                        guard['title'], guard['body'], uploaded_key,
                                        connection=c, note_id=guard['note_id'],
                                        expected=guard['expected_rev'], deleted=True,
                                        scope=scope, acquire_lock=False, verify_scope=True,
                                        stamp_scope=False,
                                    )
                                except RuntimeError as exc:
                                    if str(exc) == 'collaboration_required':
                                        raise HTTPException(409, 'collaboration_required') from None
                                    raise HTTPException(409, 'proposal_stale') from None
                                except LookupError:
                                    raise HTTPException(404, 'Note not found or outside permitted scope') from None
                                meta_row = c.execute(
                                    """UPDATE notes SET deleted_at=now(), deleted_by=%s
                                       WHERE workspace_id=%s AND id=%s RETURNING id""",
                                    (uid, wid, guard['note_id']),
                                ).fetchone()
                                if not meta_row:
                                    raise HTTPException(409, 'proposal_stale')
                                c.execute(
                                    'UPDATE share_links SET revoked=true WHERE note_id=%s AND NOT revoked',
                                    (guard['note_id'],),
                                )
                            elif kind == 'move_page':
                                moved = c.execute(
                                    """UPDATE notes SET parent_id=%s
                                       WHERE workspace_id=%s AND id=%s AND NOT deleted AND rev=%s
                                         AND parent_id IS NOT DISTINCT FROM %s RETURNING id""",
                                    (guard['new_parent_id'], wid, guard['note_id'],
                                     guard['expected_rev'], guard['old_parent_id']),
                                ).fetchone()
                                if not moved:
                                    raise HTTPException(409, 'proposal_stale')
                            elif kind == 'create_collection':
                                try:
                                    props_json = _json_dump(guard['properties'])
                                except (TypeError, ValueError):
                                    raise HTTPException(409, 'proposal_stale') from None
                                created_collection = c.execute(
                                    '''INSERT INTO collections(
                                         id, workspace_id, name, icon, description, properties,
                                         fallback_view_kind, created_by)
                                       VALUES(%s,%s,%s,%s,%s,%s::jsonb,%s,%s) RETURNING id''',
                                    (guard['new_collection_id'], wid, guard['name'], guard['icon'],
                                     guard['description'], props_json, guard['default_view_kind'], uid),
                                ).fetchone()
                                if not created_collection:
                                    raise HTTPException(409, 'proposal_stale')
                                property_store.sync_property_definitions(
                                    c, wid, guard['properties'], collection_id=guard['new_collection_id'],
                                )
                            elif kind == 'add_collection_property':
                                new_props = guard['new_properties']
                                old_props = guard['old_properties']
                                added_id = guard.get('property', {}).get('id') if isinstance(guard.get('property'), dict) else None
                                if added_id:
                                    try:
                                        property_store.assert_fresh_property_allowed(
                                            c, wid, added_id, collection_id=guard['collection_id'],
                                        )
                                    except HTTPException:
                                        raise HTTPException(409, 'proposal_stale') from None
                                try:
                                    new_props_json = _json_dump(new_props)
                                    old_props_json = _json_dump(old_props)
                                except (TypeError, ValueError):
                                    raise HTTPException(409, 'proposal_stale') from None
                                updated_collection = c.execute(
                                    '''UPDATE collections
                                       SET properties=%s::jsonb, rev=rev+1, updated=now()
                                       WHERE workspace_id=%s AND id=%s AND rev=%s AND content_rev=%s
                                         AND properties=%s::jsonb RETURNING id''',
                                    (new_props_json, wid, guard['collection_id'], guard['collection_rev'],
                                     guard['content_rev'], old_props_json),
                                ).fetchone()
                                if not updated_collection:
                                    raise HTTPException(409, 'proposal_stale')
                                property_store.sync_property_definitions(
                                    c, wid, new_props, previous_props=old_props,
                                    collection_id=guard['collection_id'],
                                )
                            elif kind == 'create_collection_item':
                                pos_row = c.execute(
                                    """SELECT COALESCE(MAX(position), -1) + 1 AS next_pos
                                       FROM collection_items WHERE collection_id=%s AND workspace_id=%s""",
                                    (guard['collection_id'], wid),
                                ).fetchone()
                                if int(pos_row['next_pos']) != guard['position']:
                                    raise HTTPException(409, 'proposal_stale')
                                create_document = bool(guard.get('create_document', False))
                                if cover_rules.is_cover_handle(guard.get('cover') or ''):
                                    cover_store.verify_copyable(c, scope, wid, guard['cover'])
                                if create_document:
                                    document_id = guard.get('note_id')
                                    if (not isinstance(document_id, str) or document_id == guard['item_id']
                                            or not uploaded_key or len(uploads) != 1):
                                        raise HTTPException(409, 'proposal_stale')
                                    if c.execute(
                                        'SELECT 1 FROM notes WHERE id=%s LIMIT 1',
                                        (document_id,),
                                    ).fetchone():
                                        raise HTTPException(409, 'proposal_stale')
                                    try:
                                        store.commit_uploaded_note(
                                            guard['title'], guard['summary_body'], uploaded_key,
                                            connection=c, new_note_id=document_id, acquire_lock=False,
                                            stamp_scope=False, scope=scope,
                                        )
                                    except RuntimeError as exc:
                                        if str(exc) == 'collaboration_required':
                                            raise HTTPException(409, 'collaboration_required') from None
                                        raise HTTPException(409, 'proposal_stale') from None
                                    except LookupError:
                                        raise HTTPException(404, 'Note not found or outside permitted scope') from None
                                    if guard.get('icon') or guard.get('cover'):
                                        property_store.apply_note_metadata(
                                            c, wid, document_id, guard['icon'], guard['cover'],
                                        )
                                    created_item = c.execute(
                                        """INSERT INTO collection_items(
                                             id, collection_id, workspace_id, note_id, title, icon, cover, values, position, rev)
                                           VALUES(%s,%s,%s,%s,%s,%s,%s,'{}'::jsonb,%s,1) RETURNING id""",
                                        (guard['item_id'], guard['collection_id'], wid, document_id,
                                         guard['title'], guard['icon'], guard['cover'], guard['position']),
                                    ).fetchone()
                                    if not created_item:
                                        raise HTTPException(409, 'proposal_stale')
                                    if guard.get('values'):
                                        property_store.upsert_note_properties(
                                            c, wid, document_id, guard['values'])
                                else:
                                    try:
                                        vals_json = _json_dump(guard['values'])
                                    except (TypeError, ValueError):
                                        raise HTTPException(409, 'proposal_stale') from None
                                    created_item = c.execute(
                                        """INSERT INTO collection_items(
                                             id, collection_id, workspace_id, title, icon, cover, values, position, rev)
                                           VALUES(%s,%s,%s,%s,%s,%s,%s::jsonb,%s,1) RETURNING id""",
                                        (guard['item_id'], guard['collection_id'], wid, guard['title'],
                                         guard['icon'], guard['cover'], vals_json, guard['position']),
                                    ).fetchone()
                                    if not created_item:
                                        raise HTTPException(409, 'proposal_stale')
                                touched = c.execute(
                                    """UPDATE collections
                                       SET content_rev=content_rev+1, updated=now()
                                       WHERE workspace_id=%s AND id=%s AND rev=%s AND content_rev=%s
                                       RETURNING id""",
                                    (wid, guard['collection_id'], guard['collection_rev'], guard['content_rev']),
                                ).fetchone()
                                if not touched:
                                    raise HTTPException(409, 'proposal_stale')
                            elif kind == 'update_collection_item':
                                c.execute("SELECT set_config('graphstead.skip_note_db_bump','on',true)")
                                if (guard.get('cover') != guard.get('old_cover')
                                        and cover_rules.is_cover_handle(guard.get('cover') or '')):
                                    cover_store.verify_copyable(c, scope, wid, guard['cover'])
                                linked_nid = guard.get('old_note_id')
                                if linked_nid:
                                    lnote = c.execute(
                                        '''SELECT id, body, rev FROM notes
                                           WHERE id=%s AND workspace_id=%s AND deleted=false FOR UPDATE''',
                                        (linked_nid, wid),
                                    ).fetchone()
                                    if not lnote:
                                        raise HTTPException(404, 'Item not found')
                                    if locked_spec is not None:
                                        try:
                                            store.commit_uploaded_note(
                                                guard['title'], locked_spec['body'], uploaded_key,
                                                connection=c, note_id=linked_nid,
                                                expected=guard['linked_note_rev'], deleted=False,
                                                scope=scope, acquire_lock=False, verify_scope=True,
                                                stamp_scope=False,
                                            )
                                        except RuntimeError as exc:
                                            if str(exc) == 'collaboration_required':
                                                raise HTTPException(409, 'collaboration_required') from None
                                            raise HTTPException(409, 'proposal_stale') from None
                                        except LookupError:
                                            raise HTTPException(404, 'Item not found') from None
                                        except ValueError:
                                            raise HTTPException(409, 'proposal_stale') from None
                                    if guard.get('icon_changed') or guard.get('cover_changed'):
                                        c.execute(
                                            'UPDATE notes SET icon=%s, cover=%s WHERE id=%s AND workspace_id=%s',
                                            (guard['icon'], guard['cover'], linked_nid, wid),
                                        )
                                    props_changed = False
                                    if guard.get('note_changes'):
                                        _p, _r, props_changed = property_store.upsert_note_properties(
                                            c, wid, linked_nid, guard['note_changes'],
                                        )
                                    if (locked_spec is not None or guard.get('icon_changed')
                                            or guard.get('cover_changed') or props_changed):
                                        property_store.bump_linked_collection_content_revs(
                                            c, wid, linked_nid, exclude_collection_id=guard['collection_id'],
                                        )
                                    raw_row = c.execute(
                                        'SELECT values FROM collection_items WHERE id=%s AND collection_id=%s AND workspace_id=%s',
                                        (guard['item_id'], guard['collection_id'], wid),
                                    ).fetchone()
                                    row_values = raw_row['values'] if raw_row else {}
                                    vals_json = _json_dump(row_values if isinstance(row_values, dict) else {})
                                else:
                                    raw_row = c.execute(
                                        'SELECT values FROM collection_items WHERE id=%s AND collection_id=%s AND workspace_id=%s FOR UPDATE',
                                        (guard['item_id'], guard['collection_id'], wid),
                                    ).fetchone()
                                    row_values = dict(raw_row['values']) if raw_row and isinstance(raw_row['values'], dict) else {}
                                    for change_pid, value in (guard.get('value_changes') or {}).items():
                                        if value is None:
                                            row_values.pop(change_pid, None)
                                        else:
                                            row_values[change_pid] = value
                                    try:
                                        vals_json = _json_dump(row_values)
                                    except (TypeError, ValueError):
                                        raise HTTPException(409, 'proposal_stale') from None
                                updated_item = c.execute(
                                    '''UPDATE collection_items
                                       SET title=%s, icon=%s, cover=%s, values=%s::jsonb,
                                           rev=rev+1, updated=now()
                                       WHERE id=%s AND collection_id=%s AND workspace_id=%s AND rev=%s
                                       RETURNING id''',
                                    (guard['title'], guard['icon'], guard['cover'], vals_json,
                                     guard['item_id'], guard['collection_id'], wid, guard['item_rev']),
                                ).fetchone()
                                if not updated_item:
                                    raise HTTPException(409, 'proposal_stale')
                                touched = c.execute(
                                    '''UPDATE collections
                                       SET content_rev=content_rev+1, updated=now()
                                       WHERE workspace_id=%s AND id=%s AND rev=%s AND content_rev=%s
                                       RETURNING id''',
                                    (wid, guard['collection_id'], guard['collection_rev'], guard['content_rev']),
                                ).fetchone()
                                if not touched:
                                    raise HTTPException(409, 'proposal_stale')
                                if (guard.get('cover') != guard.get('old_cover')
                                        and cover_rules.is_cover_handle(guard.get('old_cover') or '')):
                                    cover_store.touch_release(c, wid, guard['old_cover'])
                            elif kind == 'delete_collection_item':
                                deleted_item = c.execute(
                                    """DELETE FROM collection_items
                                       WHERE id=%s AND collection_id=%s AND workspace_id=%s AND rev=%s
                                       RETURNING id""",
                                    (guard['item_id'], guard['collection_id'], wid, guard['item_rev']),
                                ).fetchone()
                                if not deleted_item:
                                    raise HTTPException(409, 'proposal_stale')
                                touched = c.execute(
                                    """UPDATE collections
                                       SET content_rev=content_rev+1, updated=now()
                                       WHERE workspace_id=%s AND id=%s AND rev=%s AND content_rev=%s
                                       RETURNING id""",
                                    (wid, guard['collection_id'], guard['collection_rev'], guard['content_rev']),
                                ).fetchone()
                                if not touched:
                                    raise HTTPException(409, 'proposal_stale')
                            elif kind == 'create_note_template':
                                receipt_fp = bytes.fromhex(env['preview_sha256'])
                                operation = guard['write_operation']
                                if operation == 'duplicate':
                                    command = {
                                        'request_id': pid,
                                        'fingerprint': receipt_fp,
                                        'template_id': guard['source_template_id'],
                                        'new_template_id': guard['template_id'],
                                        'expected_rev': guard['source_rev'],
                                        'name': guard['name'],
                                    }
                                else:
                                    command = {
                                        'request_id': pid,
                                        'fingerprint': receipt_fp,
                                        'new_template_id': guard['template_id'],
                                        'fields': guard['fields'],
                                    }
                                template_store.write_template(c, scope, operation, command)
                            elif kind == 'update_note_template':
                                command = {
                                    'request_id': pid,
                                    'fingerprint': bytes.fromhex(env['preview_sha256']),
                                    'template_id': guard['template_id'],
                                    'expected_rev': guard['expected_rev'],
                                    'remove_unavailable': False,
                                    'fields': guard['fields'],
                                }
                                template_store.write_template(c, scope, 'update', command)
                            elif kind == 'delete_note_template':
                                command = {
                                    'request_id': pid,
                                    'fingerprint': bytes.fromhex(env['preview_sha256']),
                                    'template_id': guard['template_id'],
                                    'expected_rev': guard['expected_rev'],
                                }
                                template_store.write_template(c, scope, 'delete', command)
                            elif kind == 'create_page_from_template':
                                if not uploaded_key or len(uploads) != 1:
                                    raise HTTPException(503, 'action_unavailable')
                                template_store.check_rate(c, scope)
                                apply_plan = {
                                    'note_id': guard['note_id'],
                                    'template_id': guard['template_id'],
                                    'template_rev': guard['template_rev'],
                                    'template_fields': guard['template_fields'],
                                    'definitions': guard['definitions'],
                                    'collections': guard['collections'],
                                    'parent_id': guard['parent_id'],
                                    'parent_path': guard['parent_path'],
                                    'title_input': guard['title_input'],
                                    'timezone': guard['timezone'],
                                    'rendered_title': guard['rendered_title'],
                                    'body': guard['body'],
                                    'icon': guard['icon'],
                                    'cover': guard['cover'],
                                    'properties': guard['properties'],
                                    'request_id': pid,
                                    'fingerprint': bytes.fromhex(env['preview_sha256']),
                                }
                                template_store.commit_apply(
                                    c, scope, apply_plan, guard['note_id'], uploaded_key,
                                )
                            else:
                                raise HTTPException(503, 'action_unavailable')
                            terminal_update = c.execute(
                                """UPDATE agent_action_proposals
                                   SET status='approved', decided_at=clock_timestamp(), payload=NULL
                                   WHERE user_id=%s AND workspace_id=%s AND session_id=%s
                                     AND turn_id=%s AND proposal_id=%s AND status='pending'
                                     AND expires_at>clock_timestamp()
                                   RETURNING proposal_id""",
                                (uid, wid, sid, turn_id, pid),
                            ).fetchone()
                            if not terminal_update:
                                raise HTTPException(409, 'proposal_already_decided')
                            scope.stamp(c)
                            commit_attempted = True
                            linked_applied = True
                            result_ref = _proposal_ref(locked, 'approved')
                if not linked_applied and uploads:
                    store.cleanup_note_objects(uploads)
                    uploads = []
                return result_ref
            except HTTPException:
                if commit_attempted and uploads:
                    store.log_ambiguous_commit('policy_lock_proposal_apply')
                elif uploads:
                    store.cleanup_note_objects(uploads)
                if scope.state is not None and commit_attempted:
                    scope.state['policy_lock_deadline'] = 0.0
                raise
            except (TimeoutError, LockNotAvailable, QueryCanceled, OperationalError, DatabaseError):
                if commit_attempted and uploads:
                    store.log_ambiguous_commit('policy_lock_proposal_apply')
                elif uploads:
                    store.cleanup_note_objects(uploads)
                if scope.state is not None:
                    scope.state['policy_lock_deadline'] = 0.0
                raise HTTPException(503, 'action_unavailable', headers={'Retry-After': '5'}) from None
            except (chat_outbox.OutboxUnavailable, chat_outbox.OutboxCorrupt,
                    chat_outbox.OutboxDataError, InvalidToken):
                if commit_attempted and uploads:
                    store.log_ambiguous_commit('policy_lock_proposal_apply')
                elif uploads:
                    store.cleanup_note_objects(uploads)
                raise HTTPException(503, 'action_unavailable') from None
            except ValueError:
                if commit_attempted and uploads:
                    store.log_ambiguous_commit('policy_lock_proposal_apply')
                elif uploads:
                    store.cleanup_note_objects(uploads)
                raise HTTPException(409, 'proposal_stale') from None
            except Exception:
                if commit_attempted and uploads:
                    store.log_ambiguous_commit('policy_lock_proposal_apply')
                elif uploads:
                    store.cleanup_note_objects(uploads)
                raise HTTPException(503, 'action_unavailable') from None
        return await asyncio.to_thread(decide)
