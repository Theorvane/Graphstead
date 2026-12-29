"""Section-aware bounded chunks with line/anchor provenance; no source rewrite."""
import hashlib
import re
import unicodedata

VERSION = 'markdown-sections-v2'

_FENCE_OPEN_RE = re.compile(r'^[ \t]{0,3}(`{3,}|~{3,})')
_FENCE_CLOSE_RE = re.compile(r'^[ \t]{0,3}(`{3,}|~{3,})[ \t]*$')
_ATX_OPEN_RE = re.compile(r'^[ \t]{0,3}#{1,6}[ \t]+')
_TASK_LINE_RE = re.compile(r'^\s*[-*][ \t]+\[([ xX])\][ \t]+(.+)$')


def _parse_heading(text):
    """Parse one ATX heading name linearly without regex backtracking."""
    match = _ATX_OPEN_RE.match(text)
    if not match:
        return None
    name = text[match.end():].rstrip(' \t')
    run_start = len(name)
    while run_start > 0 and name[run_start - 1] == '#':
        run_start -= 1
    if run_start < len(name) and (run_start == 0 or name[run_start - 1] in ' \t'):
        name = name[:run_start].rstrip(' \t')
    name = name.strip()
    return name or None


def slug(text):
    text = unicodedata.normalize('NFC', text).lower()
    return re.sub(r'[^\w\- ]', '', text).strip().replace(' ', '-') or 'section'


def _line_without_eol(line):
    if line.endswith('\r\n'):
        return line[:-2]
    if line.endswith(('\n', '\r')):
        return line[:-1]
    return line


def classify_lines(body):
    """Classify source lines without rewriting original slices.

    A BOM is ignored only on the first line for parsing. Frontmatter is only
    recognized when it is closed at the leading edge. Fences close only with
    the same character and at least the opening length, followed by optional
    horizontal whitespace.
    """
    if not isinstance(body, str):
        body = ''
    raw_lines = body.splitlines(keepends=True)
    if not raw_lines:
        return []
    parsed = []
    for index, raw in enumerate(raw_lines):
        if index == 0 and raw.startswith('\ufeff'):
            raw = raw[1:]
        parsed.append(_line_without_eol(raw))
    metadata_end = -1
    if parsed and parsed[0].strip() == '---':
        close = next(
            (i for i in range(1, len(parsed)) if parsed[i].strip() in ('---', '...')),
            -1,
        )
        if close != -1:
            metadata_end = close
    entries = []
    fence = None
    for index, (raw, text) in enumerate(zip(raw_lines, parsed)):
        if index <= metadata_end:
            entries.append({'raw': raw, 'text': text, 'kind': 'frontmatter', 'heading': None})
            continue
        if fence is not None:
            match = _FENCE_CLOSE_RE.match(text)
            if match and match.group(1)[0] == fence[0] and len(match.group(1)) >= fence[1]:
                fence = None
                entries.append({'raw': raw, 'text': text, 'kind': 'fence', 'heading': None})
            else:
                entries.append({'raw': raw, 'text': text, 'kind': 'code', 'heading': None})
            continue
        match = _FENCE_OPEN_RE.match(text)
        if match:
            fence = (match.group(1)[0], len(match.group(1)))
            entries.append({'raw': raw, 'text': text, 'kind': 'fence', 'heading': None})
            continue
        name = _parse_heading(text)
        if name:
            entries.append({'raw': raw, 'text': text, 'kind': 'heading', 'heading': name})
            continue
        kind = 'prose' if text.strip() else 'blank'
        entries.append({'raw': raw, 'text': text, 'kind': kind, 'heading': None})
    return entries


def headings(body):
    """Return ATX headings outside closed frontmatter and fenced blocks."""
    return [entry['heading'] for entry in classify_lines(body) if entry['kind'] == 'heading']


def tasks(body):
    """Extract markdown checklist items outside closed frontmatter and fences."""
    items = []
    for entry in classify_lines(body):
        if entry['kind'] != 'prose':
            continue
        match = _TASK_LINE_RE.match(entry['text'])
        if not match:
            continue
        text = match.group(2).strip()
        if text:
            items.append({'text': text, 'done': match.group(1).lower() == 'x'})
    return items


def prose_lines(body):
    """Return non-heading, non-fence, non-frontmatter prose lines."""
    return [entry['text'] for entry in classify_lines(body) if entry['kind'] == 'prose']


def has_prose(body):
    """True when the text contains real prose outside metadata, headings and fences."""
    return any(line.strip() for line in prose_lines(body))


def sections(body):
    entries = classify_lines(body)
    if not entries:
        return [{
            'heading': 'Introduction',
            'anchor': 'introduction',
            'start_line': 1,
            'end_line': 1,
            'content': '',
            'content_hash': hashlib.sha256(b'').hexdigest(),
        }]
    lines = [entry['raw'] for entry in entries]
    starts = []
    counts = {}
    for index, entry in enumerate(entries):
        if entry['kind'] != 'heading':
            continue
        name = entry['heading']
        base = slug(name)
        count = counts.get(base, 0)
        counts[base] = count + 1
        starts.append((index, name, base + ('-' + str(count) if count else '')))
    if not starts or starts[0][0] != 0:
        starts.insert(0, (0, 'Introduction', 'introduction'))
    result = []
    for index, (start, heading, anchor) in enumerate(starts):
        end = starts[index + 1][0] if index + 1 < len(starts) else len(lines)
        # Whole lines where possible; very long lines are sliced with overlap.
        text = ''.join(lines[start:end])
        offset = 0
        while offset < len(text) or (not text and offset == 0):
            cut = min(offset + 900, len(text))
            if cut < len(text):
                newline = text.rfind('\n', offset + 350, cut)
                if newline >= 0:
                    cut = newline + 1
            chunk = text[offset:cut]
            if chunk.strip():
                result.append({
                    'heading': heading,
                    'anchor': anchor,
                    'start_line': start + text[:offset].count('\n') + 1,
                    'end_line': start + text[:cut].count('\n') + 1,
                    'content': chunk,
                    'content_hash': hashlib.sha256(chunk.encode()).hexdigest(),
                })
            if cut >= len(text):
                break
            offset = max(offset + 1, cut - 120)
    if result:
        return result
    return [{
        'heading': 'Introduction',
        'anchor': 'introduction',
        'start_line': 1,
        'end_line': 1,
        'content': '',
        'content_hash': hashlib.sha256(b'').hexdigest(),
    }]
