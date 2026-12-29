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

from .artifact_service import MAX_NODES, MAX_SOURCES, RULE, SCHEMA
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

    notes: dict[str, dict] = {}
    for row in c.execute(
        'SELECT id,parent_id,restricted,deleted FROM notes WHERE workspace_id=%s',
        (wid,),
    ).fetchall():
        nid = _canonical_id(row['id'])
        notes[nid] = {
            'parent_id': str(row['parent_id']) if row['parent_id'] else None,
            'restricted': bool(row['restricted']),
            'deleted': bool(row['deleted']),
        }
    focus_ids = tuple(sorted(set(leaf_ids) | {target}))
    for nid in focus_ids:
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
        uid = _canonical_id(row['user_id'])
        role = row['role']
        if role not in _ROLE_RANK:
            _stale('Audience coverage could not be verified; renewed preview required')
        members[uid] = role

    groups: dict[str, set[str]] = {}
    for row in c.execute(
        'SELECT group_id,user_id FROM group_members WHERE workspace_id=%s',
        (wid,),
    ).fetchall():
        groups.setdefault(str(row['user_id']), set()).add(_canonical_id(row['group_id']))

    grants: dict[str, set[tuple[str, str]]] = {}
    for row in c.execute(
        '''SELECT g.note_id,g.subject_kind,g.subject_id FROM note_grants g
           JOIN notes n ON n.id=g.note_id
           WHERE n.workspace_id=%s''',
        (wid,),
    ).fetchall():
        kind = row['subject_kind']
        if kind not in ('user', 'group'):
            _stale('Audience coverage could not be verified; renewed preview required')
        grants.setdefault(str(row['note_id']), set()).add(
            (kind, _canonical_id(row['subject_id']))
        )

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
            _stale('Audience coverage could not be verified; renewed preview required')
        shares[(str(row['note_id']), str(row['user_id']))] = role

    link_rows = c.execute(
        '''SELECT id,scope_type,note_id,access_mode,role,expires
           FROM share_links
           WHERE workspace_id=%s AND NOT revoked AND (expires IS NULL OR expires>now())
           ORDER BY id''',
        (wid,),
    ).fetchall()
    channels: dict[str, list[dict]] = {nid: [] for nid in focus_ids}
    for row in link_rows:
        scope_type = row['scope_type']
        access_mode = row['access_mode']
        role = row['role']
        link_id = _canonical_id(row['id'])
        expires = _iso(row['expires'])
        if (
            scope_type not in ('note', 'workspace')
            or access_mode not in ('public_read', 'invite')
            or role not in ('viewer', 'editor')
            or (access_mode == 'public_read' and role != 'viewer')
        ):
            _stale('Audience coverage could not be verified; renewed preview required')
        scoped_note = str(row['note_id']) if row['note_id'] else None
        if scope_type == 'note' and scoped_note is None:
            _stale('Audience coverage could not be verified; renewed preview required')
        for nid in focus_ids:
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

    token_rows = c.execute(
        '''SELECT t.id,t.workspace_id,t.issuer_id,t.note_ids,t.scopes,t.scope_type,t.expires
           FROM mcp_tokens t
           JOIN app_users u ON u.id=t.issuer_id AND NOT u.disabled
           JOIN workspace_members m
             ON m.workspace_id=t.workspace_id AND m.user_id=t.issuer_id
           WHERE NOT t.revoked AND t.expires>now()
             AND (t.workspace_id=%s OR (t.scope_type='notes' AND t.note_ids && %s::uuid[]))
           ORDER BY t.id''',
        (wid, list(focus_ids)),
    ).fetchall()
    token_defs: list[dict] = []
    for row in token_rows:
        token_id = _canonical_id(row['id'])
        token_workspace_id = _canonical_id(row['workspace_id'])
        issuer_id = _canonical_id(row['issuer_id'])
        scope_type = row['scope_type']
        scopes = row['scopes']
        if (
            scope_type not in ('notes', 'workspace')
            or not isinstance(scopes, list)
            or any(type(item) is not str for item in scopes)
        ):
            _stale('Audience coverage could not be verified; renewed preview required')
        unknown_scopes = sorted({item for item in scopes if item not in _MCP_SCOPES})
        known_scopes = sorted({item for item in scopes if item in _MCP_SCOPES})
        if not unknown_scopes and not known_scopes:
            continue
        allowlist: tuple[str, ...] | None = None
        if scope_type == 'notes':
            raw_ids = row['note_ids']
            if not isinstance(raw_ids, list):
                _stale('Audience coverage could not be verified; renewed preview required')
            allowlist = tuple(sorted(_canonical_id(item) for item in raw_ids))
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
    for nid in focus_ids:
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
            roles = [role for role in (workspace_role, share_role) if role in _ROLE_RANK]
            role = max(roles, key=lambda item: _ROLE_RANK[item]) if roles else 'viewer'
            readers.add(uid)
            if workspace_write or share_write:
                writers.add(uid)
            details.append({
                'user_id': uid,
                'role': role,
                'workspace_role': workspace_role,
                'direct_share_role': share_role,
                'groups': sorted(user_groups),
                'path': path,
                'restricted_path': any(entry['restricted'] for entry in path),
            })
        reader_details[nid] = details
        reader_sets[nid] = readers
        writer_sets[nid] = writers

    for token in token_defs:
        issuer_id = token['issuer_id']
        covered_ids: list[str] = []
        for nid in focus_ids:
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
            if covered_ids:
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
    """Compute live readers, writers and channels for the requested notes.

    Mirrors the adoption review semantics against the current database state,
    without exposing hidden identities or bearer tokens.
    """
    wid = str(workspace_id)
    focus = tuple(dict.fromkeys(str(nid) for nid in focus_ids))
    if not focus:
        return {}

    notes = {}
    for row in c.execute(
        'SELECT id,parent_id,restricted,deleted FROM notes WHERE workspace_id=%s',
        (wid,),
    ).fetchall():
        notes[str(row['id'])] = {
            'parent_id': str(row['parent_id']) if row['parent_id'] else None,
            'restricted': bool(row['restricted']),
            'deleted': bool(row['deleted']),
        }

    members = {}
    for row in c.execute(
        '''SELECT m.user_id,m.role FROM workspace_members m
           JOIN app_users u ON u.id=m.user_id
           WHERE m.workspace_id=%s AND NOT u.disabled''',
        (wid,),
    ).fetchall():
        role = row['role']
        if role in _ROLE_RANK:
            members[str(row['user_id'])] = role

    groups = {}
    for row in c.execute(
        'SELECT group_id,user_id FROM group_members WHERE workspace_id=%s',
        (wid,),
    ).fetchall():
        groups.setdefault(str(row['user_id']), set()).add(str(row['group_id']))

    grants: dict[str, set[tuple[str, str]]] = {}
    for row in c.execute(
        '''SELECT g.note_id,g.subject_kind,g.subject_id FROM note_grants g
           JOIN notes n ON n.id=g.note_id
           WHERE n.workspace_id=%s''',
        (wid,),
    ).fetchall():
        kind = row['subject_kind']
        if kind in ('user', 'group'):
            grants.setdefault(str(row['note_id']), set()).add(
                (kind, str(row['subject_id']))
            )

    shares: dict[tuple[str, str], str] = {}
    for row in c.execute(
        '''SELECT s.note_id,s.user_id,s.role FROM note_shares s
           JOIN notes n ON n.id=s.note_id
           JOIN app_users u ON u.id=s.user_id
           WHERE n.workspace_id=%s AND NOT n.deleted AND NOT u.disabled''',
        (wid,),
    ).fetchall():
        role = row['role']
        if role in ('viewer', 'editor'):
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
        if (
            scope_type not in ('note', 'workspace')
            or access_mode not in ('public_read', 'invite')
            or role not in ('viewer', 'editor')
            or (access_mode == 'public_read' and role != 'viewer')
        ):
            continue
        link_id = str(row['id'])
        expires = _iso(row['expires'])
        scoped_note = str(row['note_id']) if row['note_id'] else None
        for nid in focus:
            if scope_type == 'note':
                covered = scoped_note == nid and _live_path(
                    notes, nid, require_unrestricted=False
                )
            else:
                covered = _live_path(notes, nid, require_unrestricted=True)
            if covered:
                channels[nid].append({
                    'kind': 'share_link',
                    'link_id': link_id,
                    'scope_type': scope_type,
                    'access_mode': access_mode,
                    'role': role,
                    'expires': expires,
                })

    token_rows = c.execute(
        '''SELECT t.id,t.workspace_id,t.issuer_id,t.note_ids,t.scopes,t.scope_type,t.expires
           FROM mcp_tokens t
           JOIN app_users u ON u.id=t.issuer_id AND NOT u.disabled
           JOIN workspace_members m
             ON m.workspace_id=t.workspace_id AND m.user_id=t.issuer_id
           WHERE NOT t.revoked AND t.expires>now()
             AND (t.workspace_id=%s OR (t.scope_type='notes' AND t.note_ids && %s::uuid[]))
           ORDER BY t.id''',
        (wid, list(focus)),
    ).fetchall()
    token_defs = []
    for row in token_rows:
        scope_type = row['scope_type']
        scopes = row['scopes']
        if (
            scope_type not in ('notes', 'workspace')
            or not isinstance(scopes, list)
            or any(type(item) is not str for item in scopes)
        ):
            continue
        known_scopes = sorted({item for item in scopes if item in _MCP_SCOPES})
        unknown_scopes = sorted({item for item in scopes if item not in _MCP_SCOPES})
        if not known_scopes:
            continue
        note_allowlist = None
        if scope_type == 'notes':
            raw_ids = row['note_ids']
            if not isinstance(raw_ids, list):
                continue
            note_allowlist = tuple(str(item) for item in raw_ids)
        token_defs.append({
            'token_id': str(row['id']),
            'workspace_id': str(row['workspace_id']),
            'issuer_id': str(row['issuer_id']),
            'scope_type': scope_type,
            'scopes': known_scopes,
            'unknown_scopes': unknown_scopes,
            'note_allowlist': note_allowlist,
            'expires': _iso(row['expires']),
        })

    reader_sets: dict[str, set[str]] = {}
    writer_sets: dict[str, set[str]] = {}
    detail_sets: dict[str, dict] = {}
    for nid in focus:
        node = notes.get(nid)
        if not node or node['deleted']:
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
        readers: set[str] = set()
        writers: set[str] = set()
        for uid in candidates:
            member_role = members.get(uid)
            share_role = shares.get((nid, uid))
            user_groups = groups.get(uid, set())
            workspace_read = False
            workspace_write = False
            if member_role:
                if member_role == 'owner':
                    if permits('owner', uid, user_groups, [], 'read'):
                        workspace_read = True
                        workspace_write = permits('owner', uid, user_groups, [], 'write')
                elif valid_path and permits(member_role, uid, user_groups, ancestors, 'read'):
                    workspace_read = True
                    workspace_write = permits(member_role, uid, user_groups, ancestors, 'write')
            share_read = share_role in ('viewer', 'editor')
            share_write = share_role == 'editor'
            if workspace_read or share_read:
                readers.add(uid)
            if workspace_write or share_write:
                writers.add(uid)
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
        covered_ids = []
        for nid in focus:
            node = notes.get(nid)
            if not node or node['deleted']:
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
                    if token['note_allowlist'] is not None else None
                ),
                'expires': token['expires'],
            })

    result = {}
    for nid in focus:
        result[nid] = {
            'readers': reader_sets[nid],
            'writers': writer_sets[nid],
            'channels': channels_by_key(channels[nid]) or {},
            'share_roles': detail_sets[nid]['share_roles'],
        }
    return result
