"""Pure, source-preserving heading parsing and fail-closed revision lineage.

Headings are identified by opaque server-minted PostgreSQL UUID anchors, never by
slugs, titles, ordinals, editor segments or transient collaborative identifiers.
This module has no storage, environment, or network dependencies.
"""
from __future__ import annotations

from dataclasses import dataclass
from hashlib import sha256

PARSER_VERSION = 'heading-anchors-v1'

_BOM = b'\xef\xbb\xbf'


class LineageGap(ValueError):
    """The retained predecessor mapping is absent, corrupt or inconsistent."""


@dataclass(frozen=True)
class Heading:
    index: int
    level: int
    start: int
    end: int
    section_end: int
    title: str
    body_digest: str


@dataclass(frozen=True)
class ParsedDocument:
    source: bytes
    source_hash: str
    headings: tuple[Heading, ...]

    def heading_bytes(self, heading: Heading) -> bytes:
        return self.source[heading.start:heading.end]

    def body_bytes(self, heading: Heading) -> bytes:
        return self.source[heading.end:heading.section_end]


@dataclass(frozen=True)
class PreviousAnchor:
    anchor_id: str
    heading_start: int
    heading_end: int
    section_end: int
    level: int


@dataclass(frozen=True)
class NewHeadingMatch:
    heading_index: int
    anchor_id: str | None
    match_reason: str


@dataclass(frozen=True)
class RetiredAnchor:
    anchor_id: str
    state: str
    reason: str


@dataclass(frozen=True)
class LineageDecision:
    new_headings: tuple[NewHeadingMatch, ...]
    retired: tuple[RetiredAnchor, ...]


def _split_lines(raw: bytes):
    lines = []
    start = 0
    length = len(raw)
    while start < length:
        nl = raw.find(b'\n', start)
        if nl < 0:
            lines.append((start, raw[start:length], length))
            break
        if nl > start and raw[nl - 1:nl] == b'\r':
            content_end = nl - 1
            next_start = nl + 1
        else:
            content_end = nl
            next_start = nl + 1
        lines.append((start, raw[start:content_end], content_end))
        start = next_start
    return lines


def _leading_spaces(line: bytes) -> int | None:
    count = 0
    while count < len(line) and count < 4 and line[count:count + 1] == b' ':
        count += 1
    if count >= 4:
        return None
    if count < len(line) and line[count:count + 1] == b'\t':
        return None
    return count


def _opens_fence(line: bytes):
    lead = _leading_spaces(line)
    if lead is None:
        return None
    rest = line[lead:]
    if rest.startswith(b'```'):
        char = b'`'
    elif rest.startswith(b'~~~'):
        char = b'~'
    else:
        return None
    count = 0
    while rest[count:count + 1] == char:
        count += 1
    if count < 3:
        return None
    if char == b'`' and b'`' in rest[count:]:
        return None
    return char, count


def _closes_fence(line: bytes, fence) -> bool:
    lead = _leading_spaces(line)
    if lead is None:
        return False
    rest = line[lead:]
    char, minimum = fence
    count = 0
    while rest[count:count + 1] == char:
        count += 1
    if count < minimum:
        return False
    return rest[count:].strip(b' \t') == b''


def _frontmatter_end(lines) -> int:
    """Return the closing line index of leading closed YAML frontmatter."""
    if not lines:
        return -1

    def view(index):
        line_bytes = lines[index][1]
        if index == 0 and line_bytes.startswith(_BOM):
            line_bytes = line_bytes[len(_BOM):]
        return line_bytes.strip()

    if view(0) != b'---':
        return -1
    for index in range(1, len(lines)):
        if view(index) in (b'---', b'...'):
            return index
    return -1


def _is_setext_underline(line: bytes):
    lead = _leading_spaces(line)
    if lead is None:
        return None
    rest = line[lead:].rstrip(b' \t')
    if not rest:
        return None
    if rest[:1] == b'=' and rest == b'=' * len(rest):
        return 1
    if rest[:1] == b'-' and rest == b'-' * len(rest):
        return 2
    return None


def _parse_atx(line: bytes):
    lead = _leading_spaces(line)
    if lead is None:
        return None
    rest = line[lead:]
    count = 0
    while rest[count:count + 1] == b'#' and count < 7:
        count += 1
    if count < 1 or count > 6:
        return None
    after = rest[count:]
    if after and after[:1] not in (b' ', b'\t'):
        return None
    content = after.lstrip(b' \t').rstrip(b' \t')
    trailing = len(content)
    while trailing > 0 and content[trailing - 1:trailing] == b'#':
        trailing -= 1
    if trailing < len(content) and (trailing == 0 or content[trailing - 1:trailing] in (b' ', b'\t')):
        content = content[:trailing].rstrip(b' \t')
    return count, lead, content


def _can_be_setext_text(line: bytes) -> bool:
    lead = _leading_spaces(line)
    if lead is None:
        return False
    rest = line[lead:]
    if not rest.strip(b' \t'):
        return False
    if _parse_atx(line) is not None or _opens_fence(line) is not None:
        return False
    if rest[:1] in (b'>', b'#'):
        return False
    stripped = rest.strip(b' \t')
    if stripped in (b'---', b'***', b'___') or all(
        byte in (32, 9) for byte in stripped
    ):
        return False
    if stripped[:2] in (b'- ', b'* ', b'+ '):
        return False
    return True


def parse_headings(content: str | bytes) -> ParsedDocument:
    raw = content.encode('utf-8') if isinstance(content, str) else bytes(content)
    lines = _split_lines(raw)
    metadata_end = _frontmatter_end(lines)
    found = []
    fence = None
    previous_text = None
    for index, (line_start, line_bytes, line_end) in enumerate(lines):
        if index <= metadata_end:
            previous_text = None
            continue
        bom = len(_BOM) if index == 0 and line_bytes.startswith(_BOM) else 0
        logical = line_bytes[bom:]
        logical_start = line_start + bom
        if fence is not None:
            if _closes_fence(logical, fence):
                fence = None
            previous_text = None
            continue
        opened = _opens_fence(logical)
        if opened is not None:
            fence = opened
            previous_text = None
            continue
        atx = _parse_atx(logical)
        if atx is not None:
            level, lead, title_bytes = atx
            found.append({
                'level': level,
                'start': logical_start + lead,
                'end': line_end,
                'title': title_bytes.decode('utf-8'),
            })
            previous_text = None
            continue
        underline = _is_setext_underline(logical)
        if underline is not None and previous_text is not None:
            prev_start, prev_title_bytes = previous_text
            found.append({
                'level': underline,
                'start': prev_start,
                'end': line_end,
                'title': prev_title_bytes.decode('utf-8'),
            })
            previous_text = None
            continue
        if _can_be_setext_text(logical):
            lead = _leading_spaces(logical) or 0
            content_bytes = logical[lead:].strip(b' \t')
            previous_text = (logical_start + lead, content_bytes)
        else:
            previous_text = None

    headings = []
    for index, item in enumerate(found):
        section_end = len(raw)
        for following in found[index + 1:]:
            if following['level'] <= item['level']:
                section_end = following['start']
                break
        body = raw[item['end']:section_end]
        headings.append(Heading(
            index=index,
            level=item['level'],
            start=item['start'],
            end=item['end'],
            section_end=section_end,
            title=item['title'],
            body_digest=sha256(body).hexdigest(),
        ))
    return ParsedDocument(
        source=raw,
        source_hash=sha256(raw).hexdigest(),
        headings=tuple(headings),
    )


def ancestor_plan(doc: ParsedDocument):
    parents = {}
    stack = []
    for heading in doc.headings:
        while stack and doc.headings[stack[-1]].level >= heading.level:
            stack.pop()
        parents[heading.index] = stack[-1] if stack else None
        stack.append(heading.index)
    return parents


def _document_units(doc: ParsedDocument, parents):
    """Return distinctive subtree lines and word tokens per heading.

    Repeated boilerplate shared by multiple headings is not transfer evidence.
    Ancestor subtree units include unique direct units from their descendants.
    """
    lines_per_heading = []
    tokens_per_heading = []
    for heading in doc.headings:
        next_start = (
            doc.headings[heading.index + 1].start
            if heading.index + 1 < len(doc.headings)
            else heading.section_end
        )
        direct = doc.source[heading.end:next_start]
        lines = set()
        for line in direct.split(b'\n'):
            line = line.rstrip(b'\r \t').lstrip(b' \t')
            if line:
                lines.add(line.decode('utf-8'))
        tokens = set()
        for line in lines:
            for token in line.split():
                if any(char.isalnum() or char == '_' for char in token):
                    tokens.add(token)
        lines_per_heading.append(lines)
        tokens_per_heading.append(tokens)
    line_counts = {}
    for lines in lines_per_heading:
        for line in lines:
            line_counts[line] = line_counts.get(line, 0) + 1
    token_counts = {}
    for tokens in tokens_per_heading:
        for token in tokens:
            token_counts[token] = token_counts.get(token, 0) + 1
    subtree_lines = [
        set(line for line in lines if line_counts[line] == 1)
        for lines in lines_per_heading
    ]
    subtree_tokens = [
        set(token for token in tokens if token_counts[token] == 1)
        for tokens in tokens_per_heading
    ]
    for index in range(len(doc.headings) - 1, -1, -1):
        parent = parents[index]
        if parent is not None:
            subtree_lines[parent].update(subtree_lines[index])
            subtree_tokens[parent].update(subtree_tokens[index])
    return [
        (frozenset(subtree_lines[index]), frozenset(subtree_tokens[index]))
        for index in range(len(doc.headings))
    ]


def _tree_info(doc: ParsedDocument):
    parents = ancestor_plan(doc)
    raw = [doc.heading_bytes(heading) for heading in doc.headings]
    ordinals = {}
    counts = {}
    for heading in doc.headings:
        parent = parents[heading.index]
        ordinal = counts.get(parent, 0)
        ordinals[heading.index] = ordinal
        counts[parent] = ordinal + 1
    paths = []
    for heading in doc.headings:
        chain = []
        current = heading.index
        while current is not None:
            chain.append((
                doc.headings[current].level,
                raw[current],
                ordinals[current],
            ))
            current = parents[current]
        paths.append(tuple(reversed(chain)))
    return parents, raw, paths


def _lowest_common_ancestor(parents, indices):
    if not indices:
        return None
    current = indices[0]
    while current is not None:
        common = True
        for index in indices[1:]:
            walk = index
            while walk is not None and walk != current:
                walk = parents[walk]
            if walk != current:
                common = False
                break
        if common:
            return current
        current = parents[current]
    return None


def _branch_roots(parents, indices, ancestor):
    branches = set()
    for index in indices:
        if ancestor is not None and index == ancestor:
            continue
        current = index
        if ancestor is None:
            while parents[current] is not None:
                current = parents[current]
            branches.add(current)
            continue
        parent = parents[current]
        while parent is not None and parent != ancestor:
            current = parent
            parent = parents[current]
        if parent == ancestor:
            branches.add(current)
    return sorted(branches)


def _old_anchor_map(
    old_doc: ParsedDocument,
    old_anchors: tuple[PreviousAnchor, ...] | list[PreviousAnchor],
) -> dict[int, str]:
    if not old_anchors:
        if old_doc.headings:
            raise LineageGap('Missing heading anchor mapping for predecessor')
        return {}
    starts = {heading.start: heading for heading in old_doc.headings}
    seen = set()
    mapped = {}
    for anchor in old_anchors:
        if anchor.heading_start in seen:
            raise LineageGap('Duplicate mapped heading start')
        heading = starts.get(anchor.heading_start)
        if heading is None:
            raise LineageGap('Mapped heading is absent from predecessor')
        if (
            anchor.heading_end != heading.end
            or anchor.section_end != heading.section_end
            or anchor.level != heading.level
        ):
            raise LineageGap('Mapped heading span disagrees with predecessor')
        seen.add(anchor.heading_start)
        mapped[heading.index] = anchor.anchor_id
    if len(mapped) != len(old_doc.headings):
        raise LineageGap('Predecessor heading mapping is incomplete')
    return mapped


def baseline_decision(new_doc: ParsedDocument, reason: str = 'baseline') -> LineageDecision:
    return LineageDecision(
        new_headings=tuple(
            NewHeadingMatch(heading.index, None, reason)
            for heading in new_doc.headings
        ),
        retired=(),
    )


def reconcile_lineage(
    old_doc: ParsedDocument,
    old_anchors: tuple[PreviousAnchor, ...] | list[PreviousAnchor],
    new_doc: ParsedDocument,
) -> LineageDecision:
    old_to_anchor = _old_anchor_map(old_doc, old_anchors)
    old_count = len(old_doc.headings)
    new_count = len(new_doc.headings)

    if old_doc.source == new_doc.source:
        if old_count != new_count:
            raise LineageGap('Identical source produced different headings')
        return LineageDecision(
            new_headings=tuple(
                NewHeadingMatch(
                    heading.index,
                    old_to_anchor[heading.index],
                    'restored',
                )
                for heading in new_doc.headings
            ),
            retired=(),
        )

    old_bodies = [old_doc.body_bytes(h) for h in old_doc.headings]
    new_bodies = [new_doc.body_bytes(h) for h in new_doc.headings]
    old_raw = [old_doc.heading_bytes(h) for h in old_doc.headings]
    new_raw = [new_doc.heading_bytes(h) for h in new_doc.headings]
    old_parents, old_raw, old_paths = _tree_info(old_doc)
    new_parents, new_raw, new_paths = _tree_info(new_doc)
    old_units = _document_units(old_doc, old_parents)
    new_units = _document_units(new_doc, new_parents)
    new_path_index = {path: index for index, path in enumerate(new_paths)}
    old_path_index = {path: index for index, path in enumerate(old_paths)}
    old_path_to_new = {
        old_index: new_path_index[path]
        for old_index, path in enumerate(old_paths)
        if path in new_path_index
    }
    new_path_to_old = {
        new_index: old_path_index[path]
        for new_index, path in enumerate(new_paths)
        if path in old_path_index
    }
    old_raw_groups = {}
    for index, raw in enumerate(old_raw):
        old_raw_groups.setdefault(raw, []).append(index)
    new_raw_groups = {}
    for index, raw in enumerate(new_raw):
        new_raw_groups.setdefault(raw, []).append(index)
    old_body_groups = {}
    for index, body in enumerate(old_bodies):
        if body.strip(b' \t\r\n'):
            old_body_groups.setdefault(sha256(body).hexdigest(), []).append(index)
    new_body_groups = {}
    for index, body in enumerate(new_bodies):
        if body.strip(b' \t\r\n'):
            new_body_groups.setdefault(sha256(body).hexdigest(), []).append(index)

    # Detect one-to-many and many-to-one subtree transfers before ordinary
    # matches. Compare distinct receiving/contributing branches below their
    # common ancestor so shared roots do not collapse nested branches.
    split_old = set()
    merge_old = set()
    transfer_new = set()
    for old_index in range(old_count):
        for unit_kind in (0, 1):
            old_set = old_units[old_index][unit_kind]
            if not old_set:
                continue
            holders = [
                new_index
                for new_index in range(new_count)
                if old_set & new_units[new_index][unit_kind]
            ]
            lca = _lowest_common_ancestor(new_parents, holders)
            branches = _branch_roots(new_parents, holders, lca)
            if len(branches) < 2 or any(
                old_set <= new_units[branch][unit_kind] for branch in branches
            ):
                continue
            if lca is not None and old_path_to_new.get(old_index) == lca:
                continue
            split_old.add(old_index)
            transfer_new.update(branches)
    for new_index in range(new_count):
        for unit_kind in (0, 1):
            new_set = new_units[new_index][unit_kind]
            if not new_set:
                continue
            sources = [
                old_index
                for old_index in range(old_count)
                if new_set & old_units[old_index][unit_kind]
            ]
            lca = _lowest_common_ancestor(old_parents, sources)
            branches = _branch_roots(old_parents, sources, lca)
            if len(branches) < 2 or any(
                new_set <= old_units[branch][unit_kind] for branch in branches
            ):
                continue
            if lca is not None and new_path_to_old.get(new_index) == lca:
                continue
            merge_old.update(branches)
            transfer_new.add(new_index)

    old_transfer = split_old | merge_old

    candidates_by_old = {}

    def add_candidate(old_index, new_index, reason):
        existing = candidates_by_old.setdefault(old_index, {}).get(new_index)
        chosen = existing or reason
        candidates_by_old[old_index][new_index] = chosen

    for raw, old_group in old_raw_groups.items():
        new_group = new_raw_groups.get(raw)
        if old_group and new_group and len(old_group) == 1 and len(new_group) == 1:
            old_index = old_group[0]
            new_index = new_group[0]
            if old_paths[old_index] == new_paths[new_index]:
                add_candidate(old_index, new_index, 'unchanged')

    for digest, old_group in old_body_groups.items():
        new_group = new_body_groups.get(digest)
        if (
            old_group and new_group
            and len(old_group) == 1 and len(new_group) == 1
            and old_bodies[old_group[0]] == new_bodies[new_group[0]]
        ):
            add_candidate(old_group[0], new_group[0], 'subtree')

    conflict_old = set()
    conflict_new = set()
    filtered_old = {}
    filtered_new = {}
    for old_index, targets in candidates_by_old.items():
        if old_index in old_transfer:
            continue
        kept = {j: reason for j, reason in targets.items() if j not in transfer_new}
        if kept:
            filtered_old[old_index] = kept
            for new_index in kept:
                filtered_new.setdefault(new_index, {})[old_index] = kept[new_index]
    for old_index, targets in filtered_old.items():
        if len(targets) > 1:
            conflict_old.add(old_index)
            conflict_new.update(targets)
    for new_index, sources in filtered_new.items():
        if len(sources) > 1:
            conflict_new.add(new_index)
            conflict_old.update(sources)

    accepted_old_to_new = {}
    for old_index, targets in filtered_old.items():
        if old_index in conflict_old:
            continue
        for new_index, reason in targets.items():
            if new_index in conflict_new:
                conflict_old.add(old_index)
                continue
            accepted_old_to_new[old_index] = (new_index, reason)
    accepted_new_to_old = {
        new_index: old_index
        for old_index, (new_index, _reason) in accepted_old_to_new.items()
    }
    fresh_new = {
        index for index in range(new_count) if index not in accepted_new_to_old
    }

    new_headings = []
    for index in range(new_count):
        if index in accepted_new_to_old:
            old_index = accepted_new_to_old[index]
            _new_index, reason = accepted_old_to_new[old_index]
            match = NewHeadingMatch(index, old_to_anchor[old_index], reason)
        elif index in transfer_new:
            match = NewHeadingMatch(index, None, 'fresh_transfer')
        else:
            match = NewHeadingMatch(index, None, 'fresh')
        new_headings.append(match)

    retired = []
    accepted_old_indices = set(accepted_old_to_new)
    for old_index in range(old_count):
        if old_index in accepted_old_indices:
            continue
        anchor_id = old_to_anchor[old_index]
        if old_index in split_old:
            retired.append(RetiredAnchor(anchor_id, 'ambiguous', 'split'))
            continue
        if old_index in merge_old:
            retired.append(RetiredAnchor(anchor_id, 'ambiguous', 'merge'))
            continue
        if old_index in conflict_old:
            retired.append(RetiredAnchor(anchor_id, 'ambiguous', 'conflict'))
            continue
        raw_group = old_raw_groups.get(old_raw[old_index], [])
        body_group = old_body_groups.get(sha256(old_bodies[old_index]).hexdigest(), [])
        duplicate_evidence = len(raw_group) > 1 or len(body_group) > 1
        if duplicate_evidence:
            retired.append(RetiredAnchor(anchor_id, 'ambiguous', 'duplicate'))
            continue
        if fresh_new:
            retired.append(RetiredAnchor(anchor_id, 'ambiguous', 'unresolved'))
        else:
            retired.append(RetiredAnchor(anchor_id, 'deleted', 'deleted'))

    # Every predecessor anchor must be either accepted live or retired once.
    if len(accepted_old_indices) + len(retired) != old_count:
        raise LineageGap('Lineage did not account for every predecessor anchor')
    if len(new_headings) != new_count:
        raise LineageGap('Lineage did not account for every successor heading')
    return LineageDecision(
        new_headings=tuple(new_headings),
        retired=tuple(retired),
    )
