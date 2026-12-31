"""Pure change plans and snapshot comparisons for collections/items.

No SQL, storage, FastAPI or request globals belong in this module.
"""
import json

from ..domain import collection_rules as rules

MAX_REWRITE_ROWS = rules.MAX_REWRITE_ROWS


def validate_option_remaps(raw, old_props, new_props):
    if raw is None:
        return {}
    if not isinstance(raw, dict):
        raise ValueError('option_remaps must be an object')
    old_map = {p['id']: p for p in old_props if isinstance(p, dict) and isinstance(p.get('id'), str)}
    new_map = {p['id']: p for p in new_props if isinstance(p, dict) and isinstance(p.get('id'), str)}
    out = {}
    for pid, mapping in raw.items():
        if not isinstance(pid, str) or pid not in new_map or pid not in old_map:
            raise ValueError('Unknown option remap property')
        old_prop = old_map[pid]
        new_prop = new_map[pid]
        if old_prop['type'] != new_prop['type'] or new_prop['type'] not in ('select', 'multi_select'):
            raise ValueError('Option remap requires a select property')
        if not isinstance(mapping, dict):
            raise ValueError('Invalid option remap')
        old_opts = rules.option_set(old_prop)
        clean = {}
        for old_val, new_val in mapping.items():
            if not isinstance(old_val, str) or not 1 <= len(old_val) <= 60:
                raise ValueError('Invalid option remap source')
            try:
                old_val.encode('utf-8')
            except UnicodeEncodeError:
                raise ValueError('Invalid option remap source') from None
            if old_val != old_val.strip() or '\x00' in old_val:
                raise ValueError('Invalid option remap source')
            rules.reject_label_chars(old_val)
            if old_opts and old_val not in old_opts:
                raise ValueError('Invalid option remap source')
            if new_val is None:
                clean[old_val] = None
                continue
            if not isinstance(new_val, str) or new_val != new_val.strip() or '\x00' in new_val:
                raise ValueError('Invalid option remap target')
            try:
                new_val.encode('utf-8')
            except UnicodeEncodeError:
                raise ValueError('Invalid option remap target') from None
            validated = rules.validate_cell_value(
                {'id': pid, 'type': 'select', 'options': new_prop.get('options') or []},
                new_val,
            )
            clean[old_val] = validated
        if clean:
            out[pid] = clean
    return out


def option_rewrite_condition(expr_prefix, pid, mapping, new_prop):
    """SQL condition for values that need mapping or are incompatible with the new definition."""
    new_vals = sorted(rules.option_set(new_prop))
    mapping_keys = sorted(mapping.keys())
    clauses = []
    params = []
    if new_prop['type'] == 'select':
        inner = []
        if mapping_keys:
            inner.append(f"({expr_prefix}->>%s) = ANY(%s::text[])")
            params.extend([pid, mapping_keys])
        if new_vals:
            inner.append(f"NOT (({expr_prefix}->>%s) = ANY(%s::text[]))")
            params.extend([pid, new_vals])
        if not inner:
            return None, []
        clauses.append(f"(jsonb_typeof({expr_prefix}->%s)='string' AND (" + ' OR '.join(inner) + '))')
        params.insert(0, pid)
    else:
        conds = []
        if mapping_keys:
            conds.append("e = ANY(%s::text[])")
            params.append(mapping_keys)
        if new_vals:
            conds.append("NOT (e = ANY(%s::text[]))")
            params.append(new_vals)
        if not conds:
            return None, []
        clauses.append(
            f"(jsonb_typeof({expr_prefix}->%s)='array' AND EXISTS ("
            f"SELECT 1 FROM jsonb_array_elements_text({expr_prefix}->%s) e WHERE " + ' OR '.join(conds) + '))'
        )
        params = [pid, pid] + params
    return '(' + ' OR '.join(clauses) + ')', params


def option_value_valid(prop, value):
    if value is None:
        return True
    options = rules.option_set(prop)
    try:
        rules.validate_cell_value(prop, value)
    except ValueError:
        return False
    if prop['type'] == 'select':
        return isinstance(value, str) and (not options or value in options)
    if prop['type'] == 'multi_select':
        return isinstance(value, list) and all(isinstance(v, str) and (not options or v in options) for v in value)
    return True


def effective_snapshot(eff, note_body=None):
    return (
        str(eff['id']), int(eff['rev']),
        str(eff['note_id']) if eff.get('note_id') else None,
        eff['title'], eff['icon'] or '', eff['cover'] or '',
        rules.canonical_json(eff['values'] if isinstance(eff['values'], dict) else {}),
        int(eff['visible_position']) if eff.get('visible_position') is not None else int(eff['position']),
        int(eff['note_rev']) if eff.get('note_rev') is not None else None,
        int(eff['properties_rev']) if eff.get('properties_rev') is not None else 0,
        rules.iso_stamp(eff['updated']), note_body,
    )


def effective_snapshot_json(eff, note_body=None):
    return rules.canonical_json(list(effective_snapshot(eff, note_body)))


def attempted_note_changes(old_values, new_values, props):
    """Compute property-key patch needed to move a linked note map to the new visible values."""
    changes = {}
    for prop in props:
        pid = prop['id']
        old_has = pid in old_values
        new_has = pid in new_values
        if old_has != new_has or (
            old_has and new_has
            and rules.canonical_json(old_values[pid]) != rules.canonical_json(new_values[pid])
        ):
            changes[pid] = new_values.get(pid) if new_has else None
    return changes
