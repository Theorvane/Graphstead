"""Live audience intersection and declassification diff for explicit adoption.

The review runs under the caller's existing POLICY_LOCK transaction and reads
only live workspace state. It never returns hidden identities, emails, link
tokens or note content in the human-facing summary. The canonical snapshot is
hashed for confirmation/receipt auditing and contains stable internal IDs,
roles, ancestry, grants, link scopes/expiry and MCP delegation coverage.
"""
from __future__ import annotations

from dataclasses import dataclass
from datetime import datetime, timezone
from uuid import UUID

from fastapi import HTTPException

from .domain.access import permits
from .knowledge_artifacts import (
    AdoptionPolicyError,
    _raise_detached,
    canonical_json_sha256,
)

AUDIENCE_SCHEMA = 'adoption-audience-v1'
MAX_DEPTH = 8
_ROLE_RANK = {'viewer': 1, 'editor': 2, 'owner': 3}
_MCP_SCOPES = frozenset({'read', 'search', 'links'})


@dataclass(frozen=True)
class AudienceReview:
    snapshot: dict
    digest: str
    declassification_required: bool
    summary: dict


def _stale(detail: str) -> None:
    _raise_detached(AdoptionPolicyError('precondition_stale', detail, status_code=409))


def _denied(detail: str) -> None:
    _raise_detached(AdoptionPolicyError('write_denied', detail, status_code=403))


def _canonical_id(value: object) -> str:
    try:
        parsed = str(UUID(str(value)))
    except (ValueError, TypeError, AttributeError):
        _stale('Audience coverage could not be verified; renewed preview required')
        raise  # pragma: no cover
    if parsed != str(value):
        _stale('Audience coverage could not be verified; renewed preview required')
    return parsed


def _iso(value) -> str | None:
    if value is None:
        return None
    if hasattr(value, 'astimezone'):
        return value.astimezone(timezone.utc).isoformat()
    _stale('Audience coverage could not be verified; renewed preview required')
    return None  # pragma: no cover


def _walk_closure(c, workspace_id: str, artifact_id: str, artifact_version: int):
    """Walk pinned artifact_dependencies with artifact_service closure bounds."""
    from .artifact_service import MAX_NODES, MAX_SOURCES, RULE, SCHEMA
    seen: set[tuple[str, int]] = set()
    memo: dict[tuple[str, int], tuple[dict, set, int]] = {}

    def visit(aid: str, number: int, path: tuple[str, ...]):
        if aid in path or len(path) >= MAX_DEPTH:
            _stale('Derived artifact dependency closure is invalid; renewed preview required')
        key = (aid, number)
        if key in memo:
            sources, nodes, height = memo[key]
            if len(path) + height > MAX_DEPTH or any(node[0] in path for node in nodes):
                _stale('Derived artifact dependency closure is invalid; renewed preview required')
            return sources, nodes, height
        if len(seen) >= MAX_NODES:
            _stale('Derived artifact dependency closure exceeds limits; renewed preview required')
        head = c.execute(
            'SELECT version,status FROM artifact_heads WHERE workspace_id=%s AND artifact_id=%s',
            (workspace_id, aid),
        ).fetchone()
        if not head or head['status'] != 'current' or int(head['version']) != number:
            _stale('Derived artifact dependency changed; renewed preview required')
        row = c.execute(
            '''SELECT rule_version,schema_version,payload,payload_sha256
               FROM artifact_versions
               WHERE workspace_id=%s AND artifact_id=%s AND version=%s''',
            (workspace_id, aid, number),
        ).fetchone()
        if (
            not row
            or row['rule_version'] != RULE
            or row['schema_version'] != SCHEMA
            or not isinstance(row['payload'], dict)
            or canonical_json_sha256(row['payload']) != row['payload_sha256']
        ):
            _stale('Derived artifact dependency is unavailable; renewed preview required')
        sources: dict[str, tuple[int, str, str]] = {}
        for source in c.execute(
            '''SELECT note_id,revision,content_sha256,projection_sha256
               FROM artifact_sources
               WHERE workspace_id=%s AND artifact_id=%s AND version=%s
               ORDER BY note_id''',
            (workspace_id, aid, number),
        ).fetchall():
            nid = _canonical_id(source['note_id'])
            revision = source['revision']
            content_sha256 = source['content_sha256']
            projection_sha256 = source['projection_sha256']
            if (
                type(revision) is not int or revision < 1
                or type(content_sha256) is not str or not content_sha256
                or type(projection_sha256) is not str or not projection_sha256
            ):
                _stale('Derived artifact dependency is unavailable; renewed preview required')
            entry = (revision, content_sha256, projection_sha256)
            if nid in sources and sources[nid] != entry:
                _stale('Derived artifact source closure is inconsistent; renewed preview required')
            sources[nid] = entry
        if not sources or len(sources) > MAX_SOURCES:
            _stale('Derived artifact source closure exceeds limits; renewed preview required')
        seen.add(key)
        nodes = {key}
        height = 1
        for dep in c.execute(
            '''SELECT dependency_id,dependency_version
               FROM artifact_dependencies
               WHERE workspace_id=%s AND artifact_id=%s AND version=%s
               ORDER BY dependency_id''',
            (workspace_id, aid, number),
        ).fetchall():
            dep_id = _canonical_id(dep['dependency_id'])
            dep_version = dep['dependency_version']
            if type(dep_version) is not int or dep_version < 1:
                _stale('Derived artifact dependency is invalid; renewed preview required')
            dep_sources, dep_nodes, dep_height = visit(dep_id, dep_version, path + (aid,))
            if not set(dep_sources) <= set(sources):
                _stale('Derived artifact dependency closure is incomplete; renewed preview required')
            for nid, entry in dep_sources.items():
                if sources.get(nid) != entry:
                    _stale('Derived artifact source closure is inconsistent; renewed preview required')
            height = max(height, 1 + dep_height)
            nodes |= dep_nodes
        if len(path) + height > MAX_DEPTH:
            _stale('Derived artifact dependency depth exceeds limits; renewed preview required')
        memo[key] = (sources, nodes, height)
        return sources, nodes, height

    sources, nodes, _height = visit(artifact_id, artifact_version, ())
    if len(nodes) > MAX_NODES:
        _stale('Derived artifact dependency closure exceeds limits; renewed preview required')
    return sources


def _live_path(notes: dict, note_id: str, *, require_unrestricted: bool) -> bool:
    seen: set[str] = set()
    current: str | None = note_id
    while current is not None:
        if current in seen:
            return False
        node = notes.get(current)
        if not node or node['deleted']:
            return False
        if require_unrestricted and node['restricted']:
            return False
        seen.add(current)
        current = node['parent_id']
    return True


def _path_entries(notes: dict, grants: dict, note_id: str) -> tuple[list[dict], bool]:
    entries: list[dict] = []
    seen: set[str] = set()
    current: str | None = note_id
    while current is not None:
        if current in seen:
            return entries, False
        node = notes.get(current)
        if not node or node['deleted']:
            return entries, False
        seen.add(current)
        entries.append({
            'note_id': current,
            'restricted': bool(node['restricted']),
            'grants': sorted(
                f'{kind}:{subject}' for kind, subject in grants.get(current, set())
            ),
        })
        current = node['parent_id']
    return entries, True


def _scope_label(channel: dict) -> dict:
    if channel['kind'] == 'share_link':
        return {
            'kind': 'share_link',
            'scope_type': channel['scope_type'],
            'access_mode': channel['access_mode'],
            'role': channel['role'],
            'expires': channel['expires'],
        }
    return {
        'kind': 'mcp_delegation',
        'scope_type': channel['scope_type'],
        'role': channel['role'],
        'scopes': channel['scopes'],
        'expires': channel['expires'],
    }


def _collect_audience(c, workspace_id: str, focus_ids, *, strict: bool) -> dict:
    """Compute live readers, writers, channels and optional review details once."""
    wid = _canonical_id(workspace_id) if strict else str(workspace_id)
    focus = tuple(focus_ids)

    notes: dict[str, dict] = {}
    for row in c.execute(
        'SELECT id,parent_id,restricted,deleted FROM notes WHERE workspace_id=%s',
        (wid,),
    ).fetchall():
        nid = _canonical_id(row['id']) if strict else str(row['id'])
        notes[nid] = {
            'parent_id': str(row['parent_id']) if row['parent_id'] else None,
            'restricted': bool(row['restricted']),
            'deleted': bool(row['deleted']),
        }
    if strict:
        for nid in focus:
            node = notes.get(nid)
            if not node or node['deleted']:
                _stale('Canonical source or target changed; renewed preview required')

    members: dict[str, str] = {}
    for row in c.execute(
        '''SELECT m.user_id,m.role FROM workspace_members m
           JOIN app_users u ON u.id=m.user_id
           WHERE m.workspace_id=%s AND NOT u.disabled''',
        (wid,),
    ).fetchall():
        uid = _canonical_id(row['user_id']) if strict else str(row['user_id'])
        role = row['role']
        if role not in _ROLE_RANK:
            if strict:
                _stale('Audience coverage could not be verified; renewed preview required')
            continue
        members[uid] = role

    groups: dict[str, set[str]] = {}
    for row in c.execute(
        'SELECT group_id,user_id FROM group_members WHERE workspace_id=%s',
        (wid,),
    ).fetchall():
        gid = _canonical_id(row['group_id']) if strict else str(row['group_id'])
        groups.setdefault(str(row['user_id']), set()).add(gid)

    grants: dict[str, set[tuple[str, str]]] = {}
    for row in c.execute(
        '''SELECT g.note_id,g.subject_kind,g.subject_id FROM note_grants g
           JOIN notes n ON n.id=g.note_id
           WHERE n.workspace_id=%s''',
        (wid,),
    ).fetchall():
        kind = row['subject_kind']
        if kind not in ('user', 'group'):
            if strict:
                _stale('Audience coverage could not be verified; renewed preview required')
            continue
        subject = _canonical_id(row['subject_id']) if strict else str(row['subject_id'])
        grants.setdefault(str(row['note_id']), set()).add((kind, subject))

    shares: dict[tuple[str, str], str] = {}
    for row in c.execute(
        '''SELECT s.note_id,s.user_id,s.role FROM note_shares s
           JOIN notes n ON n.id=s.note_id
           JOIN app_users u ON u.id=s.user_id
           WHERE n.workspace_id=%s AND NOT n.deleted AND NOT u.disabled''',
        (wid,),
    ).fetchall():
        role = row['role']
        if role not in ('viewer', 'editor'):
            if strict:
                _stale('Audience coverage could not be verified; renewed preview required')
            continue
        shares[(str(row['note_id']), str(row['user_id']))] = role

    channels: dict[str, list[dict]] = {nid: [] for nid in focus}
    for row in c.execute(
        '''SELECT id,scope_type,note_id,access_mode,role,expires
           FROM share_links
           WHERE workspace_id=%s AND NOT revoked AND (expires IS NULL OR expires>now())
           ORDER BY id''',
        (wid,),
    ).fetchall():
        scope_type = row['scope_type']
        access_mode = row['access_mode']
        role = row['role']
        link_id = _canonical_id(row['id']) if strict else str(row['id'])
        expires = _iso(row['expires'])
        if (
            scope_type not in ('note', 'workspace')
            or access_mode not in ('public_read', 'invite')
            or role not in ('viewer', 'editor')
            or (access_mode == 'public_read' and role != 'viewer')
        ):
            if strict:
                _stale('Audience coverage could not be verified; renewed preview required')
            continue
        scoped_note = str(row['note_id']) if row['note_id'] else None
        if scope_type == 'note' and scoped_note is None:
            if strict:
                _stale('Audience coverage could not be verified; renewed preview required')
            continue
        for nid in focus:
            if scope_type == 'note':
                covered = scoped_note == nid and _live_path(
                    notes, nid, require_unrestricted=False
                )
            else:
                covered = _live_path(notes, nid, require_unrestricted=True)
            if not covered:
                continue
            channels[nid].append({
                'kind': 'share_link',
                'link_id': link_id,
                'scope_type': scope_type,
                'access_mode': access_mode,
                'role': role,
                'expires': expires,
            })

    token_defs: list[dict] = []
    for row in c.execute(
        '''SELECT t.id,t.workspace_id,t.issuer_id,t.note_ids,t.scopes,t.scope_type,t.expires
           FROM mcp_tokens t
           JOIN app_users u ON u.id=t.issuer_id AND NOT u.disabled
           JOIN workspace_members m
             ON m.workspace_id=t.workspace_id AND m.user_id=t.issuer_id
           WHERE NOT t.revoked AND t.expires>now()
             AND (t.workspace_id=%s OR (t.scope_type='notes' AND t.note_ids && %s::uuid[]))
           ORDER BY t.id''',
        (wid, list(focus)),
    ).fetchall():
        token_id = _canonical_id(row['id']) if strict else str(row['id'])
        token_workspace_id = (
            _canonical_id(row['workspace_id']) if strict else str(row['workspace_id'])
        )
        issuer_id = _canonical_id(row['issuer_id']) if strict else str(row['issuer_id'])
        scope_type = row['scope_type']
        scopes = row['scopes']
        if (
            scope_type not in ('notes', 'workspace')
            or not isinstance(scopes, list)
            or any(type(item) is not str for item in scopes)
        ):
            if strict:
                _stale('Audience coverage could not be verified; renewed preview required')
            continue
        unknown_scopes = sorted({item for item in scopes if item not in _MCP_SCOPES})
        known_scopes = sorted({item for item in scopes if item in _MCP_SCOPES})
        if strict:
            if not unknown_scopes and not known_scopes:
                continue
        elif not known_scopes:
            continue
        allowlist: tuple[str, ...] | None = None
        if scope_type == 'notes':
            raw_ids = row['note_ids']
            if not isinstance(raw_ids, list):
                if strict:
                    _stale('Audience coverage could not be verified; renewed preview required')
                continue
            if strict:
                allowlist = tuple(sorted(_canonical_id(item) for item in raw_ids))
            else:
                allowlist = tuple(sorted(str(item) for item in raw_ids))
        token_defs.append({
            'token_id': token_id,
            'workspace_id': token_workspace_id,
            'issuer_id': issuer_id,
            'scope_type': scope_type,
            'scopes': known_scopes,
            'unknown_scopes': unknown_scopes,
            'note_allowlist': allowlist,
            'expires': _iso(row['expires']),
        })

    reader_details: dict[str, list[dict]] = {}
    reader_sets: dict[str, set[str]] = {}
    writer_sets: dict[str, set[str]] = {}
    detail_sets: dict[str, dict] = {}
    for nid in focus:
        node = notes.get(nid)
        if not node or node['deleted']:
            if strict:
                _stale('Canonical source or target changed; renewed preview required')
            reader_details[nid] = []
            reader_sets[nid] = set()
            writer_sets[nid] = set()
            detail_sets[nid] = {'share_roles': {}, 'path': []}
            continue
        path, valid_path = _path_entries(notes, grants, nid)
        ancestors = [
            {
                'restricted': entry['restricted'],
                'subjects': grants.get(entry['note_id'], set()),
            }
            for entry in path
        ]
        candidates = set(members)
        candidates.update(uid for (share_note, uid) in shares if share_note == nid)
        details: list[dict] = []
        readers: set[str] = set()
        writers: set[str] = set()
        for uid in sorted(candidates):
            member_role = members.get(uid)
            share_role = shares.get((nid, uid))
            user_groups = groups.get(uid, set())
            workspace_read = False
            workspace_write = False
            workspace_role = None
            if member_role:
                if member_role == 'owner':
                    if permits('owner', uid, user_groups, [], 'read'):
                        workspace_read = True
                        workspace_write = permits('owner', uid, user_groups, [], 'write')
                        workspace_role = 'owner'
                elif valid_path and permits(member_role, uid, user_groups, ancestors, 'read'):
                    workspace_read = True
                    workspace_write = permits(member_role, uid, user_groups, ancestors, 'write')
                    workspace_role = member_role
            share_read = share_role in ('viewer', 'editor')
            share_write = share_role == 'editor'
            if not (workspace_read or share_read):
                continue
            readers.add(uid)
            if workspace_write or share_write:
                writers.add(uid)
            if strict:
                roles = [role for role in (workspace_role, share_role) if role in _ROLE_RANK]
                role = max(roles, key=lambda item: _ROLE_RANK[item]) if roles else 'viewer'
                details.append({
                    'user_id': uid,
                    'role': role,
                    'workspace_role': workspace_role,
                    'direct_share_role': share_role,
                    'groups': sorted(user_groups),
                    'path': path,
                    'restricted_path': any(entry['restricted'] for entry in path),
                })
        reader_details[nid] = details if strict else []
        reader_sets[nid] = readers
        writer_sets[nid] = writers
        detail_sets[nid] = {
            'share_roles': {
                uid: role for (share_note, uid), role in shares.items()
                if share_note == nid
            },
            'path': path,
        }

    for token in token_defs:
        issuer_id = token['issuer_id']
        covered_ids: list[str] = []
        for nid in focus:
            node = notes.get(nid)
            if not strict and (not node or node['deleted']):
                continue
            if token['scope_type'] == 'workspace':
                covered = (
                    token['workspace_id'] == wid
                    and issuer_id in reader_sets[nid]
                )
            else:
                allowlist = token['note_allowlist'] or ()
                if token['workspace_id'] == wid:
                    issuer_reads = issuer_id in reader_sets[nid]
                else:
                    issuer_reads = (nid, issuer_id) in shares
                covered = nid in allowlist and issuer_reads
            if covered:
                covered_ids.append(nid)
        if token['unknown_scopes']:
            if strict and covered_ids:
                _stale('Audience coverage could not be verified; renewed preview required')
            continue
        if not covered_ids:
            continue
        for nid in covered_ids:
            channels[nid].append({
                'kind': 'mcp_delegation',
                'token_id': token['token_id'],
                'token_workspace_id': token['workspace_id'],
                'issuer_id': issuer_id,
                'scope_type': token['scope_type'],
                'role': 'viewer',
                'scopes': list(token['scopes']),
                'note_allowlist': (
                    list(token['note_allowlist'])
                    if token['note_allowlist'] is not None
                    else None
                ),
                'expires': token['expires'],
            })

    return {
        'workspace_id': wid,
        'reader_details': reader_details,
        'reader_sets': reader_sets,
        'writer_sets': writer_sets,
        'detail_sets': detail_sets,
        'channels': channels,
        'shares': shares,
    }


def review_adoption_audience(
    c,
    *,
    scope,
    workspace_id: str,
    artifact_id: str,
    artifact_version: int,
    target_note_id: str,
) -> AudienceReview:
    """Compute live source intersection, target reach and declassification need."""
    wid = _canonical_id(workspace_id)
    aid = _canonical_id(artifact_id)
    target = _canonical_id(target_note_id)
    if (
        type(artifact_version) is not int or artifact_version < 1
        or scope.principal.workspace_id != wid
    ):
        _stale('Audience coverage could not be verified; renewed preview required')
    leaf_sources = _walk_closure(c, wid, aid, artifact_version)
    leaf_ids = tuple(sorted(leaf_sources))
    if not leaf_ids:
        _stale('Derived artifact source closure is empty; renewed preview required')

    readable = set(scope.ids(c, 'read'))
    if not set(leaf_ids) <= readable:
        _denied('Live access to every supporting source is required')
    writable = set(scope.ids(c, 'write'))
    if target not in writable:
        _denied('Live write permission on target note is required')

    focus_ids = tuple(sorted(set(leaf_ids) | {target}))
    collected = _collect_audience(c, wid, focus_ids, strict=True)
    reader_details = collected['reader_details']
    reader_sets = collected['reader_sets']
    writer_sets = collected['writer_sets']
    channels = collected['channels']

    common_readers = set.intersection(*(reader_sets[nid] for nid in leaf_ids))
    target_readers = reader_sets[target]
    added_readers = target_readers - common_readers
    common_writers = set.intersection(*(writer_sets[nid] for nid in leaf_ids))
    target_writers = writer_sets[target]
    added_editors = target_writers - common_writers

    channel_hashes: dict[str, list[tuple[str, dict]]] = {}
    for nid in focus_ids:
        ordered = sorted(channels[nid], key=canonical_json_sha256)
        channel_hashes[nid] = [
            (canonical_json_sha256(channel), channel) for channel in ordered
        ]
    common_channel_ids = set.intersection(*(
        {item[0] for item in channel_hashes[nid]} for nid in leaf_ids
    ))
    target_channel_items = channel_hashes[target]
    added_channels = [
        channel for digest, channel in target_channel_items
        if digest not in common_channel_ids
    ]
    declassification_required = bool(
        added_readers or added_editors or added_channels
    )

    snapshot = {
        'schema_version': AUDIENCE_SCHEMA,
        'workspace_id': wid,
        'artifact_id': aid,
        'artifact_version': artifact_version,
        'source_note_ids': list(leaf_ids),
        'sources': [
            {
                'note_id': nid,
                'readers': reader_details[nid],
                'channels': [channel for _digest, channel in channel_hashes[nid]],
            }
            for nid in leaf_ids
        ],
        'target': {
            'note_id': target,
            'readers': reader_details[target],
            'channels': [channel for _digest, channel in target_channel_items],
        },
        'common_reader_ids': sorted(common_readers),
        'added_reader_ids': sorted(added_readers),
        'common_writer_ids': sorted(common_writers),
        'added_editor_ids': sorted(added_editors),
        'added_channels': added_channels,
        'declassification_required': declassification_required,
    }
    summary = {
        'source_common_readers': len(common_readers),
        'target_readers': len(target_readers),
        'added_readers': len(added_readers),
        'added_editors': len(added_editors),
        'added_link_scopes': [
            _scope_label(channel)
            for channel in sorted(added_channels, key=canonical_json_sha256)
        ],
        'public_read': any(
            channel['kind'] == 'share_link'
            and channel['access_mode'] == 'public_read'
            for _digest, channel in target_channel_items
        ),
    }
    return AudienceReview(
        snapshot=snapshot,
        digest=canonical_json_sha256(snapshot),
        declassification_required=declassification_required,
        summary=summary,
    )




def channel_key(channel: object):
    """Stable identity for a channel snapshot or live channel."""
    if not isinstance(channel, dict):
        return None
    kind = channel.get('kind')
    if kind == 'share_link':
        link_id = channel.get('link_id')
        return ('share_link', str(link_id)) if link_id is not None else None
    if kind == 'mcp_delegation':
        token_id = channel.get('token_id')
        return ('mcp_delegation', str(token_id)) if token_id is not None else None
    return None


def channels_by_key(items):
    if not isinstance(items, list):
        return None
    result = {}
    for item in items:
        key = channel_key(item)
        if key is None:
            return None
        result[key] = item
    return result


def _expiry_value(value):
    if value is None:
        return None
    if isinstance(value, datetime):
        if value.tzinfo is None:
            return value.replace(tzinfo=timezone.utc)
        return value.astimezone(timezone.utc)
    if isinstance(value, str):
        try:
            parsed = datetime.fromisoformat(value.replace('Z', '+00:00'))
        except ValueError:
            return False
        if parsed.tzinfo is None:
            return parsed.replace(tzinfo=timezone.utc)
        return parsed.astimezone(timezone.utc)
    return False


def _expiry_within(current, allowed):
    current_expiry = _expiry_value(current)
    allowed_expiry = _expiry_value(allowed)
    if current_expiry is False or allowed_expiry is False:
        return False
    if allowed_expiry is None:
        return True
    if current_expiry is None:
        return False
    return current_expiry <= allowed_expiry


def channel_within(current, allowed):
    """True when the current channel capability is no broader than allowed."""
    if not isinstance(current, dict) or not isinstance(allowed, dict):
        return False
    if channel_key(current) is None or channel_key(current) != channel_key(allowed):
        return False
    kind = current.get('kind')
    if current.get('scope_type') != allowed.get('scope_type'):
        return False
    current_role = _ROLE_RANK.get(current.get('role'))
    allowed_role = _ROLE_RANK.get(allowed.get('role'))
    if current_role is None or allowed_role is None or current_role > allowed_role:
        return False
    if not _expiry_within(current.get('expires'), allowed.get('expires')):
        return False
    if kind == 'share_link':
        return (
            current.get('access_mode') == allowed.get('access_mode')
            and (current.get('access_mode') != 'public_read'
                 or current.get('role') == 'viewer')
        )
    if kind == 'mcp_delegation':
        current_scopes = current.get('scopes')
        allowed_scopes = allowed.get('scopes')
        if not isinstance(current_scopes, list) or not isinstance(allowed_scopes, list):
            return False
        if not set(current_scopes) <= set(allowed_scopes):
            return False
        current_allow = current.get('note_allowlist')
        allowed_allow = allowed.get('note_allowlist')
        if allowed_allow is None:
            if current_allow is not None and not isinstance(current_allow, list):
                return False
        else:
            if not isinstance(allowed_allow, list) or not isinstance(current_allow, list):
                return False
            if not set(current_allow) <= set(allowed_allow):
                return False
        for field in ('issuer_id', 'token_workspace_id'):
            if (
                field in allowed and field in current
                and str(current[field]) != str(allowed[field])
            ):
                return False
        return True
    return False


def live_audience(c, workspace_id: str, focus_ids) -> dict:
    """Compute live readers, writers and channels for the requested notes."""
    focus = tuple(dict.fromkeys(str(nid) for nid in focus_ids))
    if not focus:
        return {}
    collected = _collect_audience(c, workspace_id, focus, strict=False)
    result = {}
    for nid in focus:
        channels = channels_by_key(collected['channels'].get(nid) or []) or {}
        result[nid] = {
            'readers': collected['reader_sets'].get(nid, set()),
            'writers': collected['writer_sets'].get(nid, set()),
            'channels': channels,
            'share_roles': collected['detail_sets'].get(nid, {}).get('share_roles', {}),
        }
    return result


def _shared_audience_cache_allowed(c) -> bool:
    row = c.execute(
        '''SELECT current_setting('track_counts')='on' AS enabled,
                  EXISTS(
                    SELECT 1 FROM pg_stat_xact_user_tables
                    WHERE schemaname=current_schema()
                      AND (n_tup_ins>0 OR n_tup_upd>0 OR n_tup_del>0)
                  ) AS changed'''
    ).fetchone()
    return bool(row and row['enabled'] is True and row['changed'] is not True)


def _cached_live_audience(c, principal, workspace_id: str, focus_ids) -> dict:
    """Reuse one committed live audience snapshot within ordinary-save checks.

    Reuse only occurs in read-only transactions keyed by the global
    access_version bumped by every policy/note trigger; cached channels with
    expiry remain valid only until that expiry. Mutation pre/post audiences are
    always computed freshly per transaction.
    """
    focus = tuple(dict.fromkeys(str(nid) for nid in focus_ids))
    shared = _shared_audience_cache_allowed(c)
    version_row = c.execute(
        'SELECT version, now() AS current_time FROM access_version WHERE id=1'
    ).fetchone()
    version = version_row['version'] if version_row else None
    current_time = version_row['current_time'] if version_row else None
    cache = getattr(principal, '_graphstead_adoption_audience_cache', None) if shared else None
    key = (str(workspace_id), version, tuple(sorted(focus)))
    if version is not None and cache is not None and key in cache:
        cached, valid_until = cache[key]
        if valid_until is None or (current_time is not None and current_time < valid_until):
            return cached
    audience = live_audience(c, workspace_id, focus)
    if shared and version is not None and current_time is not None:
        expiries = []
        cacheable = True
        for info in audience.values():
            for channel in (info.get('channels') or {}).values():
                raw_expiry = channel.get('expires')
                if raw_expiry is None:
                    continue
                parsed_expiry = _expiry_value(raw_expiry)
                if parsed_expiry is None or parsed_expiry is False:
                    cacheable = False
                    break
                expiries.append(parsed_expiry)
            if not cacheable:
                break
        if cacheable:
            valid_until = min(expiries) if expiries else None
            if valid_until is None or current_time < valid_until:
                if cache is None:
                    cache = {}
                    object.__setattr__(principal, '_graphstead_adoption_audience_cache', cache)
                cache[key] = (audience, valid_until)
    return audience


CONTINUING_POLICY_DETAIL = 'Adopted note audience change requires explicit declassification'
_REDEMPTION_ATTR = '_graphstead_adoption_invite_redemption'


def _policy_connection(c):
    # Real psycopg connections expose .info; disposable SQL wrappers expose
    # .connection. Minimal in-memory doubles carry no adoption schema.
    return hasattr(c, 'info') or hasattr(c, 'connection')


def _receipts_exist(c, workspace_id):
    return bool(c.execute(
        '''SELECT 1 FROM knowledge_adoption_confirmations
           WHERE workspace_id=%s AND status='committed' LIMIT 1''',
        (str(workspace_id),),
    ).fetchone())


def _receipts_for_workspace(c, workspace_id, target_ids=None):
    sql = '''SELECT workspace_id,user_id,target_note_id,derived_artifact_id,
                    derived_artifact_version,confirmation_digest,expected_revision,
                    audience_diff_digest,audience_snapshot
             FROM knowledge_adoption_confirmations
             WHERE workspace_id=%s AND status='committed' '''
    params = [str(workspace_id)]
    if target_ids is not None:
        if not target_ids:
            return []
        sql += 'AND target_note_id=ANY(%s::uuid[]) '
        params.append([str(nid) for nid in target_ids])
    sql += 'ORDER BY target_note_id,committed_at,confirmation_digest'
    return c.execute(sql, params).fetchall()


def _receipts_for_targets(c, target_ids):
    if not target_ids:
        return []
    return c.execute(
        '''SELECT workspace_id,user_id,target_note_id,audience_snapshot
           FROM knowledge_adoption_confirmations
           WHERE status='committed' AND target_note_id=ANY(%s::uuid[])
           ORDER BY target_note_id,committed_at,confirmation_digest''',
        ([str(nid) for nid in target_ids],),
    ).fetchall()


def _canonical_snapshot_id(value):
    if not isinstance(value, str):
        return None
    try:
        parsed = str(UUID(value))
    except (ValueError, TypeError, AttributeError):
        return None
    return parsed if parsed == value else None


def _snapshot_sources(snapshot):
    if not isinstance(snapshot, dict):
        return None
    raw = snapshot.get('source_note_ids')
    if not isinstance(raw, list) or not raw:
        return None
    result = []
    for item in raw:
        parsed = _canonical_snapshot_id(item)
        if parsed is None or parsed in result:
            return None
        result.append(parsed)
    return result


def _snapshot_id_set(value):
    if not isinstance(value, list):
        return None
    result = set()
    for item in value:
        parsed = _canonical_snapshot_id(item)
        if parsed is None:
            return None
        result.add(parsed)
    return result


def _snapshot_target_baseline(snapshot):
    empty = {'readers': set(), 'writers': set(), 'channels': {}}
    if not isinstance(snapshot, dict):
        return empty
    target = snapshot.get('target')
    if not isinstance(target, dict):
        return empty
    readers = set()
    writers = set()
    details = target.get('readers')
    if not isinstance(details, list):
        return empty
    for detail in details:
        if not isinstance(detail, dict):
            continue
        uid = _canonical_snapshot_id(detail.get('user_id'))
        if uid is None:
            continue
        readers.add(uid)
        if (
            detail.get('role') in ('editor', 'owner')
            or detail.get('workspace_role') in ('editor', 'owner')
            or detail.get('direct_share_role') == 'editor'
        ):
            writers.add(uid)
    channels = channels_by_key(target.get('channels'))
    if channels is None:
        channels = {}
    return {'readers': readers, 'writers': writers, 'channels': channels}


def _common_audience(audience, source_ids):
    if not source_ids:
        return set(), set(), {}
    reader_sets = []
    writer_sets = []
    channel_maps = []
    for sid in source_ids:
        info = audience.get(sid)
        if not isinstance(info, dict):
            return set(), set(), {}
        reader_sets.append(info.get('readers') or set())
        writer_sets.append(info.get('writers') or set())
        channel_maps.append(info.get('channels') or {})
    common_readers = set.intersection(*reader_sets)
    common_writers = set.intersection(*writer_sets)
    common_channels = {}
    if channel_maps:
        first = channel_maps[0]
        for key, cap in first.items():
            if all(
                key in mapping
                and channel_within(mapping[key], cap)
                and channel_within(cap, mapping[key])
                for mapping in channel_maps[1:]
            ):
                common_channels[key] = cap
    return common_readers, common_writers, common_channels


def _workspace_owner_ids(c, workspace_id):
    return {
        str(row['user_id'])
        for row in c.execute(
            "SELECT user_id FROM workspace_members WHERE workspace_id=%s AND role='owner'",
            (str(workspace_id),),
        ).fetchall()
    }


def _mutation_requires_policy(c):
    row = c.execute(
        '''SELECT current_setting('track_counts')='on' AS enabled,
                  ARRAY(
                    SELECT relname FROM pg_stat_xact_user_tables
                    WHERE schemaname=current_schema()
                      AND (n_tup_ins>0 OR n_tup_upd>0 OR n_tup_del>0)
                  ) AS tables''',
    ).fetchone()
    if not row or row['enabled'] is not True:
        return True
    touched = {str(name) for name in (row['tables'] or [])}
    acl_tables = {
        'app_users', 'workspace_members', 'workspace_groups', 'group_members',
        'note_grants', 'note_shares', 'share_links', 'mcp_tokens',
    }
    if touched & acl_tables:
        return True
    if 'notes' not in touched:
        return False
    # Ordinary committed note saves also write versions/jobs. Moves, permission
    # changes and metadata-only note updates do not.
    return not bool(touched & {'versions', 'version_metadata', 'jobs'})


def capture_direct_mutation_state(scope, c):
    """Compatibility shim; managed mutations capture pre-state from committed rows."""
    return False


def validate_continuing_mutation(scope, c, db_factory=None):
    """Reject widening an adopted target beyond common plus confirmed additions."""
    if not _policy_connection(c):
        return
    wid = str(scope.principal.workspace_id)
    if not _receipts_exist(c, wid):
        return
    if not _mutation_requires_policy(c):
        return
    receipts = _receipts_for_workspace(c, wid)
    if not receipts:
        return
    focus = set()
    for row in receipts:
        focus.add(str(row['target_note_id']))
        sources = _snapshot_sources(row['audience_snapshot'])
        if sources is not None:
            focus.update(sources)
    if db_factory is None:
        raise HTTPException(503, 'Service temporarily unavailable')
    with db_factory() as pre_c:
        pre_audience = live_audience(pre_c, wid, sorted(focus))
    audience = live_audience(c, wid, sorted(focus))
    owners = _workspace_owner_ids(c, wid)
    redemption = getattr(c, _REDEMPTION_ATTR, {})
    redeemed_readers = (
        redemption.get('readers', set()) if isinstance(redemption, dict) else set()
    )
    redeemed_writers = (
        redemption.get('writers', set()) if isinstance(redemption, dict) else set()
    )
    for row in receipts:
        target = str(row['target_note_id'])
        snap = row['audience_snapshot']
        post = audience.get(target) or {
            'readers': set(), 'writers': set(), 'channels': {}, 'share_roles': {},
        }
        pre_target = pre_audience.get(target)
        if pre_target is None:
            pre_target = _snapshot_target_baseline(snap)
        sources = _snapshot_sources(snap)
        confirmed_readers = (
            _snapshot_id_set(snap.get('added_reader_ids')) if isinstance(snap, dict) else None
        )
        confirmed_editors = (
            _snapshot_id_set(snap.get('added_editor_ids')) if isinstance(snap, dict) else None
        )
        confirmed_channels = (
            channels_by_key(snap.get('added_channels')) if isinstance(snap, dict) else None
        )
        if (
            sources is None or confirmed_readers is None
            or confirmed_editors is None or confirmed_channels is None
        ):
            common_readers, common_writers, common_channels = set(), set(), {}
            confirmed_readers, confirmed_editors, confirmed_channels = set(), set(), {}
        else:
            common_readers, common_writers, common_channels = _common_audience(
                audience, sources,
            )
        newly_readers = set(post['readers']) - set(pre_target['readers'])
        if newly_readers - (common_readers | confirmed_readers | owners | redeemed_readers):
            raise HTTPException(409, CONTINUING_POLICY_DETAIL)
        newly_writers = set(post['writers']) - set(pre_target['writers'])
        if newly_writers - (common_writers | confirmed_editors | owners | redeemed_writers):
            raise HTTPException(409, CONTINUING_POLICY_DETAIL)
        for key, cap in (post.get('channels') or {}).items():
            pre_cap = (pre_target.get('channels') or {}).get(key)
            if pre_cap is not None and channel_within(cap, pre_cap):
                continue
            common_cap = common_channels.get(key)
            if common_cap is not None and channel_within(cap, common_cap):
                continue
            confirmed_cap = confirmed_channels.get(key)
            if confirmed_cap is not None and channel_within(cap, confirmed_cap):
                continue
            raise HTTPException(409, CONTINUING_POLICY_DETAIL)


def _receipt_invalid(snapshot):
    return not isinstance(snapshot, dict) or _snapshot_sources(snapshot) is None


def _receipt_allows_principal(c, audience, receipt, uid, action, token_id, owners):
    if uid in owners and not token_id:
        return True
    snap = receipt['audience_snapshot']
    if _receipt_invalid(snap):
        return False
    sources = _snapshot_sources(snap)
    confirmed_readers = _snapshot_id_set(snap.get('added_reader_ids'))
    confirmed_editors = _snapshot_id_set(snap.get('added_editor_ids'))
    confirmed_channels = channels_by_key(snap.get('added_channels'))
    if confirmed_readers is None or confirmed_editors is None or confirmed_channels is None:
        return False
    common_readers, common_writers, common_channels = _common_audience(audience, sources)
    target_id = str(receipt['target_note_id'])
    target_info = audience.get(target_id) or {
        'readers': set(), 'writers': set(), 'channels': {}, 'share_roles': {},
    }
    readers_allowed = uid in common_readers or uid in confirmed_readers
    writers_allowed = uid in common_writers or uid in confirmed_editors
    if not readers_allowed or (action == 'write' and not writers_allowed):
        share_role = (target_info.get('share_roles') or {}).get(uid)
        if share_role in ('viewer', 'editor'):
            needed_rank = 2 if share_role == 'editor' else 1
            for key, cap in (target_info.get('channels') or {}).items():
                if (
                    cap.get('kind') != 'share_link'
                    or cap.get('access_mode') != 'invite'
                    or cap.get('scope_type') != 'note'
                    or cap.get('role') not in ('viewer', 'editor')
                    or (2 if cap.get('role') == 'editor' else 1) < needed_rank
                ):
                    continue
                allowed_channel = (
                    key in common_channels and channel_within(cap, common_channels[key])
                ) or (
                    key in confirmed_channels and channel_within(cap, confirmed_channels[key])
                )
                if allowed_channel:
                    readers_allowed = True
                    if share_role == 'editor' and cap.get('role') == 'editor':
                        writers_allowed = True
                    break
    if not readers_allowed:
        return False
    if action == 'write' and not writers_allowed:
        return False
    if token_id:
        token_key = ('mcp_delegation', str(token_id))
        target_channel = (target_info.get('channels') or {}).get(token_key)
        if target_channel is None:
            return False
        token_allowed = (
            token_key in common_channels
            and channel_within(target_channel, common_channels[token_key])
        ) or (
            token_key in confirmed_channels
            and channel_within(target_channel, confirmed_channels[token_key])
        )
        if not token_allowed:
            return False
    return True


def filter_adopted_targets(c, principal, candidate_ids, action):
    """Fail-closed read/write quarantine for adopted targets."""
    targets = [str(nid) for nid in candidate_ids]
    if not targets or not _policy_connection(c):
        return targets
    receipts = _receipts_for_targets(c, targets)
    if not receipts:
        return targets
    uid = str(principal.user_id)
    token_id = principal.token_id
    owners_by_workspace = {}
    by_target = {}
    by_workspace = {}
    for row in receipts:
        target = str(row['target_note_id'])
        wid = str(row['workspace_id'])
        by_target.setdefault(target, []).append(row)
        by_workspace.setdefault(wid, {}).setdefault(target, []).append(row)
    for wid in by_workspace:
        owners_by_workspace[wid] = _workspace_owner_ids(c, wid)
    audiences = {}
    for wid, target_map in by_workspace.items():
        if uid in owners_by_workspace[wid] and not token_id:
            continue
        focus = set(target_map)
        for target, rows in target_map.items():
            for row in rows:
                sources = _snapshot_sources(row['audience_snapshot'])
                if sources is not None:
                    focus.update(sources)
        audiences[wid] = _cached_live_audience(c, principal, wid, sorted(focus))
    result = []
    for target in targets:
        rows = by_target.get(target)
        if not rows:
            result.append(target)
            continue
        if all(
            _receipt_allows_principal(
                c,
                audiences.get(str(row['workspace_id']), {}),
                row,
                uid,
                action,
                token_id,
                owners_by_workspace.get(str(row['workspace_id']), set()),
            )
            for row in rows
        ):
            result.append(target)
    return result


def public_link_allowed_targets(c, workspace_id, link_row, candidate_ids):
    """Filter candidate notes exposed by a live share link through adoption policy."""
    candidates = [str(nid) for nid in candidate_ids]
    if not candidates or not _policy_connection(c):
        return candidates
    if not isinstance(link_row, dict) or link_row.get('revoked'):
        return []
    link_id = str(link_row['id'])
    wid = str(workspace_id)
    receipts = _receipts_for_workspace(c, wid, tuple(candidates))
    if not receipts:
        return candidates
    receipts_by_target = {}
    focus = set()
    for row in receipts:
        target = str(row['target_note_id'])
        receipts_by_target.setdefault(target, []).append(row)
        focus.add(target)
        sources = _snapshot_sources(row['audience_snapshot'])
        if sources is not None:
            focus.update(sources)
    audience = live_audience(c, wid, sorted(focus))
    key = ('share_link', link_id)
    result = []
    for candidate in candidates:
        rows = receipts_by_target.get(candidate)
        if not rows:
            result.append(candidate)
            continue
        allowed = True
        target_info = audience.get(candidate) or {
            'readers': set(), 'writers': set(), 'channels': {}, 'share_roles': {},
        }
        target_cap = (target_info.get('channels') or {}).get(key)
        for row in rows:
            snap = row['audience_snapshot']
            if _receipt_invalid(snap) or target_cap is None:
                allowed = False
                break
            sources = _snapshot_sources(snap)
            confirmed_channels = channels_by_key(snap.get('added_channels'))
            if sources is None or confirmed_channels is None:
                allowed = False
                break
            _, _, common_channels = _common_audience(audience, sources)
            if not (
                (key in common_channels and channel_within(target_cap, common_channels[key]))
                or (key in confirmed_channels and channel_within(target_cap, confirmed_channels[key]))
            ):
                allowed = False
                break
        if allowed:
            result.append(candidate)
    return result


def redeemable_invite_link(c, workspace_id, link_row, target_note_id):
    """Return whether an invite link channel is authorized for an adopted target."""
    if not _policy_connection(c):
        return True
    if not isinstance(link_row, dict):
        return False
    if link_row.get('scope_type') != 'note':
        return True
    allowed = public_link_allowed_targets(
        c, workspace_id, link_row, [str(target_note_id)],
    )
    return str(target_note_id) in allowed


def remember_redeemed_invite(c, user_id, role):
    if not _policy_connection(c):
        return
    current = getattr(c, _REDEMPTION_ATTR, None)
    if not isinstance(current, dict):
        current = {'readers': set(), 'writers': set()}
    current.setdefault('readers', set()).add(str(user_id))
    if role == 'editor':
        current.setdefault('writers', set()).add(str(user_id))
    try:
        setattr(c, _REDEMPTION_ATTR, current)
    except AttributeError:
        return
