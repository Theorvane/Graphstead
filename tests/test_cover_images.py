import io
import struct
import unittest
import zlib
from unittest.mock import patch

from PIL import Image, PngImagePlugin

from app.infra import cover_images as ci


def make_image(fmt, size=(1600, 900), color=(40, 90, 140), *, exif=None, **save_kw):
    im = Image.new('RGB', size, color)
    buf = io.BytesIO()
    kwargs = {'format': fmt, **save_kw}
    if exif is not None:
        kwargs['exif'] = exif
    im.save(buf, **kwargs)
    return buf.getvalue()


def make_png_header_only(width, height):
    def chunk(kind, data):
        return (struct.pack('>I', len(data)) + kind + data
                + struct.pack('>I', zlib.crc32(kind + data) & 0xffffffff))
    ihdr = struct.pack('>IIBBBBB', width, height, 8, 2, 0, 0, 0)
    return (b'\x89PNG\r\n\x1a\n' + chunk(b'IHDR', ihdr) + chunk(b'IEND', b''))


class CoverImagesTests(unittest.TestCase):
    def test_valid_jpeg_png_webp_render_fresh_non_upscaled_webp(self):
        for fmt, mime in (('JPEG', 'image/jpeg'), ('PNG', 'image/png'), ('WEBP', 'image/webp')):
            with self.subTest(fmt=fmt):
                raw = make_image(fmt, (1600, 900))
                result = ci.render_renditions(raw, mime, require_master=False)
                self.assertEqual(result['source_width'], 1600)
                self.assertEqual(result['source_height'], 900)
                self.assertEqual(result['banner_width'], 1600)
                self.assertEqual(result['card_width'], 640)
                for size_key in ('banner', 'card'):
                    out = result[size_key]
                    self.assertEqual(out[:4], b'RIFF')
                    self.assertEqual(out[8:12], b'WEBP')
                    self.assertEqual(ci.detect_magic_mime(out), ['image/webp'])
                    self.assertLessEqual(len(out), ci.MAX_BANNER_BYTES if size_key == 'banner' else ci.MAX_CARD_BYTES)
        # No upscaling for smaller images (card stays 500 wide, banner stays 500 wide)
        small = make_image('JPEG', (500, 280))
        rendered = ci.render_renditions(small, 'image/jpeg')
        self.assertEqual(rendered['banner_width'], 500)
        self.assertEqual(rendered['card_width'], 500)
        # Landscape master threshold after orientation
        small2 = make_image('JPEG', (1280, 720))
        with self.assertRaises(ci.CoverImageError):
            ci.render_renditions(small2, 'image/jpeg', require_master=True)
        master = make_image('JPEG', (1920, 1080))
        result = ci.render_renditions(master, 'image/jpeg', require_master=True)
        self.assertEqual(result['banner_width'], 1920)
        self.assertEqual(result['card_width'], 640)

    def test_metadata_exif_gps_icc_comments_are_stripped(self):
        im = Image.new('RGB', (1600, 900), (12, 34, 56))
        exif = im.getexif()
        exif[0x010F] = 'CanaryMake'
        exif[0x0110] = 'CanaryModel'
        exif[0x8825] = {1: 'N', 2: (1.0, 2.0), 3: 'E', 4: (3.0, 4.0)}  # GPS
        raw = make_image('JPEG', (1600, 900), exif=exif)
        self.assertIn(b'CanaryMake', raw)
        result = ci.render_renditions(raw, 'image/jpeg')
        for out in (result['banner'], result['card']):
            self.assertNotIn(b'CanaryMake', out)
            self.assertNotIn(b'Exif', out)
            self.assertNotIn(b'GPS', out)
            width, height, chunks = ci.image_dimensions_from_webp(out)
            self.assertNotIn('EXIF', chunks)
            self.assertNotIn('XMP ', chunks)
            self.assertNotIn('ICCP', chunks)
        # PNG text chunk is not carried over
        info = PngImagePlugin.PngInfo()
        info.add_text('Comment', 'CanaryComment')
        raw_png = make_image('PNG', (1600, 900), pnginfo=info)
        self.assertIn(b'CanaryComment', raw_png)
        rendered = ci.render_renditions(raw_png, 'image/png')
        self.assertNotIn(b'CanaryComment', rendered['banner'])

    def test_reject_svg_html_gif_avif_fake_magic_truncated_and_polyglot(self):
        jpeg = make_image('JPEG', (1600, 900))
        png = make_image('PNG', (1600, 900))
        webp = make_image('WEBP', (1600, 900))
        cases = [
            (b'<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>', 'image/svg+xml'),
            (b'<html><body>hello</body></html>', 'text/html'),
            (make_image('GIF', (160, 90)), 'image/gif'),
            (b'GIF89a' + b'\x00' * 64, 'image/gif'),
            (b'not an image', 'image/jpeg'),
            (b'\xff\xd8\xff<html>polyglot</html>\xff\xd9', 'image/jpeg'),
            (b'\xff\xd8\xff' + jpeg[3:50], 'image/jpeg'),
            (jpeg[:-2], 'image/jpeg'),
            (jpeg + b'<html>trailing</html>', 'image/jpeg'),
            (png[:-12], 'image/png'),
            (png + b'<html>trailing</html>', 'image/png'),
            (webp + b'trailing', 'image/webp'),
            (b'\x89PNG\r\n\x1a\n<html>', 'image/png'),
            (b'RIFF\x10\x00\x00\x00WEBPnot-real', 'image/webp'),
            (b'GIF89a' + jpeg[3:], 'image/jpeg'),
        ]
        for raw, mime in cases:
            with self.subTest(raw=raw[:16], mime=mime):
                with self.assertRaises(ci.CoverImageError):
                    ci.render_renditions(raw, mime)

    def test_wrong_missing_or_multiple_mime_rejected(self):
        jpeg = make_image('JPEG', (1600, 900))
        for mime in (None, '', 'image/jpg', 'application/octet-stream', 'image/jpeg, image/png',
                     'image/png', 'image/webp', 'image/jpeg; charset=binary', 7):
            with self.subTest(mime=mime):
                with self.assertRaises(ci.CoverImageError):
                    ci.render_renditions(jpeg, mime)
        png = make_image('PNG', (1600, 900))
        with self.assertRaises(ci.CoverImageError):
            ci.render_renditions(png, 'image/jpeg')
        with self.assertRaises(ci.CoverImageError):
            ci.render_renditions(jpeg, 'image/png')

    def test_animated_inputs_rejected(self):
        frames = [Image.new('RGB', (800, 450), c) for c in ((255, 0, 0), (0, 255, 0))]
        buf = io.BytesIO()
        frames[0].save(buf, format='WEBP', save_all=True, append_images=frames[1:], duration=100, loop=0)
        animated_webp = buf.getvalue()
        self.assertIn(b'ANIM', animated_webp)
        with self.assertRaises(ci.CoverImageError):
            ci.render_renditions(animated_webp, 'image/webp')
        # APNG
        buf = io.BytesIO()
        frames[0].save(buf, format='PNG', save_all=True, append_images=frames[1:], duration=100, loop=0)
        with self.assertRaises(ci.CoverImageError):
            ci.render_renditions(buf.getvalue(), 'image/png')

    def test_dimension_limits_bombs_and_bomb_warning_as_error(self):
        for width, height in ((8193, 100), (100, 8193), (4500, 4500)):
            raw = make_png_header_only(width, height)
            with self.subTest(width=width, height=height):
                with self.assertRaises(ci.CoverImageError) as ctx:
                    ci.render_renditions(raw, 'image/png')
                self.assertIn(ctx.exception.code, ('too_large', 'invalid'))
        bomb = make_png_header_only(10000, 10000)
        with self.assertRaises(ci.CoverImageError):
            ci.render_renditions(bomb, 'image/png')
        # Pillow decompression bomb warnings are treated as errors, not ignored.
        raw = make_image('PNG', (900, 600))
        with patch.object(Image, 'MAX_IMAGE_PIXELS', 100_000):
            with self.assertRaises(ci.CoverImageError):
                ci.render_renditions(raw, 'image/png')

    def test_preview_validation_and_bounds(self):
        jpeg = make_image('JPEG', (1600, 900))
        result = ci.validate_preview(jpeg, 'image/jpeg')
        self.assertLessEqual(len(result['card']), ci.MAX_CARD_BYTES)
        self.assertEqual(result['width'], 640)
        with self.assertRaises(ci.CoverImageError):
            ci.validate_preview(jpeg, 'image/jpeg', max_bytes=100)
        with self.assertRaises(ci.CoverImageError):
            ci.validate_preview(b'<html>bad</html>', 'text/html')
        # Very large noisy source still respects output byte caps.
        noise = Image.effect_noise((2560, 1440), 80).convert('RGB')
        buf = io.BytesIO()
        noise.save(buf, format='PNG')
        rendered = ci.render_renditions(buf.getvalue(), 'image/png')
        self.assertLessEqual(len(rendered['banner']), ci.MAX_BANNER_BYTES)
        self.assertLessEqual(len(rendered['card']), ci.MAX_CARD_BYTES)
        self.assertLessEqual(rendered['banner_width'], 2560)


if __name__ == '__main__':
    unittest.main()
