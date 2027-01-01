"""Pure, source-preserving heading parsing and fail-closed revision lineage.

Headings are identified by opaque server-minted PostgreSQL UUID anchors, never by
slugs, titles, ordinals, editor segments or transient collaborative identifiers.
This module has no storage, environment, or network dependencies.
"""
from __future__ import annotations

from bisect import bisect_left, bisect_right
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


def _direct_units(doc: ParsedDocument, parents):
    """Return distinguishing units directly owned by each heading.

    Units are direct body lines, direct body word tokens and immediate child
    section identities. Repeated boilerplate or duplicate child sections are
    excluded so transfer detection only observes actual redistribution.
    """
    lines_per_heading = []
    tokens_per_heading = []
    children_per_heading = []
    children_by_parent = {}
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
        children_per_heading.append(set())
    for heading in doc.headings:
        parent = parents[heading.index]
        if parent is not None:
            children_by_parent.setdefault(parent, []).append(heading.index)
    for parent_index, child_indices in children_by_parent.items():
        for child_index in child_indices:
            child = doc.headings[child_index]
            section = doc.source[child.start:child.section_end]
            children_per_heading[parent_index].add(
                'child:' + sha256(section).hexdigest()
            )
    line_counts = {}
    for lines in lines_per_heading:
        for line in lines:
            line_counts[line] = line_counts.get(line, 0) + 1
    token_counts = {}
    for tokens in tokens_per_heading:
        for token in tokens:
            token_counts[token] = token_counts.get(token, 0) + 1
    child_counts = {}
    for children in children_per_heading:
        for child in children:
            child_counts[child] = child_counts.get(child, 0) + 1
    return [
        (
            frozenset(
                line for line in lines_per_heading[index]
                if line_counts[line] == 1
            ),
            frozenset(
                token for token in tokens_per_heading[index]
                if token_counts[token] == 1
            ),
            frozenset(
                child for child in children_per_heading[index]
                if child_counts[child] == 1
            ),
        )
        for index in range(len(doc.headings))
    ]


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
    old_parents = ancestor_plan(old_doc)
    new_parents = ancestor_plan(new_doc)
    old_units = _direct_units(old_doc, old_parents)
    new_units = _direct_units(new_doc, new_parents)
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

    raw_candidates = {}
    for raw, old_group in old_raw_groups.items():
        new_group = new_raw_groups.get(raw)
        if old_group and new_group and len(old_group) == 1 and len(new_group) == 1:
            raw_candidates[old_group[0]] = new_group[0]
    raw_reverse = {
        new_index: old_index for old_index, new_index in raw_candidates.items()
    }

    strong_candidates = {}
    for digest, old_group in old_body_groups.items():
        new_group = new_body_groups.get(digest)
        if (
            old_group and new_group
            and len(old_group) == 1 and len(new_group) == 1
            and old_bodies[old_group[0]] == new_bodies[new_group[0]]
        ):
            strong_candidates[old_group[0]] = new_group[0]

    # Detect actual redistribution from directly owned distinguishing units:
    # direct body lines/tokens, immediate child section identities and proven
    # matched child anchors. Combine all evidence kinds into one ownership map
    # per old/new parent before checking >=2 cardinality.
    old_children = [[] for _ in range(old_count)]
    for heading in old_doc.headings:
        parent = old_parents[heading.index]
        if parent is not None:
            old_children[parent].append(heading.index)
    old_receivers = [set() for _ in range(old_count)]
    new_contributors = [set() for _ in range(new_count)]
    for old_index in range(old_count):
        for unit_kind in (0, 1, 2):
            old_set = old_units[old_index][unit_kind]
            if not old_set:
                continue
            for new_index in range(new_count):
                if old_set & new_units[new_index][unit_kind]:
                    old_receivers[old_index].add(new_index)
                    new_contributors[new_index].add(old_index)
    for old_parent_heading in range(old_count):
        for old_child in old_children[old_parent_heading]:
            new_child = strong_candidates.get(old_child)
            if new_child is None:
                continue
            new_parent = new_parents.get(new_child)
            if new_parent is None:
                continue
            old_receivers[old_parent_heading].add(new_parent)
            new_contributors[new_parent].add(old_parent_heading)

    split_old = {
        old_index for old_index in range(old_count)
        if len(old_receivers[old_index]) >= 2
    }
    merge_old = set()
    transfer_new = set()
    for new_index in range(new_count):
        if len(new_contributors[new_index]) >= 2:
            merge_old.update(new_contributors[new_index])
            transfer_new.add(new_index)
    for old_index in split_old:
        transfer_new.update(old_receivers[old_index])

    old_transfer = split_old | merge_old
    strong_pairs = {
        old_index: new_index
        for old_index, new_index in strong_candidates.items()
        if old_index not in old_transfer and new_index not in transfer_new
    }

    # Reject conflicting raw-line and subtree proofs instead of picking one.
    conflict_old = set()
    conflict_new = set()
    for old_index, new_index in strong_pairs.items():
        raw_new = raw_candidates.get(old_index)
        if raw_new is not None and raw_new != new_index:
            conflict_old.add(old_index)
            conflict_new.update((new_index, raw_new))
        competing = raw_reverse.get(new_index)
        if competing is not None and competing != old_index:
            conflict_old.update((old_index, competing))
            conflict_new.add(new_index)

    surviving_strong = {
        old_index: new_index
        for old_index, new_index in strong_pairs.items()
        if old_index not in conflict_old and new_index not in conflict_new
    }
    strong_new_values = set(surviving_strong.values())
    anchors = sorted(surviving_strong.items())
    anchor_old_indices = [old_index for old_index, _new in anchors]
    anchor_new_sorted = sorted(strong_new_values)

    # Range alignment strictly between surviving strong boundaries: a raw
    # heading line may survive only inside the gap bounded by the same strong
    # predecessor/successor, never merely by ordinal or a carried neighbor.
    gaps = {}
    for old_index, new_index in raw_candidates.items():
        if old_index in surviving_strong or new_index in strong_new_values:
            continue
        if old_index in old_transfer or new_index in transfer_new:
            continue
        if old_index in conflict_old or new_index in conflict_new:
            continue
        position = bisect_left(anchor_old_indices, old_index)
        left_new = anchors[position - 1][1] if position > 0 else -1
        right_new = anchors[position][1] if position < len(anchors) else new_count
        if not left_new < new_index < right_new:
            continue
        cursor = bisect_right(anchor_new_sorted, left_new)
        if cursor < len(anchor_new_sorted) and anchor_new_sorted[cursor] < right_new:
            continue
        gaps.setdefault((position, left_new, right_new), []).append(
            (old_index, new_index)
        )

    range_matches = {}
    for pairs in gaps.values():
        ordered = sorted(pairs)
        new_values = [new_index for _old, new_index in ordered]
        involved = set()
        prefix_max = -1
        for position, new_index in enumerate(new_values):
            if prefix_max > new_index:
                involved.add(ordered[position][0])
            if new_index > prefix_max:
                prefix_max = new_index
        suffix_min = new_count + 1
        for position in range(len(new_values) - 1, -1, -1):
            new_index = new_values[position]
            if suffix_min < new_index:
                involved.add(ordered[position][0])
            if new_index < suffix_min:
                suffix_min = new_index
        for old_index, new_index in ordered:
            if old_index not in involved:
                range_matches[old_index] = new_index

    # Ordinary range matches require aligned parents (both root or a matched
    # old/new parent pair); reparenting needs independent unchanged-subtree proof.
    while True:
        accepted_map = {**surviving_strong, **range_matches}
        removed = False
        for old_index, new_index in list(range_matches.items()):
            old_parent = old_parents.get(old_index)
            new_parent = new_parents.get(new_index)
            if old_parent is None and new_parent is None:
                continue
            if (
                old_parent is not None and new_parent is not None
                and accepted_map.get(old_parent) == new_parent
            ):
                continue
            del range_matches[old_index]
            removed = True
        if not removed:
            break

    accepted_old_to_new = {}
    for old_index, new_index in surviving_strong.items():
        reason = 'unchanged' if raw_candidates.get(old_index) == new_index else 'subtree'
        accepted_old_to_new[old_index] = (new_index, reason)
    for old_index, new_index in range_matches.items():
        accepted_old_to_new[old_index] = (new_index, 'unchanged')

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
