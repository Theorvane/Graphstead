"""SQL effective item queries, ACL-bound counts, ordering and membership reads."""
import json
import math
from decimal import Decimal

from .domain import collection_rules as rules
from . import property_store

UNSET = rules.UNSET

EFFECTIVE_ITEMS_CTE = """
WITH effective_base AS (
    SELECT
        r.id,
        r.collection_id,
        r.workspace_id,
        r.note_id,
        COALESCE(n.title, r.title) AS title,
        CASE WHEN n.id IS NOT NULL THEN n.icon ELSE r.icon END AS icon,
        CASE WHEN n.id IS NOT NULL THEN n.cover ELSE r.cover END AS cover,
        CASE WHEN r.note_id IS NOT NULL THEN COALESCE(np.properties, '{}'::jsonb) ELSE r.values END AS values,
        r.position,
        r.rev,
        r.created,
        CASE WHEN n.id IS NOT NULL THEN GREATEST(r.updated, n.updated, COALESCE(np.updated, r.updated)) ELSE r.updated END AS updated,
        n.rev AS note_rev,
        COALESCE(np.rev, 0) AS properties_rev
    FROM collection_items r
    LEFT JOIN notes n
      ON n.id = r.note_id AND n.workspace_id = r.workspace_id AND NOT n.deleted
    LEFT JOIN note_properties np
      ON np.workspace_id = r.workspace_id AND np.note_id = r.note_id
    WHERE r.collection_id = %s AND r.workspace_id = %s
      AND (r.note_id IS NULL OR (n.id IS NOT NULL AND r.note_id = ANY(%s::uuid[])))
), effective_rows AS (
    SELECT b.*,
           (ROW_NUMBER() OVER (ORDER BY b.position ASC, b.created ASC, b.id ASC) - 1)::int AS visible_position
    FROM effective_base b
)
"""


def readable_note_ids(scope, c) -> set[str]:
    ids = scope.ids(c)
    if not ids:
        return set()
    rows = c.execute(
        'SELECT id FROM notes WHERE workspace_id=%s AND NOT deleted AND id=ANY(%s::uuid[])',
        (scope.principal.workspace_id, list(ids)),
    ).fetchall()
    return {str(r['id']) for r in rows}


def load_effective_item(c, wid, cid, rid, readable):
    readable_list = sorted(readable)
    return c.execute(
        EFFECTIVE_ITEMS_CTE + ' SELECT * FROM effective_rows WHERE id=%s',
        (cid, wid, readable_list, rid),
    ).fetchone()


def visible_item_roster(c, cid, wid, readable):
    return c.execute(
        EFFECTIVE_ITEMS_CTE + ' SELECT id, rev, position, visible_position FROM effective_rows '
        'ORDER BY position, created, id',
        (cid, wid, sorted(readable)),
    ).fetchall()


def count_visible(c, cid, wid, readable):
    row = c.execute(
        EFFECTIVE_ITEMS_CTE + ' SELECT count(*) AS n, '
        'count(*) FILTER (WHERE note_id IS NOT NULL) AS documents FROM effective_rows',
        (cid, wid, sorted(readable)),
    ).fetchone()
    return int(row['n']), int(row['documents'])


def _string_expr(pid):
    return "(CASE WHEN jsonb_typeof(r.values->%s)='string' THEN r.values->>%s ELSE NULL END)", [pid, pid]


def _number_expr(pid):
    return "(CASE WHEN jsonb_typeof(r.values->%s)='number' THEN (r.values->>%s)::numeric ELSE NULL END)", [pid, pid]


def _date_expr(pid):
    sql = ("(CASE WHEN jsonb_typeof(r.values->%s)='string' "
           "AND pg_input_is_valid(r.values->>%s,'date') "
           "THEN (r.values->>%s)::date ELSE NULL END)")
    return sql, [pid, pid, pid]


def _bool_expr(pid):
    return "(CASE WHEN jsonb_typeof(r.values->%s)='boolean' THEN (r.values->>%s)::boolean ELSE NULL END)", [pid, pid]


def _empty_expr(pid):
    sql = ("(r.values->%s IS NULL OR r.values->%s = 'null'::jsonb OR r.values->>%s = '' "
           "OR (jsonb_typeof(r.values->%s)='array' AND jsonb_array_length(r.values->%s)=0))")
    return sql, [pid] * 5


def _clause_sql(ref, op, value, prop_map):
    if ref['kind'] == 'builtin':
        name = ref['name']
        if name == 'title':
            if op == 'contains':
                return 'strpos(lower(r.title), lower(%s)) > 0', [value]
            if op == 'equals':
                return 'r.title = %s', [value]
            if op == 'not_equals':
                return 'r.title <> %s', [value]
            if op == 'is_empty':
                return "r.title = ''", []
            if op == 'is_not_empty':
                return "r.title <> ''", []
        if name == 'position':
            ops = {'equals': '=', 'not_equals': '<>', 'gt': '>', 'gte': '>=', 'lt': '<', 'lte': '<='}
            if op in ops:
                return f'r.visible_position {ops[op]} %s', [value]
            if op == 'between':
                return 'r.visible_position BETWEEN %s AND %s', [value[0], value[1]]
        if name in ('created', 'updated'):
            col = f'r.{name}::date'
            ops = {'equals': '=', 'not_equals': '<>', 'gt': '>', 'gte': '>=', 'lt': '<', 'lte': '<='}
            if op in ops:
                return f'{col} {ops[op]} %s::date', [value]
            if op == 'between':
                return f'{col} BETWEEN %s::date AND %s::date', [value[0], value[1]]
        raise ValueError('Unsupported builtin filter')

    pid = ref['id']
    prop = prop_map[pid]
    ptype = prop['type']
    if op == 'is_empty':
        return _empty_expr(pid)
    if op == 'is_not_empty':
        sql, params = _empty_expr(pid)
        return f'NOT {sql}', params
    if ptype in ('text', 'url', 'select'):
        expr, params = _string_expr(pid)
        if op == 'contains':
            return f'strpos(lower({expr}), lower(%s)) > 0', params + [value]
        if op == 'equals':
            return f'{expr} = %s', params + [value]
        if op == 'not_equals':
            return f'{expr} <> %s', params + [value]
        if op == 'in':
            return f'{expr} = ANY(%s::text[])', params + [list(value)]
        raise ValueError('Unsupported text filter')
    if ptype == 'multi_select':
        if op == 'any':
            sql = ("(jsonb_typeof(r.values->%s)='array' AND EXISTS "
                   "(SELECT 1 FROM jsonb_array_elements_text(r.values->%s) e WHERE e = ANY(%s::text[])))")
            return sql, [pid, pid, list(value)]
        if op == 'all':
            parts = ["jsonb_typeof(r.values->%s)='array'"]
            params = [pid]
            for item in value:
                parts.append("EXISTS (SELECT 1 FROM jsonb_array_elements_text(r.values->%s) e WHERE e = %s)")
                params.extend([pid, item])
            return '(' + ' AND '.join(parts) + ')', params
        raise ValueError('Unsupported multi_select filter')
    if ptype == 'checkbox':
        expr, params = _bool_expr(pid)
        operator = '=' if op == 'equals' else '<>'
        return f'{expr} {operator} %s', params + [value]
    if ptype == 'number':
        expr, params = _number_expr(pid)
        ops = {'equals': '=', 'not_equals': '<>', 'gt': '>', 'gte': '>=', 'lt': '<', 'lte': '<='}
        if op in ops:
            return f'{expr} {ops[op]} %s::numeric', params + [value]
        if op == 'between':
            return f'{expr} BETWEEN %s::numeric AND %s::numeric', params + [value[0], value[1]]
        raise ValueError('Unsupported number filter')
    if ptype == 'date':
        expr, params = _date_expr(pid)
        ops = {'equals': '=', 'not_equals': '<>', 'gt': '>', 'gte': '>=', 'lt': '<', 'lte': '<='}
        if op in ops:
            return f'{expr} {ops[op]} %s::date', params + [value]
        if op == 'between':
            return f'{expr} BETWEEN %s::date AND %s::date', params + [value[0], value[1]]
        raise ValueError('Unsupported date filter')
    raise ValueError('Unsupported filter')


def _group_expr(pid, prop_map):
    ptype = prop_map[pid]['type']
    if ptype == 'checkbox':
        return ("(CASE WHEN jsonb_typeof(r.values->%s)='boolean' "
                "THEN (r.values->>%s)::boolean ELSE NULL END)"), [pid, pid]
    return ("(CASE WHEN jsonb_typeof(r.values->%s)='string' "
            "THEN r.values->>%s ELSE NULL END)"), [pid, pid]


def _sort_expr(ref, prop_map):
    if ref['kind'] == 'builtin':
        name = ref['name']
        if name == 'title':
            return 'lower(r.title)', [], True
        if name == 'position':
            return 'r.visible_position', [], False
        return f'r.{name}', [], False
    pid = ref['id']
    ptype = prop_map[pid]['type']
    if ptype == 'number':
        sql, params = _number_expr(pid)
        return sql, params, False
    if ptype == 'date':
        sql, params = _date_expr(pid)
        return sql, params, False
    if ptype == 'checkbox':
        sql, params = _bool_expr(pid)
        return sql, params, False
    if ptype == 'multi_select':
        sql = "(CASE WHEN jsonb_typeof(r.values->%s)='array' THEN r.values->%s::text ELSE NULL END)"
        return sql, [pid, pid], True
    sql, params = _string_expr(pid)
    return f'lower({sql})', params, True


def _wire_number(value):
    if value is None:
        return None
    if isinstance(value, Decimal):
        if not value.is_finite():
            return None
        if value == value.to_integral_value():
            return int(value)
        converted = float(value)
        return converted if math.isfinite(converted) else str(value)
    return value


def _summary_entry(pid, op, row):
    populated = (
        int(row['populated_count'])
        if row is not None and row.get('populated_count') is not None else 0
    )
    if op == 'populated_count':
        value = populated
    elif populated == 0 or row is None:
        value = None
    elif op == 'sum':
        value = _wire_number(row.get('sum_value'))
    else:
        value = _wire_number(row.get('avg_value'))
    return {
        'property_id': pid,
        'op': op,
        'value': value,
        'populated_count': populated,
    }


def run_collection_query(
    c,
    scope,
    crow,
    *,
    view_id=None,
    q=None,
    filters=None,
    filter_match=None,
    sorts=None,
    group_by=UNSET,
    group_key=UNSET,
    date_property_id=None,
    date_from=None,
    date_to=None,
    undated_only=False,
    limit=50,
    offset=0,
    lang='ko',
    allowed_note_ids=None,
    collect_sources=False,
    summaries=None,
):
    cid = str(crow['id'])
    wid = str(crow['workspace_id'])
    props = property_store.canonical_properties(
        c, wid, crow['properties'] if isinstance(crow['properties'], list) else [])
    prop_map = {p['id']: p for p in props if isinstance(p, dict) and isinstance(p.get('id'), str)}
    views, default_view_id, default_view_kind = rules.effective_views(crow, lang)
    selected_view = None
    if view_id is not None:
        if not isinstance(view_id, str):
            raise ValueError('Invalid view_id')
        selected_view = next((v for v in views if isinstance(v, dict) and v.get('id') == view_id), None)
        if selected_view is None:
            raise ValueError('Unknown view')
        if filters is None:
            filters = selected_view.get('filters')
            if filter_match is None:
                filter_match = selected_view.get('filter_match', 'and')
        if sorts is None:
            sorts = selected_view.get('sorts')
        if group_by is UNSET:
            group_by = selected_view.get('group_by')
        if date_property_id is None:
            date_property_id = selected_view.get('date_property_id')
    if group_by is UNSET:
        group_by = None
    if filter_match is None:
        filter_match = 'and'
    if filter_match not in ('and', 'or'):
        raise ValueError('Invalid filter_match')
    if q is not None:
        q = rules.plain_text(q, maximum=240, label='query') if q != '' else None
    clauses, match = rules.validate_filters(filters, prop_map, match=filter_match)
    sort_specs = rules.validate_sorts(sorts, prop_map)
    gb_pid = rules.validate_group_by(group_by, prop_map)
    date_pid = rules.validate_date_property(date_property_id, prop_map)
    if date_from is not None and not rules.valid_date_string(date_from):
        raise ValueError('Invalid date_from')
    if date_to is not None and not rules.valid_date_string(date_to):
        raise ValueError('Invalid date_to')
    if date_from is not None and date_to is not None and date_from > date_to:
        raise ValueError('Invalid date range')
    if (date_from is not None or date_to is not None) and date_pid is None:
        raise ValueError('date_property_id is required for a date range')
    if type(undated_only) is not bool:
        raise ValueError('undated_only must be a boolean')
    if undated_only and date_pid is None:
        raise ValueError('date_property_id is required for undated_only')
    if undated_only and (date_from is not None or date_to is not None):
        raise ValueError('undated_only cannot be combined with a date range')
    limit = rules.strict_int(limit, 'limit', minimum=1, maximum=500)
    offset = rules.strict_int(offset, 'offset', minimum=0)
    summary_specs = rules.validate_summaries(summaries, prop_map)

    readable = readable_note_ids(scope, c)
    if allowed_note_ids is not None:
        readable &= {str(x) for x in allowed_note_ids}
    readable_list = sorted(readable)
    cte_params = [cid, wid, readable_list]
    base_where = ['r.collection_id=%s', 'r.workspace_id=%s']
    base_params = [cid, wid]

    if q:
        conds = ['strpos(lower(r.title), lower(%s)) > 0']
        qparams = [q]
        for prop in props:
            if not isinstance(prop, dict) or not isinstance(prop.get('id'), str):
                continue
            pid = prop['id']
            ptype = prop.get('type')
            if ptype in ('text', 'url', 'select', 'date'):
                conds.append("(jsonb_typeof(r.values->%s)='string' AND strpos(lower(r.values->>%s), lower(%s)) > 0)")
                qparams.extend([pid, pid, q])
            elif ptype in ('number', 'checkbox'):
                json_type = 'boolean' if ptype == 'checkbox' else 'number'
                conds.append(
                    f"(jsonb_typeof(r.values->%s)='{json_type}' AND "
                    "strpos(lower(r.values->>%s), lower(%s)) > 0)"
                )
                qparams.extend([pid, pid, q])
            elif ptype == 'multi_select':
                conds.append("(jsonb_typeof(r.values->%s)='array' AND EXISTS (SELECT 1 FROM jsonb_array_elements_text(r.values->%s) e WHERE strpos(lower(e), lower(%s)) > 0))")
                qparams.extend([pid, pid, q])
        base_where.append('(' + ' OR '.join(conds) + ')')
        base_params.extend(qparams)

    if clauses:
        frags = []
        fparams = []
        for clause in clauses:
            sql, params = _clause_sql(clause['field'], clause['op'], clause['value'], prop_map)
            frags.append('(' + sql + ')')
            fparams.extend(params)
        joiner = ' AND ' if match == 'and' else ' OR '
        base_where.append('(' + joiner.join(frags) + ')')
        base_params.extend(fparams)

    if date_from is not None or date_to is not None:
        expr, dparams = _date_expr(date_pid)
        parts = []
        params_part = []
        if date_from is not None:
            parts.append(f'{expr} >= %s::date')
            params_part.extend(dparams + [date_from])
        if date_to is not None:
            parts.append(f'{expr} <= %s::date')
            params_part.extend(dparams + [date_to])
        base_where.append('(' + ' AND '.join(parts) + ')')
        base_params.extend(params_part)
    elif undated_only:
        expr, dparams = _date_expr(date_pid)
        base_where.append(f'({expr} IS NULL)')
        base_params.extend(dparams)

    total_row = c.execute(
        EFFECTIVE_ITEMS_CTE + 'SELECT count(*) AS n, '
        'count(*) FILTER (WHERE note_id IS NOT NULL) AS documents FROM effective_rows r',
        cte_params,
    ).fetchone()
    item_count = int(total_row['n'])
    document_count = int(total_row['documents'])
    source_note_ids = []
    if collect_sources:
        source_rows = c.execute(
            EFFECTIVE_ITEMS_CTE + 'SELECT DISTINCT r.note_id FROM effective_rows r '
            'WHERE r.note_id IS NOT NULL ORDER BY r.note_id',
            cte_params,
        ).fetchall()
        source_note_ids = [str(r['note_id']) for r in source_rows]

    group_totals = []
    if gb_pid:
        gexpr, gparams = _group_expr(gb_pid, prop_map)
        base_sql = ' AND '.join(base_where)
        grouped = c.execute(
            EFFECTIVE_ITEMS_CTE + f"SELECT {gexpr} AS key, count(*) AS n FROM effective_rows r WHERE {base_sql} "
            'GROUP BY 1 ORDER BY 1 NULLS LAST',
            cte_params + gparams + base_params,
        ).fetchall()
        group_totals = [{'key': r['key'], 'count': int(r['n'])} for r in grouped]

    summaries_result = None
    if summary_specs is not None:
        base_sql = ' AND '.join(base_where)
        pids = list(dict.fromkeys(spec['property_id'] for spec in summary_specs))
        filtered_results = {}
        grouped_results = {}
        for pid in pids:
            expr, expr_params = _number_expr(pid)
            row = c.execute(
                EFFECTIVE_ITEMS_CTE
                + f", scoped AS (SELECT {expr} AS v FROM effective_rows r WHERE {base_sql}) "
                "SELECT count(v) AS populated_count, sum(v) AS sum_value, avg(v) AS avg_value "
                "FROM scoped WHERE v::text NOT IN ('NaN', 'Infinity', '-Infinity')",
                cte_params + expr_params + base_params,
            ).fetchone()
            filtered_results[pid] = row
            if gb_pid:
                gexpr, gparams = _group_expr(gb_pid, prop_map)
                group_rows = c.execute(
                    EFFECTIVE_ITEMS_CTE
                    + f", scoped AS (SELECT {gexpr} AS group_key, {expr} AS v "
                    f"FROM effective_rows r WHERE {base_sql}) "
                    "SELECT group_key, "
                    "count(v) FILTER (WHERE v::text NOT IN ('NaN', 'Infinity', '-Infinity')) AS populated_count, "
                    "sum(v) FILTER (WHERE v::text NOT IN ('NaN', 'Infinity', '-Infinity')) AS sum_value, "
                    "avg(v) FILTER (WHERE v::text NOT IN ('NaN', 'Infinity', '-Infinity')) AS avg_value "
                    "FROM scoped GROUP BY group_key ORDER BY group_key NULLS LAST",
                    cte_params + gparams + expr_params + base_params,
                ).fetchall()
                grouped_results[pid] = {r['group_key']: r for r in group_rows}
        filtered_entries = [
            _summary_entry(spec['property_id'], spec['op'], filtered_results.get(spec['property_id']))
            for spec in summary_specs
        ]
        group_entries = []
        if gb_pid:
            for total in group_totals:
                key = total['key']
                entries = [
                    _summary_entry(
                        spec['property_id'], spec['op'],
                        grouped_results.get(spec['property_id'], {}).get(key),
                    )
                    for spec in summary_specs
                ]
                group_entries.append({'key': key, 'summaries': entries})
        summaries_result = {'filtered': filtered_entries, 'groups': group_entries}

    final_where = list(base_where)
    final_params = list(base_params)
    if group_key is not UNSET:
        if not gb_pid:
            raise ValueError('group_key requires group_by')
        gexpr, gparams = _group_expr(gb_pid, prop_map)
        if group_key is None:
            final_where.append(f'{gexpr} IS NULL')
            final_params.extend(gparams)
        else:
            if prop_map[gb_pid]['type'] == 'checkbox':
                if type(group_key) is not bool:
                    if group_key in ('true', 'false'):
                        group_key = group_key == 'true'
                    else:
                        raise ValueError('Invalid group_key')
            else:
                group_key = rules.plain_text(group_key, maximum=60, label='group_key')
            final_where.append(f'{gexpr} = %s')
            final_params.extend(gparams + [group_key])

    final_sql = ' AND '.join(final_where)
    matched_row = c.execute(
        EFFECTIVE_ITEMS_CTE + f'SELECT count(*) AS n FROM effective_rows r WHERE {final_sql}',
        cte_params + final_params,
    ).fetchone()
    matched_count = int(matched_row['n'])

    order_parts = []
    order_params = []
    for spec in sort_specs:
        expr, params, is_text = _sort_expr(spec['field'], prop_map)
        direction = 'ASC' if spec['direction'] == 'asc' else 'DESC'
        if is_text:
            expr = f'{expr} COLLATE "C"'
        order_parts.append(f'{expr} {direction} NULLS LAST')
        order_params.extend(params)
    order_parts.extend(['r.visible_position ASC', 'r.position ASC', 'r.created ASC', 'r.id ASC'])

    rows = c.execute(
        EFFECTIVE_ITEMS_CTE + f'SELECT r.* FROM effective_rows r WHERE {final_sql} '
        f'ORDER BY {", ".join(order_parts)} LIMIT %s OFFSET %s',
        cte_params + final_params + order_params + [limit + 1, offset],
    ).fetchall()
    has_more = len(rows) > limit or offset + min(len(rows), limit) < matched_count
    page_rows = rows[:limit]
    result = {
        'items': page_rows,
        'properties': props,
        'item_count': item_count,
        'document_count': document_count,
        'matched_count': matched_count,
        'group_totals': group_totals,
        'has_more': has_more,
        'page_size': limit,
        'offset': offset,
        'rev': int(crow['rev']),
        'content_rev': int(crow['content_rev']),
        'views': views,
        'default_view_id': default_view_id,
        'default_view_kind': default_view_kind,
        'group_by': gb_pid,
    }
    if collect_sources:
        result['source_note_ids'] = source_note_ids
    if summaries_result is not None:
        result['summaries'] = summaries_result
    return result
