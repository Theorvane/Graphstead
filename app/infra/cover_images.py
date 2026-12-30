"""Strict bounded image validation and fresh WebP rendition generation.

Only canonical JPEG, PNG and WebP byte streams whose magic matches a single
normalized declared MIME are accepted.  SVG, HTML, GIF, AVIF, polyglots,
trailing payloads, animated/multi-frame files, bombs and oversize dimensions
are rejected.  Output is freshly encoded pixels without EXIF/GPS/ICC/comments.
"""
import io
import re
import warnings

from PIL import Image, ImageOps, UnidentifiedImageError

MAX_AXIS = 8192
MAX_PIXELS = 20_000_000
MASTER_MIN_WIDTH = 1920
MASTER_MIN_HEIGHT = 1080
BANNER_MAX_WIDTH = 2560
CARD_MAX_WIDTH = 640
MAX_BANNER_BYTES = 2 * 1024 * 1024
MAX_CARD_BYTES = 256 * 1024
MAX_PREVIEW_BYTES = 512 * 1024

_NORMALIZED_MIMES = frozenset({'image/jpeg', 'image/png', 'image/webp'})
_PNG_IEND = b'\x00\x00\x00\x00IEND\xaeB`\x82'


class CoverImageError(ValueError):
    """Fixed safe reason code only; never includes image bytes or decoder text."""

    CODES = frozenset({'invalid', 'too_large', 'unsupported_type', 'master_too_small'})

    def __init__(self, code='invalid'):
        safe = code if code in self.CODES else 'invalid'
        self.code = safe
        super().__init__(safe)


def _normalize_declared_mime(declared_mime) -> str:
    if type(declared_mime) is not str:
        raise CoverImageError('unsupported_type')
    value = declared_mime.strip().lower()
    if value not in _NORMALIZED_MIMES:
        raise CoverImageError('unsupported_type')
    return value


def detect_magic_mime(raw: bytes):
    """Return the exact canonical MIME implied by magic bytes, or reject."""
    if not isinstance(raw, (bytes, bytearray)):
        raise CoverImageError('invalid')
    raw = bytes(raw)
    matched = []
    if len(raw) >= 3 and raw[:3] == b'\xff\xd8\xff':
        matched.append('image/jpeg')
    if len(raw) >= 8 and raw[:8] == b'\x89PNG\r\n\x1a\n':
        matched.append('image/png')
    if (
        len(raw) >= 12
        and raw[:4] == b'RIFF'
        and raw[8:12] == b'WEBP'
        and int.from_bytes(raw[4:8], 'little') + 8 == len(raw)
    ):
        matched.append('image/webp')
    return matched


def validate_magic(raw: bytes, declared_mime) -> str:
    mime = _normalize_declared_mime(declared_mime)
    raw = bytes(raw) if isinstance(raw, (bytes, bytearray)) else b''
    matched = detect_magic_mime(raw)
    if len(matched) != 1 or matched[0] != mime:
        raise CoverImageError('unsupported_type')
    # Reject payloads smuggled after a structurally complete image.
    if mime == 'image/jpeg':
        if len(raw) < 4 or not raw.endswith(b'\xff\xd9'):
            raise CoverImageError('invalid')
    elif mime == 'image/png':
        if not raw.endswith(_PNG_IEND):
            raise CoverImageError('invalid')
    elif mime == 'image/webp':
        if int.from_bytes(raw[4:8], 'little') + 8 != len(raw):
            raise CoverImageError('invalid')
    return mime


def _check_dimensions(width, height):
    if type(width) is not int or type(height) is not int or width < 1 or height < 1:
        raise CoverImageError('invalid')
    if width > MAX_AXIS or height > MAX_AXIS or width * height > MAX_PIXELS:
        raise CoverImageError('too_large')


def _decode_fresh(raw: bytes, mime: str):
    """Verify, fully decode, normalize orientation and return a fresh RGB image."""
    expected_format = {'image/jpeg': 'JPEG', 'image/png': 'PNG', 'image/webp': 'WEBP'}[mime]
    try:
        with warnings.catch_warnings():
            warnings.simplefilter('error', Image.DecompressionBombWarning)
            with Image.open(io.BytesIO(raw)) as probe:
                if probe.format != expected_format:
                    raise CoverImageError('unsupported_type')
                if getattr(probe, 'is_animated', False) or getattr(probe, 'n_frames', 1) != 1:
                    raise CoverImageError('invalid')
                _check_dimensions(*probe.size)
                probe.verify()
            with warnings.catch_warnings():
                warnings.simplefilter('error', Image.DecompressionBombWarning)
                with Image.open(io.BytesIO(raw)) as image:
                    if image.format != expected_format:
                        raise CoverImageError('unsupported_type')
                    if getattr(image, 'is_animated', False) or getattr(image, 'n_frames', 1) != 1:
                        raise CoverImageError('invalid')
                    _check_dimensions(*image.size)
                    image.load()
                    oriented = ImageOps.exif_transpose(image)
                    _check_dimensions(*oriented.size)
                    # Re-render fresh pixels on an opaque background. Never copy
                    # EXIF, GPS, ICC, XMP or comments/source info blocks.
                    if oriented.mode in ('RGBA', 'LA') or (
                        oriented.mode == 'P' and 'transparency' in oriented.info
                    ):
                        rgba = oriented.convert('RGBA')
                        background = Image.new('RGB', rgba.size, (255, 255, 255))
                        background.paste(rgba, mask=rgba.split()[-1])
                        return background.copy()
                    return oriented.convert('RGB').copy()
    except CoverImageError:
        raise
    except (Image.DecompressionBombWarning, Image.DecompressionBombError, UnidentifiedImageError,
            OSError, ValueError, SyntaxError, EOFError, MemoryError, OverflowError):
        raise CoverImageError('invalid') from None


def _resize_no_upscale(image, max_width):
    target_width = min(int(max_width), image.width)
    target_height = max(1, round(image.height * (target_width / image.width)))
    if target_width == image.width and target_height == image.height:
        return image.copy()
    return image.resize((target_width, target_height), Image.Resampling.LANCZOS)


def _encode_webp(image, max_width, max_bytes):
    resized = _resize_no_upscale(image, max_width)
    for quality in (82, 76, 70, 64, 58, 52, 46, 40, 34, 28, 22, 16):
        buffer = io.BytesIO()
        resized.save(buffer, format='WEBP', quality=quality, method=4)
        encoded = buffer.getvalue()
        if len(encoded) <= max_bytes:
            return encoded, resized.size
        if quality == 16:
            break
    raise CoverImageError('too_large')


def render_renditions(raw: bytes, declared_mime, *, require_master=False):
    """Validate a selected source and return fresh banner/card WebP renditions."""
    if not isinstance(raw, (bytes, bytearray)) or not raw:
        raise CoverImageError('invalid')
    raw = bytes(raw)
    mime = validate_magic(raw, declared_mime)
    image = _decode_fresh(raw, mime)
    width, height = image.size
    if require_master:
        if width < MASTER_MIN_WIDTH or height < MASTER_MIN_HEIGHT or width <= height:
            raise CoverImageError('master_too_small')
    banner, (banner_w, banner_h) = _encode_webp(image, BANNER_MAX_WIDTH, MAX_BANNER_BYTES)
    card, (card_w, card_h) = _encode_webp(image, CARD_MAX_WIDTH, MAX_CARD_BYTES)
    return {
        'banner': banner,
        'card': card,
        'source_width': width,
        'source_height': height,
        'banner_width': banner_w,
        'banner_height': banner_h,
        'card_width': card_w,
        'card_height': card_h,
    }


def validate_preview(raw: bytes, declared_mime, *, max_bytes=MAX_PREVIEW_BYTES):
    """Validate a bounded preview and normalize it to a fresh WebP thumbnail."""
    if not isinstance(raw, (bytes, bytearray)) or not raw or len(raw) > max_bytes:
        raise CoverImageError('too_large' if raw and len(raw) > max_bytes else 'invalid')
    mime = validate_magic(bytes(raw), declared_mime)
    image = _decode_fresh(bytes(raw), mime)
    preview, (width, height) = _encode_webp(image, CARD_MAX_WIDTH, MAX_CARD_BYTES)
    return {'card': preview, 'width': width, 'height': height}


def image_dimensions_from_webp(raw: bytes):
    """Pure stdlib-ish WebP dimension parser used by the gallery verifier."""
    raw = bytes(raw)
    if len(raw) < 20 or raw[:4] != b'RIFF' or raw[8:12] != b'WEBP':
        raise ValueError('not webp')
    if int.from_bytes(raw[4:8], 'little') + 8 != len(raw):
        raise ValueError('bad riff size')
    chunks = []
    offset = 12
    while offset + 8 <= len(raw):
        fourcc = raw[offset:offset + 4]
        size = int.from_bytes(raw[offset + 4:offset + 8], 'little')
        start = offset + 8
        end = start + size
        if end > len(raw):
            raise ValueError('truncated chunk')
        chunks.append((fourcc, raw[start:end]))
        offset = end + (size & 1)
    if offset != len(raw):
        raise ValueError('trailing data')
    width = height = None
    for fourcc, payload in chunks:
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
    if not width or not height:
        raise ValueError('missing dimensions')
    return width, height, [c[0].decode('latin-1') for c in chunks]
