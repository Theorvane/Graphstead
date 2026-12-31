"""Shared read semantics. An explicit note allowlist narrows before ranking."""
import math
import re
import unicodedata
from datetime import datetime, timezone
from uuid import UUID
from fastapi import HTTPException
from .store import db, graph, normalize, embed, vector, embedding_version
from .infra import embedding_provider as provider

_GRAPH_GUARD_NOTES = 400
_GRAPH_GUARD_BYTES = 2_000_000
_TOKEN_CANDIDATES = 24
_TERM_LIMIT = 16
SEARCH_FILTER_KEYS = ('updated_after', 'updated_before', 'source', 'parent_id', 'collection_id')
_SEARCH_FILTER_DATE_RE = re.compile(r'^\d{4}-\d{2}-\d{2}$')
_SEARCH_FILTER_TIMESTAMP_RE = re.compile(r'^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?Z$')
_SEARCH_FILTER_SOURCE_RE = re.compile(r'^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$')


def _search_filter_uuid(value):
    if not isinstance(value, str) or not value or len(value) > 64:
        raise ValueError('Invalid search filter')
    try:
        return str(UUID(value))
    except (ValueError, TypeError, AttributeError):
        raise ValueError('Invalid search filter') from None


def _search_filter_time(value, end_of_day):
    if not isinstance(value, str):
        raise ValueError('Invalid search filter')
    if _SEARCH_FILTER_DATE_RE.fullmatch(value):
        try:
            parsed = datetime.strptime(value, '%Y-%m-%d').replace(tzinfo=timezone.utc)
        except ValueError:
            raise ValueError('Invalid search filter') from None
        if end_of_day:
            return parsed.replace(hour=23, minute=59, second=59, microsecond=999999)
        return parsed
    if _SEARCH_FILTER_TIMESTAMP_RE.fullmatch(value):
        try:
            core = value[:-1]
            parsed = datetime.strptime(core, '%Y-%m-%dT%H:%M:%S.%f' if '.' in core else '%Y-%m-%dT%H:%M:%S')
        except ValueError:
            raise ValueError('Invalid search filter') from None
        return parsed.replace(tzinfo=timezone.utc)
    raise ValueError('Invalid search filter')


def parse_search_filters(raw=None):
    """Parse bounded typed search filters. Values are never logged or widened."""
    if raw is None:
        raw = {}
    if not isinstance(raw, dict):
        raise ValueError('Invalid search filter')
    out = {key: None for key in SEARCH_FILTER_KEYS}
    out['workspace_id'] = None
    for key in SEARCH_FILTER_KEYS:
        value = raw.get(key)
        if value is None or value == '':
            continue
        if not isinstance(value, str):
            raise ValueError('Invalid search filter')
        if key == 'updated_after':
            out[key] = _search_filter_time(value, False)
        elif key == 'updated_before':
            out[key] = _search_filter_time(value, True)
        elif key == 'source':
            if not _SEARCH_FILTER_SOURCE_RE.fullmatch(value):
                raise ValueError('Invalid search filter')
            out[key] = value
        else:
            out[key] = _search_filter_uuid(value)
    if (out['updated_after'] is not None and out['updated_before'] is not None
            and out['updated_after'] > out['updated_before']):
        raise ValueError('Invalid search filter')
    return out


def _authorize_search_filters(c, ids, filters):
    if filters is None:
        return None
    if filters.get('parent_id') is None and filters.get('collection_id') is None:
        return filters
    if hasattr(ids, 'ids'):
        allowed = set(ids.ids(c, 'read'))
    else:
        allowed = set(ids or ())
    workspace_id = getattr(getattr(ids, 'principal', None), 'workspace_id', None)
    if filters.get('parent_id') is not None:
        if filters['parent_id'] not in allowed:
            raise HTTPException(400, 'Invalid search filter')
        if workspace_id is not None:
            parent = c.execute(
                'SELECT workspace_id FROM notes WHERE id=%s AND NOT deleted',
                (filters['parent_id'],),
            ).fetchone()
            if not parent or str(parent['workspace_id']) != str(workspace_id):
                raise HTTPException(400, 'Invalid search filter')
    if filters.get('collection_id') is not None:
        if workspace_id is None and allowed:
            suffix, params = allowed_sql(list(allowed))
            row = c.execute(
                'SELECT workspace_id FROM notes WHERE NOT deleted' + suffix + ' LIMIT 1',
                params,
            ).fetchone()
            workspace_id = str(row['workspace_id']) if row else None
        if not workspace_id or not c.execute(
            'SELECT 1 FROM collections WHERE id=%s AND workspace_id=%s LIMIT 1',
            (filters['collection_id'], workspace_id),
        ).fetchone():
            raise HTTPException(400, 'Invalid search filter')
        filters = dict(filters, workspace_id=str(workspace_id))
    return filters


def authorize_search_filters(ids, filters):
    if filters is None:
        return None
    if filters.get('parent_id') is None and filters.get('collection_id') is None:
        return filters
    with db() as c:
        return _authorize_search_filters(c, ids, filters)


def _search_filter_sql(filters, column=''):
    if not filters:
        return '', []
    prefix = column + '.' if column else 'notes.'
    clauses = []
    params = []
    if filters.get('updated_after') is not None:
        clauses.append(prefix + 'updated >= %s')
        params.append(filters['updated_after'])
    if filters.get('updated_before') is not None:
        clauses.append(prefix + 'updated <= %s')
        params.append(filters['updated_before'])
    if filters.get('source') is not None:
        clauses.append(prefix + 'source_id = %s')
        params.append(filters['source'])
    if filters.get('parent_id') is not None:
        clauses.append(prefix + 'parent_id = %s::uuid')
        params.append(filters['parent_id'])
    if filters.get('collection_id') is not None:
        if not filters.get('workspace_id'):
            raise HTTPException(400, 'Invalid search filter')
        clauses.append(
            'EXISTS (SELECT 1 FROM collection_items ci WHERE ci.note_id=' + prefix + 'id'
            ' AND ci.collection_id=%s::uuid AND ci.workspace_id=%s::uuid AND '
            + prefix + 'workspace_id=%s::uuid)'
        )
        params.append(filters['collection_id'])
        params.append(filters['workspace_id'])
        params.append(filters['workspace_id'])
    if not clauses:
        return '', []
    return ' AND ' + ' AND '.join(clauses), params


def resolve_target(target, notes):
    """Exactly one visible live workspace candidate; ambiguity discloses nothing."""
    if target.startswith('id:'):
        try:
            nid = str(UUID(target[3:]))
        except ValueError:
            return None
        return nid if nid in notes else None
    matches = [nid for nid, note in notes.items() if note['title'] == target]
    return matches[0] if len(matches) == 1 else None


def visible_notes(c, ids):
    suffix, params = allowed_sql(ids)
    return {str(n['id']): n for n in c.execute('SELECT id,title,body,rev,workspace_id FROM notes WHERE NOT deleted' + suffix, params)}


def scoped_wikilinks(notes):
    from .markdown import targets
    edges = []
    for source, note in notes.items():
        peers = {nid: n for nid, n in notes.items() if n['workspace_id'] == note['workspace_id']}
        for target in targets(note['body']):
            resolved = resolve_target(target, peers)
            if resolved:
                edges.append({'source': source, 'target': resolved, 'kind': 'wikilink'})
    return edges


def resolve_note(target, ids):
    with db() as c:
        return resolve_target(target, visible_notes(c, ids))


def allowed_sql(ids, column='id'):
    if hasattr(ids, 'ids'):
        ids = ids.ids()
    if ids is None:
        ids = []
    return ' AND ' + column + '=ANY(%s::uuid[])', [list(ids)]


def read_note(nid, ids=None):
    nid = str(UUID(str(nid)))
    suffix, params = allowed_sql(ids)
    with db() as c:
        n = c.execute('SELECT * FROM notes WHERE id=%s AND NOT deleted' + suffix, [nid] + params).fetchone()
    if not n:
        raise HTTPException(404, 'Note not found or outside permitted scope')
    if hasattr(ids, 'require'):
        ids.require(nid)
    return n


def graph_data(ids=None):
    suffix, params = allowed_sql(ids)
    with db() as c:
        canonical = visible_notes(c, ids)
        live = {nid: n['rev'] for nid, n in canonical.items()}
        manual = {str(m['note_id']): m for m in c.execute('SELECT note_id,related,suppressions,rev FROM manual_annotations WHERE note_id=ANY(%s::uuid[])', (list(live),))}
        policy = c.execute('SELECT enabled,rev FROM organization_settings WHERE id=1').fetchone()
        derived = c.execute('SELECT * FROM derived_relations WHERE source=ANY(%s::uuid[]) AND target=ANY(%s::uuid[]) AND policy_rev=%s', (list(live), list(live), policy['rev'])).fetchall() if policy['enabled'] else []
    valid = {}
    for d in derived:
        source, target = str(d['source']), str(d['target'])
        sm = manual.get(source, {})
        tm = manual.get(target, {})
        if canonical[source]['workspace_id'] == canonical[target]['workspace_id'] and live[source] == d['source_rev'] and live[target] == d['target_rev'] and d['provenance'].get('manual_rev', 0) == sm.get('rev', 0) and d['provenance'].get('target_manual_rev', 0) == tm.get('rev', 0) and target not in sm.get('suppressions', {}).get('related', []):
            valid[(source, target)] = d
    # Source wiki graph does not depend on worker progress, a model or Neo4j.
    edges = scoped_wikilinks(canonical)
    for (a, b), relation in valid.items():
        edges.append({'source': a, 'target': b, 'kind': 'automatic', 'provenance': relation['provenance']})
    for a, annotation in manual.items():
        for b in annotation['related']:
            b = str(b)
            if b in live and canonical[a]['workspace_id'] == canonical[b]['workspace_id']:
                edges.append({'source': a, 'target': b, 'kind': 'manual_related'})
    node_ids = set(list(canonical)[:5000])
    return {
        'nodes': [{'id': nid, 'title': note['title']} for nid, note in canonical.items() if nid in node_ids],
        'edges': [edge for edge in edges if edge['source'] in node_ids and edge['target'] in node_ids][:20000],
    }


def backlinks(nid, ids=None):
    read_note(nid, ids)
    data = graph_data(ids)
    sources = {e['source'] for e in data['edges'] if e['target'] == str(nid)}
    result = []
    from .markdown import md
    from .chunking import slug
    for n in data['nodes']:
        if n['id'] not in sources:
            continue
        source = read_note(n['id'], ids)
        heading = 'introduction'
        found = False
        for block in md.parse(source['body']):
            if block.type == 'inline':
                for token in block.children or []:
                    if token.meta.get('wiki_target') and resolve_note(token.meta['wiki_target'], ids) == str(nid):
                        result.append(dict(n, context=block.content[:220], anchor=heading, revision=source['rev'], kind='wikilink'))
                        found = True
                        break
                if found:
                    break
            if block.type == 'heading_open':
                pass
            if block.type == 'inline' and re.match(r'^#{1,6}\s', source['body'].splitlines()[block.map[0]] if block.map else ''):
                heading = slug(block.content)
        if not found:
            kind = 'wikilink' if any(e['source'] == n['id'] and e['target'] == str(nid) and e['kind'] == 'wikilink' for e in data['edges']) else 'related'
            result.append(dict(n, context='', revision=source['rev'], kind=kind))
    return result


def baseline_search(q, mode='keyword', ids=None, filters=None):
    q = normalize(q)
    if not q or len(q) > 500:
        raise ValueError('Search requires 1–500 characters')
    if mode not in ['keyword', 'semantic', 'hybrid']:
        raise ValueError('Unknown search mode')
    filters = authorize_search_filters(ids, filters)
    if mode != 'keyword':
        hits = search_notes(q, mode, ids, expand=False, filters=filters)
        unique = {}
        for hit in hits:
            if hit['id'] not in unique:
                unique[hit['id']] = {k: hit[k] for k in ('id', 'title', 'score')}
        return list(unique.values())
    results = {}
    suffix, params = allowed_sql(ids)
    filter_suffix, filter_params = _search_filter_sql(filters)
    with db() as c:
        if mode in ['keyword', 'hybrid']:
            tokens = _search_tokens(q)
            patterns = [_like_pattern(t) for t in tokens] or [_like_pattern(q)]
            rows = c.execute(
                "SELECT id,title FROM notes WHERE NOT deleted" + suffix + filter_suffix +
                " AND (normalize(lower(title || ' ' || body), NFC) LIKE ANY(%s)"
                " OR lower(title || ' ' || body) LIKE ANY(%s)) ORDER BY title LIMIT 50",
                params + filter_params + [patterns, patterns],
            ).fetchall()
            for i, n in enumerate(rows):
                results[str(n['id'])] = {'id': str(n['id']), 'title': n['title'], 'score': 1 / (61 + i)}
        if mode in ['semantic', 'hybrid']:
            nsuffix, nparams = allowed_sql(ids, 'n.id')
            nfilter_suffix, nfilter_params = _search_filter_sql(filters, 'n')
            v = vector(embed(q, query=True))
            rows = c.execute('SELECT n.id,n.title,max(1-(c.embedding <=> %s::vector)) AS score FROM chunks c JOIN notes n ON n.id=c.note_id WHERE NOT n.deleted' + nsuffix + nfilter_suffix + ' GROUP BY n.id ORDER BY score DESC LIMIT 50', [v] + nparams + nfilter_params).fetchall()
            for i, n in enumerate(rows):
                k = str(n['id'])
                score = 1 / (61 + i) if mode == 'hybrid' else float(n['score'])
                if k in results:
                    results[k]['score'] += score
                else:
                    results[k] = {'id': k, 'title': n['title'], 'score': score}
    return sorted(results.values(), key=lambda n: n['score'], reverse=True)[:20]


class SearchResults(list):
    semantic_available = True


def generation_ready(c, ids, model):
    suffix, params = allowed_sql(ids, 'n.id')
    return not c.execute(
        '''SELECT EXISTS(SELECT 1 FROM notes n LEFT JOIN knowledge_state k ON k.note_id=n.id
           LEFT JOIN index_generation_heads h ON h.workspace_id=n.workspace_id LEFT JOIN index_generations g ON g.id=h.generation_id
           WHERE NOT n.deleted''' + suffix +
        ''' AND (n.indexed<>n.rev OR k.revision IS DISTINCT FROM n.rev OR k.model_version IS DISTINCT FROM %s
           OR g.model_version IS DISTINCT FROM %s OR g.status IS DISTINCT FROM 'published')) AS incomplete''',
        params + [model, model],
    ).fetchone()['incomplete']


def published_heads(c, ids):
    suffix, params = allowed_sql(ids, 'n.id')
    return {str(r['workspace_id']): str(r['generation_id']) for r in c.execute(
        '''SELECT DISTINCT n.workspace_id,h.generation_id
           FROM notes n JOIN index_generation_heads h ON h.workspace_id=n.workspace_id WHERE NOT n.deleted''' + suffix,
        params,
    )}


def query_profile(c, ids):
    suffix, params = allowed_sql(ids, 'n.id')
    profiles = [r['batch_size'] for r in c.execute(
        '''SELECT DISTINCT g.batch_size FROM notes n
           JOIN index_generation_heads h ON h.workspace_id=n.workspace_id JOIN index_generations g ON g.id=h.generation_id
           WHERE NOT n.deleted AND g.status='published' ''' + suffix,
        params,
    )]
    if len(profiles) > 1:
        raise RuntimeError('mixed_query_profiles')
    return profiles[0] if profiles else None


def _policy_epoch(c):
    return c.execute('SELECT version FROM access_version WHERE id=1').fetchone()['version']


def query_model_version(c, ids):
    suffix, params = allowed_sql(ids, 'n.id')
    models = [r['model_version'] for r in c.execute(
        '''SELECT DISTINCT g.model_version FROM notes n
           JOIN index_generation_heads h ON h.workspace_id=n.workspace_id JOIN index_generations g ON g.id=h.generation_id
           WHERE NOT n.deleted AND g.status='published' ''' + suffix,
        params,
    )]
    if len(models) > 1:
        raise RuntimeError('mixed_query_models')
    return models[0] if models else None


# --- Lexical policy (shared by cold canonical and indexed branches) ---

_KO_FILLERS = frozenset({
    '알려줘', '알려주세요', '보여줘', '보여주세요', '찾아줘', '찾아주세요',
    '검색해줘', '검색해', '읽어줘', '읽어주세요', '정리해줘', '요약해줘',
    '설명해줘', '확인해줘', '말해줘', '있어', '있니', '있나요', '뭐야', '뭐니', '뭐', '뭔', '뭐가', '목록', '알려', '보여', '찾아', '있어요', '있나요',
    '무엇', '어떤', '어디', '시작하는', '포함하는', '들어있는', '있는', '관련된',
    '대한', '대해', '문서', '문서들', '노트', '노트들', '페이지', '본문', '내용', '제목',
})
_KO_SUFFIXES = tuple(sorted({
    '에서는', '으로는', '에게는', '한테서', '입니다', '하세요', '해줘',
    '에서', '으로', '에게', '한테', '부터', '까지', '처럼', '보다', '이다', '하는', '되는', '하고',
    '은', '는', '이', '가', '을', '를', '의', '에', '로', '와', '과', '도', '만',
}, key=len, reverse=True))
_ISO_DATE_RE = re.compile(r'(?<!\d)(\d{4}-\d{2}-\d{2})(?!\d)')
_QUERY_PART_RE = re.compile(r'(?<!\d)(\d{4}-\d{2}-\d{2})([^\W\d_A-Za-z]*)(?!\d)|(\w+)', re.UNICODE)
_HANGUL_HAN_RE = re.compile(r'[\uac00-\ud7a3\u4e00-\u9fff]')


def _norm(text):
    return unicodedata.normalize('NFC', text or '').lower()


def _views(text):
    lower = (text or '').lower()
    normalized = unicodedata.normalize('NFC', lower)
    if normalized == lower:
        return (lower,)
    return (lower, normalized)


def _has(needle, views):
    return bool(needle) and any(needle in view for view in views)


def _count(needle, views):
    if not needle:
        return 0
    return max((view.count(needle) for view in views), default=0)


def _like_escape(value):
    return value.replace('\\', '\\\\').replace('%', '\\%').replace('_', '\\_')


def _like_pattern(value):
    return '%' + _like_escape(value) + '%'


def _like_prefix(value):
    return _like_escape(value) + '%'


def _is_ascii_single_noise(term):
    return isinstance(term, str) and len(term) == 1 and term.isascii() and term.isalnum()


def _strip_ko_particle(token):
    for suffix in _KO_SUFFIXES:
        if token.endswith(suffix):
            rest = token[:-len(suffix)]
            if not rest:
                continue
            if len(rest) >= 2 or (len(rest) == 1 and _HANGUL_HAN_RE.search(rest)):
                return rest
    return token


def _query_parts(q):
    q_norm = _norm(q)
    parts = []
    for match in _QUERY_PART_RE.finditer(q_norm):
        if len(parts) >= _TOKEN_CANDIDATES:
            break
        if match.group(1):
            date = match.group(1)
            particle = match.group(2) or ''
            parts.append((date + particle, date, True))
        else:
            token = match.group(3)
            if token:
                parts.append((token, _strip_ko_particle(token), False))
    return parts


def _search_tokens(q):
    """Bounded flat literal SQL term set with dates and Korean particle stems."""
    if not isinstance(q, str):
        q = ''
    q_norm = _norm(q)
    if not q_norm.strip():
        return []
    parts = _query_parts(q_norm)
    out = []
    seen = set()

    def add(term):
        if not term or term in seen or len(out) >= _TERM_LIMIT:
            return False
        seen.add(term)
        out.append(term)
        return True

    for token, stem, is_date in parts:
        if not is_date and (token in _KO_FILLERS or stem in _KO_FILLERS):
            continue
        if not is_date:
            if _is_ascii_single_noise(stem):
                if stem != token:
                    add(token)
                continue
        if stem:
            add(stem)
            if token != stem:
                add(token)
        else:
            add(token)
        if len(out) >= _TERM_LIMIT:
            break
    if out:
        return out
    # Nonempty literal fallback for punctuation/filler-only input.
    fallback = []
    for token, _stem, _is_date in parts:
        if token and token not in fallback and len(fallback) < _TERM_LIMIT:
            fallback.append(token)
    if not fallback:
        literal = q_norm.strip()
        if literal:
            fallback = [literal]
    return fallback


def _query_phrase(q, terms=None):
    q_norm = _norm(q).strip()
    if not q_norm:
        return ''
    quoted = re.search(r'["“”\'‘’]([^"“”\'‘’]{2,120})["“”\'‘’]', q_norm)
    if quoted:
        phrase = quoted.group(1).strip()
        if phrase:
            return phrase
    date = _ISO_DATE_RE.search(q_norm)
    if date:
        return date.group(1)
    stems = []
    seen = set()
    for token, stem, is_date in _query_parts(q_norm):
        if not is_date and (token in _KO_FILLERS or stem in _KO_FILLERS):
            continue
        value = stem if stem else token
        if _is_ascii_single_noise(value):
            continue
        if value and value not in seen:
            seen.add(value)
            stems.append(value)
    if stems:
        return ' '.join(stems)
    return q_norm


def _query_date_prefix(q):
    match = _ISO_DATE_RE.search(_norm(q))
    return match.group(1) if match else ''


def _effective_heading(heading, content):
    if not heading:
        return ''
    if _norm(heading) == 'introduction':
        first = (content or '').splitlines()[0] if (content or '') else ''
        if not re.match(r'^[ \t]{0,3}#{1,6}[ \t]+', first):
            return ''
    return heading


def _lexical_key(title, heading, content, query, terms):
    """Shared lexical rank key: (tier, coverage, bounded evidence)."""
    t_views = _views(title)
    h_views = _views(_effective_heading(heading, content))
    c_views = _views(content or '')
    q = _norm(query or '').strip()
    phrase = _query_phrase(q, terms)
    date_prefix = _query_date_prefix(q)
    exact = bool(q and any(view == q for view in t_views))
    prefix = bool(phrase and any(view.startswith(phrase) for view in t_views))
    if not prefix and date_prefix and any(view.startswith(date_prefix) for view in t_views):
        prefix = True
    title_sub = _has(phrase, t_views) or any(term and _has(term, t_views) for term in (terms or ()))
    if exact:
        tier = 5
    elif prefix:
        tier = 4
    elif title_sub:
        tier = 3
    elif phrase and (_has(phrase, h_views) or _has(phrase, c_views)):
        tier = 2
    elif any(term and (_has(term, t_views) or _has(term, h_views) or _has(term, c_views)) for term in (terms or ())):
        tier = 1
    else:
        tier = 0
    coverage = 0
    counts = 0
    for term in terms or ():
        if not term:
            continue
        if _has(term, t_views) or _has(term, h_views) or _has(term, c_views):
            coverage += 1
        if _has(term, t_views):
            counts += min(2, _count(term, t_views))
        if _has(term, h_views):
            counts += 2 * min(3, _count(term, h_views))
        if _has(term, c_views):
            counts += min(3, _count(term, c_views))
    if tier <= 2:
        if _has(phrase, h_views):
            counts += 40
        if _has(phrase, c_views):
            counts += 30
        if _has(phrase, t_views):
            counts += 50
    elif tier >= 3:
        counts += sum(min(2, _count(term, t_views)) for term in (terms or ()) if term)
    return (tier, coverage, min(counts, 400))


def _key_score(key):
    tier, coverage, evidence = key
    return tier * 100000 + coverage * 1000 + max(0, evidence)


def _raw_offset_for_norm(text, norm_text, norm_pos):
    if len(norm_text) == len(text):
        return max(0, min(norm_pos, len(text)))
    for index in range(len(text) + 1):
        if len(_norm(text[:index])) > norm_pos:
            return max(0, index - 1)
    return 0


def _match_snippet(content, query, terms, limit=420):
    """Center a bounded snippet on the strongest real match; keep source slices."""
    text = content or ''
    if not text or limit <= 0:
        return ''
    limit = int(limit)
    q_norm = _norm(query or '').strip()
    phrase = _query_phrase(q_norm, terms)
    needles = []
    for needle in (phrase, q_norm, *sorted((t for t in (terms or ()) if t), key=len, reverse=True)):
        if needle and needle not in needles:
            needles.append(needle)
    raw_lower = text.lower()
    norm_text = unicodedata.normalize('NFC', raw_lower)
    raw_pos = -1
    for needle in needles:
        index = norm_text.find(needle)
        if index >= 0:
            raw_pos = _raw_offset_for_norm(text, norm_text, index)
            break
        index = raw_lower.find(needle)
        if index >= 0:
            raw_pos = index
            break
    if raw_pos < 0:
        return text[:limit]
    remaining = max(0, limit - 2)
    start = max(0, raw_pos - remaining // 2)
    if len(text) > limit:
        start = min(start, max(0, len(text) - limit))
    return text[start:start + limit]


def _diversify(hits, limit=20):
    first = []
    seen = set()
    rest = []
    for hit in hits:
        nid = hit['id']
        if nid not in seen:
            seen.add(nid)
            first.append(hit)
        else:
            rest.append(hit)
    return (first + rest)[:limit]


def _sort_candidates(candidates):
    return sorted(
        candidates,
        key=lambda item: (
            -item[0][0], -item[0][1], -item[0][2],
            item[1]['id'], item[1].get('start_line', 0), item[1]['citation_id'],
        ),
    )


def _live_allowed_map(c, ids):
    suffix, params = allowed_sql(ids)
    return {
        str(row['id']): row['rev']
        for row in c.execute('SELECT id, rev FROM notes WHERE NOT deleted' + suffix, params)
    }


def _cap_with_note_diversity(ordered, cap):
    """Keep the best representative for every note before filling to cap."""
    if len(ordered) <= cap:
        return ordered
    picked = []
    picked_idx = set()
    seen_notes = set()
    for index, item in enumerate(ordered):
        nid = item[1].get('id')
        if nid in seen_notes:
            continue
        seen_notes.add(nid)
        picked.append((index, item))
        picked_idx.add(index)
        if len(picked) >= cap:
            break
    if len(picked) < cap:
        for index, item in enumerate(ordered):
            if index in picked_idx:
                continue
            picked.append((index, item))
            picked_idx.add(index)
            if len(picked) >= cap:
                break
    picked.sort(key=lambda item: item[0])
    return [item for _, item in picked]


def _make_canonical_hit(note, chunk, part, q_norm, tokens, ids):
    from urllib.parse import quote
    nid = str(note['id'])
    content = chunk.get('content') or ''
    snippet = _match_snippet(content, q_norm, tokens)
    anchor = chunk['anchor']
    citation_id = f"wiki:{nid}:r{note['rev']}:{anchor}:{part}:{chunk['content_hash'][:12]}"
    url = '/?' + ('workspace=' + ids.principal.workspace_id + '&' if hasattr(ids, 'principal') else '') + 'note=' + nid + '&rev=' + str(note['rev']) + '&anchor=' + quote(anchor)
    return {
        'id': nid,
        'title': note['title'],
        'score': 0,
        'snippet': snippet,
        'passage': content,
        'revision': note['rev'],
        'anchor': anchor,
        'heading': chunk['heading'],
        'start_line': chunk['start_line'],
        'end_line': chunk['end_line'],
        'citation_id': citation_id,
        'content_hash': chunk['content_hash'],
        'model_version': 'canonical-source-v1',
        'retrieval': ['lexical'],
        'url': url,
    }


def _make_indexed_hit(row, q_norm, tokens, ids, heads):
    from urllib.parse import quote
    nid = str(row['note_id'])
    content = row['content']
    snippet = _match_snippet(content, q_norm, tokens)
    anchor = row['anchor']
    url = '/?' + ('workspace=' + ids.principal.workspace_id + '&' if hasattr(ids, 'principal') else '') + 'note=' + nid + '&rev=' + str(row['rev']) + '&anchor=' + quote(anchor)
    return {
        'id': nid,
        'title': row['title'],
        'score': 0,
        'snippet': snippet,
        'passage': content,
        'revision': row['rev'],
        'anchor': anchor,
        'heading': row['heading'],
        'start_line': row['start_line'],
        'end_line': row['end_line'],
        'citation_id': row['citation_id'],
        'content_hash': row['content_hash'],
        'model_version': row['model_version'],
        'index_generation': heads.get(str(row['workspace_id'])),
        'retrieval': ['lexical'],
        'url': url,
    }


def _canonical_candidates(q, ids, cap=120, live=None, filters=None):
    from .chunking import sections, has_prose as chunk_has_prose
    q_norm = _norm(q).strip()
    tokens = _search_tokens(q_norm)
    phrase = _query_phrase(q_norm, tokens)
    suffix, params = allowed_sql(ids)
    filter_suffix, filter_params = _search_filter_sql(filters)
    term_patterns = [_like_pattern(t) for t in tokens] or [_like_pattern(q_norm)]
    title_patterns = term_patterns
    prefix_pattern = _like_prefix(phrase) if phrase else ''
    with db() as c:
        rows = c.execute(
            'WITH q AS (SELECT id,title,body,rev,workspace_id FROM notes WHERE NOT deleted'
            + suffix + filter_suffix + " AND (normalize(lower(title || ' ' || body), NFC) LIKE ANY(%s)"
            " OR lower(title || ' ' || body) LIKE ANY(%s))) "
            'SELECT id,title,body,rev,workspace_id, CASE '
            'WHEN normalize(lower(title), NFC) = %s THEN 5 '
            "WHEN %s <> '' AND normalize(lower(title), NFC) LIKE %s THEN 4 "
            "WHEN %s <> '' AND position(%s IN normalize(lower(title), NFC)) > 0 THEN 3 "
            'WHEN normalize(lower(title), NFC) LIKE ANY(%s) THEN 2 ELSE 0 END AS title_priority '
            'FROM q ORDER BY title_priority DESC, id LIMIT 200',
            params + filter_params + [term_patterns, term_patterns, q_norm, phrase, prefix_pattern, phrase, phrase, title_patterns],
        ).fetchall()
        if live is None:
            live = _live_allowed_map(c, ids)
    candidates = []
    for note in rows:
        nid = str(note['id'])
        if live.get(nid) != note['rev']:
            continue
        parts = sections(note['body'] or '')
        evaluated = []
        for part, chunk in enumerate(parts):
            heading = chunk.get('heading') or ''
            content = chunk.get('content') or ''
            no_title_key = _lexical_key('', heading, content, q_norm, tokens)
            full_key = _lexical_key(note['title'], heading, content, q_norm, tokens)
            evaluated.append((no_title_key, full_key, chunk_has_prose(content), part, chunk))
        if not evaluated:
            continue
        rep_index = max(
            range(len(evaluated)),
            key=lambda i: (evaluated[i][0], 1 if evaluated[i][2] else 0, -i),
        )
        for index, (no_title_key, full_key, _prose, part, chunk) in enumerate(evaluated):
            if index == rep_index:
                if full_key[0] <= 0 and full_key[1] <= 0:
                    continue
                hit = _make_canonical_hit(note, chunk, part, q_norm, tokens, ids)
                candidates.append((full_key, hit))
            elif len(candidates) < cap * 4 and (no_title_key[0] > 0 or no_title_key[1] > 0):
                hit = _make_canonical_hit(note, chunk, part, q_norm, tokens, ids)
                candidates.append((no_title_key, hit))
    selected = _cap_with_note_diversity(_sort_candidates(candidates), cap)
    return [
        (key, hit) for key, hit in selected
        if live.get(str(hit['id'])) == hit['revision']
    ]


def canonical_lexical(q, ids, filters=None):
    """Cold-cache lexical fallback. Filter canonical sources before scoring."""
    q_norm = _norm(q).strip()
    candidates = _canonical_candidates(q, ids, filters=filters)
    hits = []
    for key, hit in candidates:
        hits.append({**hit, 'score': _key_score(key)})
    hits = _diversify(hits, 20)
    result = SearchResults(hits)
    result.semantic_available = False
    return result


def _graph_guard_ok(c, ids, filters=None):
    suffix, params = allowed_sql(ids)
    filter_suffix, filter_params = _search_filter_sql(filters)
    row = c.execute(
        'SELECT count(*) AS n, coalesce(sum(octet_length(body)), 0) AS b FROM notes WHERE NOT deleted' + suffix + filter_suffix,
        params + filter_params,
    ).fetchone()
    return bool(row and int(row['n']) <= _GRAPH_GUARD_NOTES and int(row['b']) <= _GRAPH_GUARD_BYTES)


def _indexed_lexical_candidates(q, ids, suffix, params, query_vector, version, heads, c, live=None, filters=None):
    from .chunking import has_prose as chunk_has_prose
    q_norm = _norm(q).strip()
    tokens = _search_tokens(q_norm)
    phrase = _query_phrase(q_norm, tokens)
    term_patterns = [_like_pattern(t) for t in tokens] or [_like_pattern(q_norm)]
    prefix_pattern = _like_prefix(phrase) if phrase else ''
    filter_suffix, filter_params = _search_filter_sql(filters, 'n')
    sql = (
        'SELECT * FROM ('
        'SELECT r.*, n.title, n.workspace_id, '
        'CASE '
        'WHEN normalize(lower(n.title), NFC) = %s THEN 5 '
        "WHEN %s <> '' AND normalize(lower(n.title), NFC) LIKE %s THEN 4 "
        "WHEN %s <> '' AND position(%s IN normalize(lower(n.title), NFC)) > 0 THEN 3 "
        'WHEN normalize(lower(n.title), NFC) LIKE ANY(%s) THEN 2 ELSE 0 END AS title_priority, '
        'ROW_NUMBER() OVER (PARTITION BY n.id ORDER BY '
        'CASE WHEN normalize(lower(n.title), NFC) = %s THEN 0 '
        "WHEN %s <> '' AND normalize(lower(n.title), NFC) LIKE %s THEN 0 "
        "WHEN %s <> '' AND position(%s IN normalize(lower(n.title), NFC)) > 0 THEN 0 ELSE 1 END, "
        "CASE WHEN normalize(lower(coalesce(r.heading,'') || ' ' || r.content), NFC) LIKE ANY(%s) THEN 0 ELSE 1 END, "
        'r.part) AS note_rank '
        'FROM retrieval_chunks r JOIN notes n ON n.id=r.note_id '
        'WHERE NOT n.deleted AND r.rev=n.rev AND (%s::text IS NULL OR r.model_version=%s)'
        + suffix + filter_suffix +
        " AND (normalize(lower(n.title || ' ' || coalesce(r.heading,'') || ' ' || r.content), NFC) LIKE ANY(%s)"
        " OR lower(n.title || ' ' || coalesce(r.heading,'') || ' ' || r.content) LIKE ANY(%s))"
        ') t ORDER BY t.title_priority DESC, t.note_rank ASC, t.note_id, t.part LIMIT 200'
    )
    args = [
        q_norm, phrase, prefix_pattern, phrase, phrase, term_patterns,
        q_norm, phrase, prefix_pattern, phrase, phrase, term_patterns,
        version, version,
    ] + params + filter_params + [term_patterns, term_patterns]
    rows = c.execute(sql, args).fetchall()
    if live is None:
        live = _live_allowed_map(c, ids)
    rows = [
        row for row in rows
        if live.get(str(row['note_id'])) == row['rev']
    ]
    grouped = {}
    for row in rows:
        grouped.setdefault(str(row['note_id']), []).append(row)
    candidates = []
    for nid, note_rows in grouped.items():
        evaluated = []
        for row in note_rows:
            heading = row['heading'] or ''
            content = row['content'] or ''
            no_title_key = _lexical_key('', heading, content, q_norm, tokens)
            full_key = _lexical_key(row['title'], heading, content, q_norm, tokens)
            evaluated.append((no_title_key, full_key, chunk_has_prose(content), int(row['part']), row))
        rep_index = max(
            range(len(evaluated)),
            key=lambda i: (evaluated[i][0], 1 if evaluated[i][2] else 0, -i),
        )
        for index, (no_title_key, full_key, _prose, _part, row) in enumerate(evaluated):
            if index == rep_index:
                if full_key[0] <= 0 and full_key[1] <= 0:
                    continue
                candidates.append((full_key, _make_indexed_hit(row, q_norm, tokens, ids, heads)))
            elif no_title_key[0] > 0 or no_title_key[1] > 0:
                candidates.append((no_title_key, _make_indexed_hit(row, q_norm, tokens, ids, heads)))
    return _cap_with_note_diversity(_sort_candidates(candidates), 120)


def search_notes(q, mode='keyword', ids=None, expand=True, filters=None):
    q = normalize(q)
    if not q or len(q) > 500:
        raise ValueError('Search requires 1–500 characters')
    if mode not in ['keyword', 'semantic', 'hybrid']:
        raise ValueError('Unknown search mode')
    filters = authorize_search_filters(ids, filters)
    if mode == 'keyword':
        return canonical_lexical(q, ids, filters=filters)
    q_norm = _norm(q).strip()
    tokens = _search_tokens(q_norm)
    filter_suffix, filter_params = _search_filter_sql(filters)
    nfilter_suffix, nfilter_params = _search_filter_sql(filters, 'n')
    with db() as c:
        initial_live = _live_allowed_map(c, ids)
    fallback_candidates = (
        _canonical_candidates(q, ids, live=initial_live, filters=filters) if mode == 'hybrid' else []
    )
    available = True
    try:
        with db() as c:
            profile = query_profile(c, ids)
            generation_model = query_model_version(c, ids)
            policy_epoch = _policy_epoch(c)
        if profile is None or generation_model is None:
            raise RuntimeError('published_generation_unavailable')
        if provider.is_external_generation_model(generation_model):
            raise RuntimeError('external_query_requires_consent')
        version = embedding_version(profile=profile)
        with db() as c:
            ready = generation_ready(c, ids, version)
            heads = published_heads(c, ids)
        if not ready:
            raise RuntimeError('index_generation_unavailable')
        query_vector = vector(embed(q, query=True, model_version=version, profile=profile))
    except Exception:
        if mode == 'semantic':
            raise HTTPException(503, 'Local semantic index unavailable')
        return canonical_lexical(q, ids, filters=filters)
    suffix, params = allowed_sql(ids, 'n.id')
    ranked = {}
    with db() as c:
        live_map = _live_allowed_map(c, ids)
        fallback_candidates = [
            (key, hit) for key, hit in fallback_candidates
            if live_map.get(str(hit['id'])) == hit['revision']
        ]
        if mode in ['keyword', 'hybrid']:
            indexed_lexical = _indexed_lexical_candidates(
                q, ids, suffix, params, query_vector, version, heads, c, live=live_map, filters=filters,
            )
        else:
            indexed_lexical = []
        if mode in ['semantic', 'hybrid']:
            select = (
                'SELECT r.*, n.title, n.workspace_id FROM retrieval_chunks r JOIN notes n ON n.id=r.note_id '
                "WHERE NOT n.deleted AND r.rev=n.rev AND (%s::text IS NULL OR r.model_version=%s)" + suffix + nfilter_suffix
            )
            model_params = [version, version]
            rows = c.execute(
                select + ' ORDER BY r.embedding <=> %s::vector LIMIT 50',
                model_params + params + nfilter_params + [query_vector],
            ).fetchall()
            rows = [
                row for row in rows
                if live_map.get(str(row['note_id'])) == row['rev']
            ]
        else:
            rows = []
        # Merge canonical and indexed records by citation_id before ranking top 20,
        # preferring indexed provenance when both exist.
        lexical_merged = {}
        for key, hit in fallback_candidates:
            lexical_merged[hit['citation_id']] = (key, hit, 'canonical')
        for key, hit in indexed_lexical:
            lexical_merged[hit['citation_id']] = (key, hit, 'indexed')
        # Revalidate every source against the current allowed live map below; keep
        # ordering candidates by the shared lexical key first.
        ordered_lexical = _cap_with_note_diversity(sorted(
            lexical_merged.values(),
            key=lambda item: (
                -item[0][0], -item[0][1], -item[0][2],
                item[1]['id'], item[1].get('start_line', 0), item[1]['citation_id'],
            ),
        ), 50)
        for rank, (key, hit, provenance) in enumerate(ordered_lexical):
            score = 1 / (61 + rank)
            if key[0] >= 4:
                score += 0.01
            elif key[0] == 3:
                score += 0.002
            ranked[hit['citation_id']] = {
                'hit': dict(hit),
                'score': score,
                'methods': ['lexical'],
                'provenance': provenance,
            }
        if mode in ['semantic', 'hybrid']:
            for rank, row in enumerate(rows):
                key = row['citation_id']
                score = 1 / (61 + rank)
                if key in ranked:
                    entry = ranked[key]
                    entry['score'] += score
                    if 'vector' not in entry['methods']:
                        entry['methods'].append('vector')
                    if entry['provenance'] == 'canonical':
                        entry['hit'] = _make_indexed_hit(row, q_norm, tokens, ids, heads)
                        entry['provenance'] = 'indexed'
                else:
                    ranked[key] = {
                        'hit': _make_indexed_hit(row, q_norm, tokens, ids, heads),
                        'score': score,
                        'methods': ['vector'],
                        'provenance': 'indexed',
                    }
        if mode == 'hybrid' and expand and ranked:
            try:
                if _graph_guard_ok(c, ids, filters):
                    seeds = []
                    for entry in sorted(ranked.values(), key=lambda x: x['score'], reverse=True):
                        item = {'id': str(entry['hit']['id']), 'rev': entry['hit']['revision']}
                        if item not in seeds:
                            seeds.append(item)
                        if len(seeds) == 5:
                            break
                    lsuffix, lparams = allowed_sql(ids)
                    live = [{'id': str(n['id']), 'rev': n['rev']} for n in c.execute('SELECT id,rev FROM notes WHERE NOT deleted' + lsuffix + filter_suffix, lparams + filter_params)]
                    resolved = scoped_wikilinks(visible_notes(c, ids))
                    with graph() as g:
                        ns, _, _ = g.execute_query(
                            'MATCH (a:Note)-[:LINKS]-(b:Note) WHERE any(s IN $seeds WHERE a.id=s.id AND a.rev=s.rev) '
                            'AND any(v IN $live WHERE b.id=v.id AND b.rev=v.rev) '
                            'AND any(e IN $resolved WHERE (e.source=a.id AND e.target=b.id) OR (e.source=b.id AND e.target=a.id)) '
                            'RETURN DISTINCT b.id AS id LIMIT 20',
                            seeds=seeds, live=live, resolved=resolved,
                        )
                    neighbors = [n['id'] for n in ns]
                    if neighbors:
                        select = (
                            'SELECT r.*, n.title, n.workspace_id FROM retrieval_chunks r JOIN notes n ON n.id=r.note_id '
                            "WHERE NOT n.deleted AND r.rev=n.rev AND (%s::text IS NULL OR r.model_version=%s)" + suffix + nfilter_suffix
                        )
                        neighbor_rows = c.execute(
                            select + ' AND n.id=ANY(%s::uuid[]) ORDER BY r.embedding <=> %s::vector LIMIT 20',
                            [version, version] + params + nfilter_params + [neighbors, query_vector],
                        ).fetchall()
                        neighbor_rows = [
                            row for row in neighbor_rows
                            if live_map.get(str(row['note_id'])) == row['rev']
                        ]
                        for rank, row in enumerate(neighbor_rows):
                            key = row['citation_id']
                            bonus = .35 / (61 + rank)
                            if key in ranked:
                                ranked[key]['score'] += bonus
                                if 'graph_neighbor' not in ranked[key]['methods']:
                                    ranked[key]['methods'].append('graph_neighbor')
                            else:
                                ranked[key] = {
                                    'hit': _make_indexed_hit(row, q_norm, tokens, ids, heads),
                                    'score': bonus,
                                    'methods': ['graph_neighbor'],
                                    'provenance': 'indexed',
                                }
            except Exception:
                # Graph expansion is optional; local lexical/vector search remains available.
                pass
    # Recheck current generation, authorization and revisions immediately before exposing text.
    result = SearchResults()
    result.semantic_available = available
    with db() as c:
        if (not generation_ready(c, ids, version) or published_heads(c, ids) != heads
                or _policy_epoch(c) != policy_epoch):
            if mode == 'semantic':
                raise HTTPException(503, 'Local semantic index unavailable')
            return canonical_lexical(q, ids, filters=filters)
        live_suffix, live_params = allowed_sql(ids)
        live = {str(n['id']): n['rev'] for n in c.execute('SELECT id,rev FROM notes WHERE NOT deleted' + live_suffix + filter_suffix, live_params + filter_params)}
    hits = []
    for citation_id, entry in sorted(ranked.items(), key=lambda kv: kv[1]['score'], reverse=True):
        hit = dict(entry['hit'])
        nid = str(hit['id'])
        if live.get(nid) != hit['revision']:
            continue
        hit['score'] = entry['score']
        hit['retrieval'] = list(entry['methods'])
        hits.append(hit)
    hits = _diversify(hits, 20)
    result.extend(hits)
    return result
