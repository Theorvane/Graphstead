"""Pure, source-preserving heading parsing and fail-closed revision lineage.

Headings are identified by opaque server-minted PostgreSQL UUID anchors, never by
slugs, titles, ordinals, editor segments or transient collaborative identifiers.
This module has no storage, environment, or network dependencies.
"""
from __future__ import annotations

from dataclasses import dataclass
from hashlib import sha256
import re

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


_TOKEN_PATTERN = re.compile(r'[^\W_]+(?:_[^\W_]+)*', re.UNICODE)
_TINY_CONNECTIVES = frozenset({'and', 'the'})


def _normalized_tokens(line: str):
    return tuple(token.lower() for token in _TOKEN_PATTERN.findall(line))


def _direct_units(doc: ParsedDocument):
    """Return distinguishing direct prose lines, tokens and ordered sequences.

    Repeated boilerplate shared by multiple headings is excluded so ownership
    transfer detection only observes actual redistribution. Tokens are
    lowercased after dropping lightweight Markdown emphasis markers and keep
    all Unicode letters and digits.
    """
    empty_bigrams = frozenset()
    lines_per_heading = []
    tokens_per_heading = []
    line_tokens_per_heading = []
    bigrams_per_heading = []
    for heading in doc.headings:
        next_start = (
            doc.headings[heading.index + 1].start
            if heading.index + 1 < len(doc.headings)
            else heading.section_end
        )
        direct = doc.source[heading.end:next_start]
        ordered_lines = []
        seen_lines = set()
        for line in direct.split(b'\n'):
            line = line.rstrip(b'\r \t').lstrip(b' \t')
            if line:
                decoded = line.decode('utf-8')
                if decoded not in seen_lines:
                    seen_lines.add(decoded)
                    ordered_lines.append(decoded)
        tokens = set()
        line_tokens = {}
        bigrams = None
        for line in ordered_lines:
            normalized = _normalized_tokens(line)
            line_tokens[line] = normalized
            tokens.update(normalized)
            if len(normalized) >= 2:
                if bigrams is None:
                    bigrams = set()
                for position in range(len(normalized) - 1):
                    bigrams.add((normalized[position], normalized[position + 1]))
        lines_per_heading.append(ordered_lines)
        tokens_per_heading.append(tokens)
        line_tokens_per_heading.append(line_tokens)
        bigrams_per_heading.append(
            frozenset(bigrams) if bigrams is not None else empty_bigrams
        )
    line_counts = {}
    for lines in lines_per_heading:
        for line in lines:
            line_counts[line] = line_counts.get(line, 0) + 1
    token_counts = {}
    for tokens in tokens_per_heading:
        for token in tokens:
            token_counts[token] = token_counts.get(token, 0) + 1
    bigram_counts = {}
    for bigrams in bigrams_per_heading:
        for bigram in bigrams:
            bigram_counts[bigram] = bigram_counts.get(bigram, 0) + 1
    units = []
    for index in range(len(doc.headings)):
        unique_lines = tuple(
            line for line in lines_per_heading[index]
            if line_counts[line] == 1
        )
        unique_tokens = frozenset(
            token for token in tokens_per_heading[index]
            if token_counts[token] == 1
        )
        unique_line_tokens = {
            line: line_tokens_per_heading[index][line]
            for line in unique_lines
        }
        heading_bigrams = bigrams_per_heading[index]
        unique_bigrams = (
            frozenset(
                bigram for bigram in heading_bigrams
                if bigram_counts[bigram] == 1
            )
            if heading_bigrams else empty_bigrams
        )
        units.append((
            unique_lines,
            unique_tokens,
            unique_line_tokens,
            unique_bigrams,
        ))
    return units


def _has_ancestor(parents, node, ancestor):
    current = parents.get(node)
    while current is not None:
        if current == ancestor:
            return True
        current = parents.get(current)
    return False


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
    old_units = _direct_units(old_doc)
    new_units = _direct_units(new_doc)
    old_raw_groups = {}
    for index, raw in enumerate(old_raw):
        old_raw_groups.setdefault(raw, []).append(index)
    old_body_groups = {}
    for index, body in enumerate(old_bodies):
        if body.strip(b' \t\r\n'):
            old_body_groups.setdefault(sha256(body).hexdigest(), []).append(index)
    new_body_groups = {}
    for index, body in enumerate(new_bodies):
        if body.strip(b' \t\r\n'):
            new_body_groups.setdefault(sha256(body).hexdigest(), []).append(index)

    strong_candidates = {}
    for digest, old_group in old_body_groups.items():
        new_group = new_body_groups.get(digest)
        if (
            old_group and new_group
            and len(old_group) == 1 and len(new_group) == 1
            and old_bodies[old_group[0]] == new_bodies[new_group[0]]
        ):
            strong_candidates[old_group[0]] = new_group[0]

    old_section_groups = {}
    old_sections = {}
    for heading in old_doc.headings:
        section = old_doc.source[heading.start:heading.section_end]
        old_sections[heading.index] = section
        old_section_groups.setdefault(sha256(section).hexdigest(), []).append(
            heading.index
        )
    new_section_groups = {}
    new_sections = {}
    for heading in new_doc.headings:
        section = new_doc.source[heading.start:heading.section_end]
        new_sections[heading.index] = section
        new_section_groups.setdefault(sha256(section).hexdigest(), []).append(
            heading.index
        )

    # Compute ALL candidate matches first: strong unchanged matches plus
    # parent-scoped range-aligned edited matches. Raw heading candidates are
    # resolved against one immutable accepted snapshot before any match is
    # discarded, and duplicate raw headings are paired only inside a proven
    # matched-boundary interval (never by sibling ordinal or global title).
    conflict_old = set()
    conflict_new = set()
    accepted_map = dict(strong_candidates)
    old_children_by_parent = {}
    new_children_by_parent = {}
    for heading in old_doc.headings:
        old_children_by_parent.setdefault(
            old_parents.get(heading.index), []
        ).append(heading.index)
    for heading in new_doc.headings:
        new_children_by_parent.setdefault(
            new_parents.get(heading.index), []
        ).append(heading.index)

    def scope_raw_claims(old_parent, new_parent, snapshot):
        old_siblings = old_children_by_parent.get(old_parent, [])
        new_siblings = new_children_by_parent.get(new_parent, [])
        if not old_siblings or not new_siblings:
            return []
        old_by_raw = {}
        for index in old_siblings:
            old_by_raw.setdefault(old_raw[index], []).append(index)
        new_by_raw = {}
        for index in new_siblings:
            new_by_raw.setdefault(new_raw[index], []).append(index)
        claims = set()
        repeated_raws = set()
        for raw, old_occurrences in old_by_raw.items():
            new_occurrences = new_by_raw.get(raw, [])
            if len(old_occurrences) == 1 and len(new_occurrences) == 1:
                claims.add((old_occurrences[0], new_occurrences[0]))
            if len(old_occurrences) > 1 or len(new_occurrences) > 1:
                repeated_raws.add(raw)
        if not repeated_raws:
            return claims
        old_position = {
            index: position for position, index in enumerate(old_siblings)
        }
        new_position = {
            index: position for position, index in enumerate(new_siblings)
        }
        anchors = []
        for old_index, new_index in snapshot.items():
            if (
                old_parents.get(old_index) != old_parent
                or new_parents.get(new_index) != new_parent
            ):
                continue
            anchors.append((
                old_position[old_index], old_index,
                new_position[new_index], new_index,
            ))
        anchors.sort()
        new_positions = [anchor[2] for anchor in anchors]
        prefix_max = []
        maximum = -1
        for value in new_positions:
            prefix_max.append(maximum)
            if value > maximum:
                maximum = value
        suffix_min = [len(new_siblings) + 1] * len(new_positions)
        minimum = len(new_siblings) + 1
        for position in range(len(new_positions) - 1, -1, -1):
            suffix_min[position] = minimum
            if new_positions[position] < minimum:
                minimum = new_positions[position]
        aligned = [
            anchor for position, anchor in enumerate(anchors)
            if prefix_max[position] <= anchor[2]
            and suffix_min[position] >= anchor[2]
        ]
        for left, right in zip(aligned, aligned[1:]):
            old_gap = old_siblings[left[0] + 1:right[0]]
            new_gap = new_siblings[left[2] + 1:right[2]]
            if not old_gap or not new_gap:
                continue
            old_gap_by_raw = {}
            for index in old_gap:
                raw = old_raw[index]
                if raw in repeated_raws:
                    old_gap_by_raw.setdefault(raw, []).append(index)
            if not old_gap_by_raw:
                continue
            new_gap_by_raw = {}
            for index in new_gap:
                raw = new_raw[index]
                if raw in old_gap_by_raw:
                    new_gap_by_raw.setdefault(raw, []).append(index)
            for raw, old_occurrences in old_gap_by_raw.items():
                new_occurrences = new_gap_by_raw.get(raw, [])
                if (
                    len(old_occurrences) == 1
                    and len(new_occurrences) == 1
                ):
                    claims.add((old_occurrences[0], new_occurrences[0]))
        return claims

    while True:
        progress = False
        snapshot = dict(accepted_map)
        snapshot_reverse = {
            new_index: old_index
            for old_index, new_index in snapshot.items()
        }
        scopes = [(None, None)]
        for old_parent in old_children_by_parent:
            if old_parent is None:
                continue
            if old_parent in snapshot:
                scopes.append((old_parent, snapshot[old_parent]))
        scopes.sort(key=lambda pair: -1 if pair[0] is None else pair[0])
        scope_claims = []
        for old_parent, new_parent in scopes:
            claims = scope_raw_claims(old_parent, new_parent, snapshot)
            scope_claims.append((old_parent, new_parent, claims))
            for old_index, new_index in claims:
                accepted_new = snapshot.get(old_index)
                accepted_old = snapshot_reverse.get(new_index)
                if accepted_new == new_index:
                    continue
                if accepted_new is not None or accepted_old is not None:
                    conflict_old.add(old_index)
                    conflict_new.add(new_index)
                    if accepted_new is not None:
                        conflict_new.add(accepted_new)
                    if accepted_old is not None:
                        conflict_old.add(accepted_old)
        removed = False
        for old_index in list(accepted_map):
            new_index = accepted_map[old_index]
            if old_index in conflict_old or new_index in conflict_new:
                del accepted_map[old_index]
                removed = True
        if removed:
            continue
        for old_parent, new_parent, claims in scope_claims:
            if old_parent is not None:
                if accepted_map.get(old_parent) != new_parent:
                    continue
            candidates = []
            for old_index, new_index in claims:
                if old_index in conflict_old or new_index in conflict_new:
                    continue
                if old_index in accepted_map:
                    continue
                if new_index in snapshot_reverse:
                    continue
                candidates.append((old_index, new_index))
            if not candidates:
                continue
            siblings = [
                (old_index, new_index)
                for old_index, new_index in accepted_map.items()
                if old_parents.get(old_index) == old_parent
                and new_parents.get(new_index) == new_parent
            ]
            candidate_old = {old_index for old_index, _new in candidates}
            elements = sorted(siblings + candidates, key=lambda pair: pair[0])
            new_values = [new_index for _old, new_index in elements]
            prefix_max = []
            maximum = -1
            for value in new_values:
                prefix_max.append(maximum)
                if value > maximum:
                    maximum = value
            suffix_min = [new_count + 1] * len(new_values)
            minimum = new_count + 1
            for position in range(len(new_values) - 1, -1, -1):
                suffix_min[position] = minimum
                if new_values[position] < minimum:
                    minimum = new_values[position]
            for position, (old_index, new_index) in enumerate(elements):
                if old_index not in candidate_old:
                    continue
                if (
                    prefix_max[position] > new_index
                    or suffix_min[position] < new_index
                ):
                    continue
                accepted_map[old_index] = new_index
                progress = True
        if not progress:
            break

    strong_final = {
        old_index: new_index
        for old_index, new_index in strong_candidates.items()
        if accepted_map.get(old_index) == new_index
        and old_index not in conflict_old
        and new_index not in conflict_new
    }
    matches = dict(accepted_map)

    # Post-match split/merge retirement over one combined ownership graph:
    # direct prose lines/tokens plus ALL matched child pairs plus unique
    # transferred full child sections (even when duplicate body prevents ID
    # matching). Direct prose destinations stay distinct from enclosing parents;
    # promoted/demoted children receive distinct boundary tokens per section.
    prose_dest = [set() for _ in range(old_count)]
    prose_src = [set() for _ in range(new_count)]
    new_line_owner = {}
    new_token_owner = {}
    new_bigram_owner = {}
    for new_index in range(new_count):
        lines, tokens, _line_tokens, bigrams = new_units[new_index]
        for line in lines:
            new_line_owner[line] = new_index
        for token in tokens:
            new_token_owner[token] = new_index
        if bigrams:
            for bigram in bigrams:
                new_bigram_owner[bigram] = new_index
    token_matches = {}
    old_bigram_owner = {}
    for old_index in range(old_count):
        _lines, tokens, _line_tokens, bigrams = old_units[old_index]
        for token in tokens:
            new_index = new_token_owner.get(token)
            if new_index is not None:
                token_matches[token] = (old_index, new_index)
        if bigrams:
            for bigram in bigrams:
                old_bigram_owner[bigram] = old_index

    # (a) Unique exact trimmed line transfer.
    for old_index in range(old_count):
        lines, _tokens, _line_tokens, _bigrams = old_units[old_index]
        for line in lines:
            new_index = new_line_owner.get(line)
            if new_index is not None:
                prose_dest[old_index].add(new_index)
                prose_src[new_index].add(old_index)

    # (c) Unique consecutive 2-token bigram present in both source and dest.
    for bigram, old_index in old_bigram_owner.items():
        new_index = new_bigram_owner.get(bigram)
        if new_index is not None:
            prose_dest[old_index].add(new_index)
            prose_src[new_index].add(old_index)

    # (b) Complete substantive-token line partition and symmetric union.
    for old_index in range(old_count):
        _lines, _tokens, line_tokens, _bigrams = old_units[old_index]
        for sequence in line_tokens.values():
            substantive = [
                token for token in sequence
                if token not in _TINY_CONNECTIVES
            ]
            if len(substantive) < 2:
                continue
            owners = set()
            covered = True
            for token in substantive:
                match = token_matches.get(token)
                if match is None or match[0] != old_index:
                    covered = False
                    break
                owners.add(match[1])
            if not covered or len(owners) < 2:
                continue
            for new_index in owners:
                prose_dest[old_index].add(new_index)
                prose_src[new_index].add(old_index)
    for new_index in range(new_count):
        _lines, _tokens, line_tokens, _bigrams = new_units[new_index]
        for sequence in line_tokens.values():
            substantive = [
                token for token in sequence
                if token not in _TINY_CONNECTIVES
            ]
            if len(substantive) < 2:
                continue
            owners = set()
            covered = True
            for token in substantive:
                match = token_matches.get(token)
                if match is None or match[1] != new_index:
                    covered = False
                    break
                owners.add(match[0])
            if not covered or len(owners) < 2:
                continue
            for old_index in owners:
                prose_dest[old_index].add(new_index)
                prose_src[new_index].add(old_index)

    # Ordered unique-fragment partition/union allowing repeated words.
    def fragment_index(units):
        occurrences = {}
        for owner_index in range(len(units)):
            _lines, _tokens, line_tokens, _bigrams = units[owner_index]
            for line_order, sequence in enumerate(line_tokens.values()):
                substantive = tuple(
                    token for token in sequence
                    if token not in _TINY_CONNECTIVES
                )
                if not substantive:
                    continue
                occurrences.setdefault(substantive, []).append(
                    (owner_index, (owner_index, line_order))
                )
        by_first = {}
        for token_sequence, entries in occurrences.items():
            if len(entries) != 1:
                continue
            owner_index, order = entries[0]
            by_first.setdefault(token_sequence[0], []).append(
                (token_sequence, owner_index, order)
            )
        return by_first

    def ordered_partition_owners(sequence, by_first):
        if len(sequence) < 2:
            return None
        stack = [(0, (-1, -1), frozenset(), 0)]
        solution = None
        while stack:
            position, last_order, owners, used = stack.pop()
            if position == len(sequence):
                if used >= 2 and len(owners) >= 2:
                    if solution is not None:
                        return None
                    solution = owners
                continue
            for token_sequence, owner_index, order in by_first.get(
                sequence[position], (),
            ):
                if order <= last_order:
                    continue
                end = position + len(token_sequence)
                if sequence[position:end] != token_sequence:
                    continue
                stack.append((
                    end,
                    order,
                    owners | {owner_index},
                    used + 1,
                ))
        return solution

    old_has_long = any(
        sum(token not in _TINY_CONNECTIVES for token in sequence) >= 2
        for _lines, _tokens, line_tokens, _bigrams in old_units
        for sequence in line_tokens.values()
    )
    new_has_long = any(
        sum(token not in _TINY_CONNECTIVES for token in sequence) >= 2
        for _lines, _tokens, line_tokens, _bigrams in new_units
        for sequence in line_tokens.values()
    )
    old_fragments = fragment_index(old_units) if new_has_long else {}
    new_fragments = fragment_index(new_units) if old_has_long else {}
    if new_fragments:
        for old_index in range(old_count):
            _lines, _tokens, line_tokens, _bigrams = old_units[old_index]
            for sequence in line_tokens.values():
                if len(sequence) < 2:
                    continue
                substantive = tuple(
                    token for token in sequence
                    if token not in _TINY_CONNECTIVES
                )
                owners = ordered_partition_owners(
                    substantive, new_fragments,
                )
                if owners is None:
                    continue
                for new_index in owners:
                    prose_dest[old_index].add(new_index)
                    prose_src[new_index].add(old_index)
    if old_fragments:
        for new_index in range(new_count):
            _lines, _tokens, line_tokens, _bigrams = new_units[new_index]
            for sequence in line_tokens.values():
                if len(sequence) < 2:
                    continue
                substantive = tuple(
                    token for token in sequence
                    if token not in _TINY_CONNECTIVES
                )
                owners = ordered_partition_owners(
                    substantive, old_fragments,
                )
                if owners is None:
                    continue
                for old_index in owners:
                    prose_dest[old_index].add(new_index)
                    prose_src[new_index].add(old_index)
    child_edges = set(matches.items())
    for digest, old_group in old_section_groups.items():
        new_group = new_section_groups.get(digest)
        if (
            old_group and new_group
            and len(old_group) == 1 and len(new_group) == 1
            and old_sections[old_group[0]] == new_sections[new_group[0]]
        ):
            child_edges.add((old_group[0], new_group[0]))
    child_links = {}
    child_inputs = {}
    for old_child, new_child in child_edges:
        old_parent = old_parents.get(old_child)
        new_parent = new_parents.get(new_child)
        if old_parent is not None:
            child_links.setdefault(old_parent, []).append(
                (old_child, new_child, new_parent)
            )
        if new_parent is not None:
            child_inputs.setdefault(new_parent, []).append(
                (old_parent, old_child, new_child)
            )

    new_to_old = {new_index: old_index for old_index, new_index in matches.items()}

    def nearest_matched(node, parents, matched_map, include_self=False):
        current = node if include_self else parents.get(node)
        while current is not None:
            if current in matched_map:
                return current
            current = parents.get(current)
        return None

    def record_crossing(old_child, new_child, old_anc, new_anc):
        old_anc_mapped = matches.get(old_anc) if old_anc is not None else None
        if old_anc_mapped == new_anc:
            return
        if old_anc is not None:
            new_anc_inside_old = (
                new_anc is not None
                and old_anc_mapped is not None
                and _has_ancestor(new_parents, new_anc, old_anc_mapped)
            )
            if not new_anc_inside_old:
                child_links.setdefault(old_anc, []).append(
                    (old_child, new_child, new_anc)
                )
        if new_anc is not None:
            new_anc_encloses_old = (
                old_anc_mapped is not None
                and _has_ancestor(new_parents, old_anc_mapped, new_anc)
            )
            if not new_anc_encloses_old:
                child_inputs.setdefault(new_anc, []).append(
                    (old_anc, old_child, new_child)
                )

    # A proven descendant or direct prose transfer can cross between peer
    # containers even when an intermediate heading was edited or lost its ID.
    # Compare nearest matched ancestors using DOC_ROOT=None when none exists.
    for old_child, new_child in child_edges:
        old_anc = nearest_matched(old_child, old_parents, matches)
        new_anc = nearest_matched(new_child, new_parents, new_to_old)
        old_anc_mapped = matches.get(old_anc) if old_anc is not None else None
        if old_anc_mapped == new_anc:
            continue
        old_direct = old_parents.get(old_child)
        new_direct = new_parents.get(new_child)
        if old_anc == old_direct and new_anc == new_direct:
            continue
        record_crossing(old_child, new_child, old_anc, new_anc)

    for old_owner in range(old_count):
        for new_owner in list(prose_dest[old_owner]):
            old_anc = nearest_matched(
                old_owner, old_parents, matches, include_self=True,
            )
            new_anc = nearest_matched(
                new_owner, new_parents, new_to_old, include_self=True,
            )
            record_crossing(old_owner, new_owner, old_anc, new_anc)

    def matched_ancestor_destination(old_parent_index, destination):
        ancestor = old_parents.get(old_parent_index)
        while ancestor is not None:
            if matches.get(ancestor) == destination:
                return True
            ancestor = old_parents.get(ancestor)
        return False

    split_old = set()
    transfer_new = set()
    for old_parent_index in range(old_count):
        prose_receivers = prose_dest[old_parent_index]
        children = child_links.get(old_parent_index, [])
        if not prose_receivers and not children:
            continue
        new_match = matches.get(old_parent_index)
        if new_match is None:
            destinations = set(prose_receivers)
            for _old_child, _new_child, new_parent in children:
                destinations.add(new_parent)
            if len(destinations) < 2:
                continue
            split_old.add(old_parent_index)
            for destination in destinations:
                if destination is None:
                    continue
                if matched_ancestor_destination(old_parent_index, destination):
                    continue
                transfer_new.add(destination)
            continue
        tokens = set(prose_receivers)
        has_child_out = False
        child_out_destinations = set()
        for _old_child, new_child, new_parent in children:
            if new_parent == new_match or (
                new_parent is not None
                and _has_ancestor(new_parents, new_parent, new_match)
            ):
                tokens.add(new_match)
            else:
                tokens.add(('child_out', new_child))
                has_child_out = True
                if new_parent is not None:
                    child_out_destinations.add(new_parent)
        if len(tokens) < 2 and not has_child_out:
            continue
        split_old.add(old_parent_index)
        transfer_new.add(new_match)
        for token in tokens:
            if not isinstance(token, int):
                continue
            if _has_ancestor(new_parents, new_match, token):
                continue
            transfer_new.add(token)
        for destination in child_out_destinations:
            if (
                destination == new_match
                or _has_ancestor(new_parents, new_match, destination)
                or _has_ancestor(new_parents, destination, new_match)
            ):
                continue
            transfer_new.add(destination)

    def enclosing_matched_container(old_source, new_parent_index):
        if old_source is None:
            return False
        matched_source = matches.get(old_source)
        if matched_source is None:
            return False
        return (
            matched_source == new_parent_index
            or _has_ancestor(new_parents, new_parent_index, matched_source)
        )

    merge_old = set()
    for new_parent_index in range(new_count):
        old_match = new_to_old.get(new_parent_index)
        children = child_inputs.get(new_parent_index, [])
        contributing = set(prose_src[new_parent_index])
        fresh_child_source = False
        for old_source, _old_child, _new_child in children:
            if (
                old_match is not None
                and old_source is not None
                and old_source != old_match
                and _has_ancestor(old_parents, old_source, old_match)
            ):
                continue
            if (
                old_match is None
                and enclosing_matched_container(old_source, new_parent_index)
            ):
                continue
            contributing.add(old_source)
            if old_match is None and old_source is not None:
                fresh_child_source = True
        if old_match is not None:
            trigger = len(contributing) >= 2 or (
                bool(contributing) and old_match not in contributing
            )
        else:
            trigger = len(contributing) >= 2 or fresh_child_source
        if not trigger:
            continue
        if old_match is not None:
            merge_old.add(old_match)
        for old_source in contributing:
            if old_source is None or old_source == old_match:
                continue
            if old_match is not None and _has_ancestor(
                old_parents, old_match, old_source
            ):
                continue
            merge_old.add(old_source)
        transfer_new.add(new_parent_index)

    for old_index in list(matches):
        new_index = matches[old_index]
        if (
            old_index in split_old
            or old_index in merge_old
            or new_index in transfer_new
        ):
            del matches[old_index]

    accepted_old_to_new = {}
    for old_index, new_index in matches.items():
        if strong_final.get(old_index) == new_index:
            reason = (
                'unchanged'
                if old_raw[old_index] == new_raw[new_index]
                else 'subtree'
            )
        else:
            reason = 'unchanged'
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
