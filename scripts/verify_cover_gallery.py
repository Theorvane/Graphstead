#!/usr/bin/env python3
"""Offline verification of the packaged cover gallery (stdlib only, zero network)."""
import hashlib
import json
from pathlib import Path
import re
import sys

ROOT = Path(__file__).resolve().parent.parent
GALLERY = ROOT / 'app' / 'cover_gallery'
MANIFEST = GALLERY / 'manifest.json'
CATEGORIES = ('nature', 'architecture', 'minimal', 'abstract', 'space')
PROVENANCE_MIN = {
    'graphstead-original': (1280, 720),
    'cc0': (2400, 1350),
    'public-domain': (2400, 1350),
    'cc-by-4.0': (2400, 1350),
}
MIN_ENTRIES = 9
MAX_BANNER_BYTES = 2 * 1024 * 1024
MAX_CARD_BYTES = 256 * 1024
ALLOWED_WEBP_CHUNKS = frozenset({'VP8 ', 'VP8L', 'VP8X', 'ALPH', 'ANIM', 'ANMF'})


def parse_webp(raw: bytes):
    if not isinstance(raw, (bytes, bytearray)) or len(raw) < 20:
        raise ValueError('not a WebP file')
    raw = bytes(raw)
    if raw[:4] != b'RIFF' or raw[8:12] != b'WEBP':
        raise ValueError('bad RIFF/WEBP header')
    if int.from_bytes(raw[4:8], 'little') + 8 != len(raw):
        raise ValueError('RIFF size does not match file length')
    offset = 12
    width = height = None
    chunks = []
    while offset + 8 <= len(raw):
        fourcc = raw[offset:offset + 4]
        size = int.from_bytes(raw[offset + 4:offset + 8], 'little')
        start = offset + 8
        end = start + size
        if end > len(raw):
            raise ValueError('truncated WebP chunk')
        payload = raw[start:end]
        chunks.append(fourcc.decode('latin-1'))
        if fourcc == b'VP8X' and len(payload) >= 10:
            width = 1 + int.from_bytes(payload[4:7], 'little')
            height = 1 + int.from_bytes(payload[7:10], 'little')
        elif fourcc == b'VP8 ' and len(payload) >= 10 and payload[3:6] == b'\x9d\x01\x2a':
            width = int.from_bytes(payload[6:8], 'little') & 0x3fff
            height = int.from_bytes(payload[8:10], 'little') & 0x3fff
        elif fourcc == b'VP8L' and len(payload) >= 5 and payload[0] == 0x2f:
            bits = int.from_bytes(payload[1:5], 'little')
            width = (bits & 0x3fff) + 1
            height = ((bits >> 14) & 0x3fff) + 1
        offset = end + (size & 1)
    if offset != len(raw):
        raise ValueError('trailing data after WebP image')
    if not width or not height:
        raise ValueError('WebP dimensions unavailable')
    bad = [c for c in chunks if c not in ALLOWED_WEBP_CHUNKS]
    if bad:
        raise ValueError('unexpected WebP container chunk (metadata/animation)')
    if 'ANIM' in chunks or 'ANMF' in chunks:
        raise ValueError('animated WebP is not allowed')
    if 'VP8X' in chunks:
        flags = raw[20] if len(raw) > 20 else 0
        if flags & 0x02:  # animation flag
            raise ValueError('animated WebP flag set')
    return width, height, chunks


def _clean_text(value, maximum=200):
    if type(value) is not str or not value.strip() or len(value) > maximum:
        return False
    return not any(ord(ch) < 0x20 or ord(ch) == 0x7f for ch in value) and '<' not in value and '>' not in value


def verify_gallery(gallery_dir=GALLERY):
    errors = []
    gallery_dir = Path(gallery_dir)
    manifest_path = gallery_dir / 'manifest.json'
    if not manifest_path.is_file():
        return ['missing manifest.json']
    try:
        manifest = json.loads(manifest_path.read_text(encoding='utf-8'))
    except Exception as exc:
        return [f'invalid manifest JSON: {type(exc).__name__}']
    if not isinstance(manifest, dict) or manifest.get('version') != 1:
        return ['manifest version must be 1']
    entries = manifest.get('entries')
    if not isinstance(entries, list):
        return ['manifest entries must be a list']
    if len(entries) < MIN_ENTRIES:
        errors.append(f'entry count below minimum: {len(entries)} < {MIN_ENTRIES}')
    seen_ids = set()
    categories = set()
    referenced_files = set()
    for index, entry in enumerate(entries):
        prefix = f'entry[{index}]'
        if not isinstance(entry, dict):
            errors.append(f'{prefix}: not an object')
            continue
        eid = entry.get('id')
        if type(eid) is not str or not re.fullmatch(r'[a-z0-9][a-z0-9-]{2,63}', eid):
            errors.append(f'{prefix}: bad id')
            continue
        if eid in seen_ids:
            errors.append(f'{eid}: duplicate id')
        seen_ids.add(eid)
        category = entry.get('category')
        if category not in CATEGORIES:
            errors.append(f'{eid}: bad category')
        else:
            categories.add(category)
        provenance = entry.get('provenance')
        if provenance not in PROVENANCE_MIN:
            errors.append(f'{eid}: unsupported provenance')
        for lang in ('ko', 'en'):
            titles = entry.get('title')
            if not isinstance(titles, dict) or not _clean_text(titles.get(lang)):
                errors.append(f'{eid}: missing {lang} title')
            tags = entry.get('tags')
            if not isinstance(tags, dict) or not isinstance(tags.get(lang), list) or not tags.get(lang):
                errors.append(f'{eid}: missing {lang} tags')
            else:
                if len(tags[lang]) > 24 or any(not _clean_text(tag, 80) for tag in tags[lang]):
                    errors.append(f'{eid}: invalid {lang} tags')
            synonyms = entry.get('synonyms', {})
            if not isinstance(synonyms, dict) or not isinstance(synonyms.get(lang, []), list):
                errors.append(f'{eid}: invalid {lang} synonyms')
            elif any(not _clean_text(syn, 80) for syn in synonyms.get(lang, [])):
                errors.append(f'{eid}: invalid {lang} synonyms')
        source = entry.get('source_dimensions')
        if (not isinstance(source, dict) or type(source.get('width')) is not int
                or type(source.get('height')) is not int):
            errors.append(f'{eid}: invalid source_dimensions')
            source_w = source_h = 0
        else:
            source_w, source_h = source['width'], source['height']
            min_w, min_h = PROVENANCE_MIN.get(provenance, (2400, 1350))
            if source_w < min_w or source_h < min_h or source_w <= source_h:
                errors.append(f'{eid}: source dimensions below {provenance} minimum')
        credit = entry.get('credit')
        if not isinstance(credit, dict):
            errors.append(f'{eid}: missing credit')
        else:
            if credit.get('provider') != 'curated':
                errors.append(f'{eid}: credit provider must be curated')
            for key in ('creator', 'license_name', 'attribution_text'):
                if not _clean_text(credit.get(key, ''), 160):
                    errors.append(f'{eid}: invalid credit {key}')
        verification = entry.get('verification')
        if (not isinstance(verification, dict) or not _clean_text(verification.get('date', ''), 32)
                or not _clean_text(verification.get('rights', ''), 400)):
            errors.append(f'{eid}: missing provenance verification')
        variants = entry.get('variants')
        if not isinstance(variants, dict):
            errors.append(f'{eid}: missing variants')
            continue
        for size, max_width, max_bytes in (('banner', 2560, MAX_BANNER_BYTES), ('card', 640, MAX_CARD_BYTES)):
            info = variants.get(size)
            if not isinstance(info, dict):
                errors.append(f'{eid}: missing {size} variant')
                continue
            rel = info.get('path')
            expected_rel = f'images/{eid}-{size}.webp'
            if rel != expected_rel:
                errors.append(f'{eid}: {size} path must be {expected_rel}')
                continue
            referenced_files.add(expected_rel)
            file_path = gallery_dir / rel
            if not file_path.is_file():
                errors.append(f'{eid}: missing {size} file')
                continue
            raw = file_path.read_bytes()
            if len(raw) > max_bytes or type(info.get('bytes')) is not int or info.get('bytes') != len(raw):
                errors.append(f'{eid}: {size} byte size mismatch or limit exceeded')
            if hashlib.sha256(raw).hexdigest() != info.get('sha256'):
                errors.append(f'{eid}: {size} sha256 mismatch')
            try:
                width, height, _chunks = parse_webp(raw)
            except ValueError as exc:
                errors.append(f'{eid}: {size} invalid WebP: {exc}')
                continue
            if info.get('width') != width or info.get('height') != height:
                errors.append(f'{eid}: {size} declared dimensions mismatch')
            if width > max_width or width > source_w:
                errors.append(f'{eid}: {size} exceeds width limit or upscales source')
            if height > source_h:
                errors.append(f'{eid}: {size} upscales source height')
    for category in CATEGORIES:
        if category not in categories:
            errors.append(f'missing category: {category}')
    images_dir = gallery_dir / 'images'
    if images_dir.is_dir():
        actual = {f'images/{p.name}' for p in images_dir.iterdir() if p.is_file()}
        extra = sorted(actual - referenced_files)
        if extra:
            errors.append(f'unlisted files in images/: {len(extra)}')
    else:
        errors.append('missing images/ directory')
    return errors


def main():
    errors = verify_gallery()
    if errors:
        for error in errors:
            print(f'cover gallery error: {error}', file=sys.stderr)
        return 1
    manifest = json.loads(MANIFEST.read_text(encoding='utf-8'))
    print(json.dumps({'ok': True, 'entries': len(manifest['entries'])}, sort_keys=True))
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
