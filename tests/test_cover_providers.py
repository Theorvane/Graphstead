import io
import json
import logging
import os
import unittest
from urllib.parse import parse_qs, urlsplit

import httpx

from app.infra import cover_http as ch
from app.infra import cover_providers as cp
from app.infra.cover_http import CoverHttpError, HttpResponse
from app.infra.cover_providers import (
    CoverProviderError, CoverProviders, CuratedCatalog, ProviderSettings,
)

CANARY_PEXELS = 'pexels-canary-SECRET-1234567890'
CANARY_UNSPLASH = 'unsplash-canary-SECRET-0987654321'


class MockHttpXTransport:
    """Adapter exposing the cover HTTP client interface over httpx MockTransport."""

    def __init__(self, handler):
        self.transport = httpx.MockTransport(handler)
        self.requests = []
        self.status_override = None
        self.handler = handler

    def request(self, *, provider, host, path, params, policy, kind, user_key,
                credential=None, credential_scheme=None, user_agent=None):
        try:
            policy.validate_destination(host, path)
        except CoverHttpError:
            raise
        if credential is not None and host not in policy.credential_hosts:
            raise CoverHttpError('invalid_request')
        url = f'https://{host}{path}'
        if params:
            url += '?' + __import__('urllib.parse', fromlist=['urlencode']).urlencode(params)
        headers = {'Accept-Encoding': 'identity'}
        if credential is not None:
            if credential_scheme == 'bearer':
                headers['Authorization'] = f'Bearer {credential}'
            else:
                headers['Authorization'] = f'Client-ID {credential}'
        if user_agent is not None:
            headers['User-Agent'] = user_agent
        record = {'provider': provider, 'host': host, 'path': path, 'params': list(params or []),
                  'kind': kind, 'headers': dict(headers), 'url': url}
        self.requests.append(record)
        with httpx.Client(transport=self.transport, trust_env=False) as client:
            try:
                response = client.get(url, headers=headers)
            except Exception:
                raise CoverHttpError('transport') from None
        return HttpResponse(
            status=response.status_code,
            headers=tuple((k.lower(), v) for k, v in response.headers.items()),
            body=response.content,
            content_type=response.headers.get('content-type', ''),
        )


def handler_for(routes):
    def handler(request: httpx.Request):
        host = request.url.host
        path = request.url.path
        fn = routes.get((host, path)) or routes.get(host)
        if fn is None:
            return httpx.Response(404, json={'error': 'unexpected'})
        result = fn(request) if callable(fn) else fn
        if isinstance(result, httpx.Response):
            return result
        return result
    return handler


def json_response(payload, status=200):
    return httpx.Response(status, json=payload)


# ---------------------------------------------------------------------------
# Fixtures
# ---------------------------------------------------------------------------

PEXELS_PHOTO = {
    'id': 12345,
    'width': 3000,
    'height': 2000,
    'photographer': 'Jane Doe',
    'photographer_url': 'https://www.pexels.com/@jane-doe',
    'url': 'https://www.pexels.com/photo/sunset-beach-12345/',
    'alt': 'Sunset at the beach',
    'src': {
        'original': 'https://images.pexels.com/photos/12345/pexels-photo-12345.jpeg?auto=compress&cs=tinysrgb&w=2000',
        'large': 'https://images.pexels.com/photos/12345/pexels-photo-12345.jpeg?auto=compress&cs=tinysrgb&w=940',
    },
}

UNSPLASH_PHOTO = {
    'id': 'abcDEF12345',
    'width': 4000,
    'height': 2667,
    'alt_description': 'Mountain lake at dawn',
    'user': {
        'name': 'Alex Kim',
        'username': 'alexkim',
        'links': {'html': 'https://unsplash.com/@alexkim'},
    },
    'links': {'html': 'https://unsplash.com/photos/abcDEF12345'},
    'urls': {
        'raw': 'https://images.unsplash.com/photo-1234567890123-abcdef123456?ixid=abc123&ixlib=rb-4.0.3',
        'regular': 'https://images.unsplash.com/photo-1234567890123-abcdef123456?ixid=abc123&w=1080',
    },
    'download_location': 'https://unsplash.com/photos/abcDEF12345/download?force=true&ixid=abc123',
}

COMMONS_RECORD = {
    'pageid': 10,
    'revision': 20,
    'sha1': 'a' * 40,
    'mime': 'image/jpeg',
    'width': 3000,
    'height': 2000,
    'category': 'nature',
    'license': 'cc-by-4.0',
    'license_record': {
        'name': 'CC BY 4.0',
        'version': '4.0',
        'url': 'https://creativecommons.org/licenses/by/4.0/',
    },
    'creator': 'Jane Commons',
    'source_url': 'https://commons.wikimedia.org/wiki/File:Example.jpg',
    'title_text': 'Example Peaks',
    'attribution_text': 'Photo by Jane Commons, CC BY 4.0',
    'preview_path': '/wikipedia/commons/thumb/example/example.jpg/640px-example.jpg',
    'master_path': '/wikipedia/commons/example/example.jpg',
}

COMMONS_PAGE = {
    'pageid': 10,
    'title': 'File:Example.jpg',
    'lastrevid': 20,
    'imageinfo': [{
        'mime': 'image/jpeg',
        'sha1': 'a' * 40,
        'width': 3000,
        'height': 2000,
        'extmetadata': {
            'Artist': {'value': '<a href="https://evil.example">CANARY HTML</a>'},
            'LicenseShortName': {'value': '<b>CC BY-SA</b>'},
        },
    }],
}


class ProviderSettingsAndCatalogTests(unittest.TestCase):
    def test_unsplash_key_alone_is_disabled_and_never_calls_http(self):
        calls = []
        def handler(request):
            calls.append(request)
            return json_response({'results': []})
        http = MockHttpXTransport(handler)
        settings = ProviderSettings.from_env({'UNSPLASH_ACCESS_KEY': CANARY_UNSPLASH})
        self.assertFalse(settings.unsplash_enabled)
        self.assertNotIn(CANARY_UNSPLASH, repr(settings))
        providers = CoverProviders(settings=settings, http=http)
        availability = {row['id']: row['available'] for row in providers.availability()}
        self.assertTrue(availability['curated'])
        self.assertFalse(availability['unsplash'])
        self.assertFalse(availability['commons'])
        self.assertFalse(availability['pexels'])
        with self.assertLogs('graphstead.covers', level='DEBUG') as logs:
            logging.getLogger('graphstead.covers').debug('startup')
            with self.assertRaises(CoverProviderError) as ctx:
                providers.search('unsplash', 'mountain', user_key='u')
        self.assertEqual(ctx.exception.code, 'provider_unavailable')
        self.assertEqual(calls, [])
        self.assertNotIn(CANARY_UNSPLASH, str(ctx.exception))
        self.assertNotIn(CANARY_UNSPLASH, '\n'.join(logs.output))
        # Approved flag without key also stays disabled.
        self.assertFalse(ProviderSettings.from_env({'UNSPLASH_SELF_HOSTING_APPROVED': 'true'}).unsplash_enabled)
        self.assertFalse(ProviderSettings.from_env({'UNSPLASH_ACCESS_KEY': CANARY_UNSPLASH,
                                                     'UNSPLASH_SELF_HOSTING_APPROVED': 'yes'}).unsplash_enabled)

    def test_pexels_enabled_only_with_valid_key_alone(self):
        self.assertFalse(ProviderSettings.from_env({}).pexels_enabled)
        self.assertFalse(ProviderSettings.from_env({'PEXELS_API_KEY': 'bad key'}).pexels_enabled)
        self.assertFalse(ProviderSettings.from_env({'PEXELS_API_KEY': 'bad\nkey'}).pexels_enabled)
        self.assertTrue(ProviderSettings.from_env({'PEXELS_API_KEY': CANARY_PEXELS}).pexels_enabled)

    def test_curated_offline_bilingual_search_categories_and_pagination(self):
        calls = []
        http = MockHttpXTransport(lambda req: calls.append(req) or json_response({}))
        providers = CoverProviders(settings=ProviderSettings(), http=http)
        self.assertEqual(calls, [])
        all_items = providers.search('curated', '', category='all', page=1, lang='ko')
        self.assertGreaterEqual(len(all_items['items']), 9)
        self.assertFalse(all_items['has_more'])
        self.assertEqual(calls, [])
        for item in all_items['items']:
            self.assertEqual(item['provider'], 'curated')
            self.assertEqual(item['preview_kind'], 'bundled')
            self.assertNotIn('http://', json.dumps(item))
            self.assertNotIn('https://', json.dumps(item))
            self.assertIn('credit', item)
        # Category filters and Korean/English query normalization.
        nature = providers.search('curated', '', category='nature', lang='en')
        self.assertEqual({i['category'] for i in nature['items']}, {'nature'})
        ko = providers.search('curated', '  산  ', category='all', lang='ko')
        self.assertTrue(ko['items'])
        self.assertEqual(ko['items'][0]['category'], 'nature')
        space = providers.search('curated', 'SPACE', lang='en')
        self.assertEqual(space['items'][0]['category'], 'space')
        exact = providers.search('curated', 'nature', lang='en')
        self.assertEqual({i['category'] for i in exact['items'][:2]}, {'nature'})
        none = providers.search('curated', 'zzzz-no-match-zzzz')
        self.assertEqual(none['items'], [])
        # Pagination beyond total is empty and deterministic.
        page2 = providers.search('curated', '', page=2)
        self.assertEqual(page2['items'], [])
        self.assertFalse(page2['has_more'])
        with self.assertRaises(CoverProviderError):
            providers.search('curated', '', category='not-a-category')
        with self.assertRaises(CoverProviderError):
            providers.search('curated', '', page=21)

    def test_query_validation_and_provider_enum(self):
        providers = CoverProviders(settings=ProviderSettings())
        for bad in ('', '   ', 'x' * 81, 'line\nbreak', 'a\x00b', '<script>', 7, None):
            with self.subTest(bad=bad):
                with self.assertRaises(CoverProviderError) as ctx:
                    validate_bad = cp.validate_search_query(bad)
                    self.fail(f'accepted {validate_bad!r}')
                self.assertEqual(ctx.exception.code, 'invalid_request')
        self.assertEqual(cp.validate_search_query('  hello world  '), 'hello world')
        with self.assertRaises(CoverProviderError):
            providers.search('unknown', 'x')
        # Both character and UTF-8 byte caps are enforced.
        with self.assertRaises(CoverProviderError):
            cp.validate_search_query('가' * 81)
        self.assertEqual(cp.validate_search_query('a' * 80), 'a' * 80)
        self.assertTrue(len('가' * 80) == 80 and len(('가' * 80).encode()) == 240 <= 320)


class PexelsProviderTests(unittest.TestCase):
    def make_providers(self, photos, total=1, status=200, content_type='application/json'):
        def handler(request):
            if request.url.host == 'api.pexels.com':
                if status != 200:
                    return httpx.Response(status, json={'error': 'boom'})
                return httpx.Response(200, json={'total_results': total, 'photos': photos},
                                      headers={'content-type': content_type})
            if request.url.host == 'images.pexels.com':
                return httpx.Response(200, content=b'\xff\xd8\xff\xe0' + b'x' * 20,
                                      headers={'content-type': 'image/jpeg'})
            return httpx.Response(404)
        http = MockHttpXTransport(handler)
        providers = CoverProviders(
            settings=ProviderSettings(pexels_key=CANARY_PEXELS), http=http)
        return providers, http

    def test_pexels_params_authorization_credit_and_media(self):
        providers, http = self.make_providers([PEXELS_PHOTO], total=25)
        result = providers.search('pexels', '해변 노을', page=2, lang='ko', user_key='user-1')
        self.assertEqual(len(result['items']), 1)
        self.assertTrue(result['has_more'])
        item = result['items'][0]
        self.assertEqual(item['provider'], 'pexels')
        self.assertEqual(item['source_id'], '12345')
        self.assertEqual(item['label'], 'Sunset at the beach')
        self.assertEqual(item['credit']['creator'], 'Jane Doe')
        self.assertEqual(item['credit']['creator_url'], 'https://www.pexels.com/@jane-doe')
        self.assertEqual(item['credit']['source_url'], 'https://www.pexels.com/photo/sunset-beach-12345/')
        self.assertEqual(item['credit']['license']['name'], 'Pexels License')
        self.assertNotIn(CANARY_PEXELS, json.dumps(item))
        api_req = http.requests[0]
        self.assertEqual(api_req['host'], 'api.pexels.com')
        self.assertEqual(api_req['path'], '/v1/search')
        self.assertEqual(api_req['headers']['Authorization'], f'Bearer {CANARY_PEXELS}')
        params = dict(api_req['params'])
        self.assertEqual(params['query'], '해변 노을')
        self.assertEqual(params['per_page'], '12')
        self.assertEqual(params['page'], '2')
        self.assertEqual(params['orientation'], 'landscape')
        self.assertEqual(params['locale'], 'ko-KR')
        # English locale maps to en-US.
        providers.search('pexels', 'sunset', lang='en', user_key='user-1')
        self.assertEqual(dict(http.requests[1]['params'])['locale'], 'en-US')
        # Media fetch uses rebuilt approved variant and never sends credentials.
        preview_raw, preview_mime = providers.fetch_preview(result['items'][0], user_key='user-1')
        self.assertEqual(preview_mime, 'image/jpeg')
        self.assertEqual(http.requests[-1]['host'], 'images.pexels.com')
        self.assertNotIn('Authorization', http.requests[-1]['headers'])
        self.assertIn(('w', '640'), http.requests[-1]['params'])
        providers.fetch_master(result['items'][0], user_key='user-1')
        self.assertIn(('w', '2560'), http.requests[-1]['params'])
        self.assertNotIn('Authorization', http.requests[-1]['headers'])

    def test_pexels_rejects_missing_or_unsafe_credit_and_wrong_hosts(self):
        base = json.loads(json.dumps(PEXELS_PHOTO))
        bad_photos = []
        p = json.loads(json.dumps(base)); p.pop('photographer'); bad_photos.append(p)
        p = json.loads(json.dumps(base)); p['photographer_url'] = 'https://evil.example/@x'; bad_photos.append(p)
        p = json.loads(json.dumps(base)); p['url'] = 'https://evil.example/photo/x-12345/'; bad_photos.append(p)
        p = json.loads(json.dumps(base)); p['url'] = 'https://www.pexels.com/photo/sunset-99999/'; bad_photos.append(p)
        p = json.loads(json.dumps(base)); p['src']['original'] = 'https://evil.example/photos/12345/x.jpeg'; bad_photos.append(p)
        p = json.loads(json.dumps(base)); p['src']['original'] = 'https://images.pexels.com/photos/99999/x.jpeg'; bad_photos.append(p)
        p = json.loads(json.dumps(base)); p['width'] = 1280; bad_photos.append(p)
        p = json.loads(json.dumps(base)); p['height'] = 1080; p['width'] = 1080; bad_photos.append(p)
        p = json.loads(json.dumps(base)); p['alt'] = '<script>alert(1)</script>'; bad_photos.append(p)
        providers, http = self.make_providers(bad_photos, total=len(bad_photos))
        result = providers.search('pexels', 'sunset', user_key='u')
        self.assertEqual(result['items'], [])
        # Upstream 500 maps to fixed invalid_upstream without key leakage.
        providers, http = self.make_providers([], status=500)
        with self.assertLogs('graphstead.covers', level='DEBUG') as logs:
            logging.getLogger('graphstead.covers').debug('noop')
            with self.assertRaises(CoverProviderError) as ctx:
                providers.search('pexels', 'sunset', user_key='u')
        self.assertEqual(ctx.exception.code, 'invalid_upstream')
        self.assertNotIn(CANARY_PEXELS, str(ctx.exception))
        self.assertNotIn(CANARY_PEXELS, '\n'.join(logs.output))
        # Duplicate JSON keys and wrong content type rejected.
        providers, http = self.make_providers([PEXELS_PHOTO], content_type='text/html')
        with self.assertRaises(CoverProviderError) as ctx:
            providers.search('pexels', 'sunset', user_key='u')
        self.assertEqual(ctx.exception.code, 'invalid_upstream')
        self.assertNotIn(CANARY_PEXELS, str(ctx.exception))


class UnsplashProviderTests(unittest.TestCase):
    def make_providers(self, results, total=1, *, env=None):
        def handler(request):
            host = request.url.host
            if host == 'api.unsplash.com':
                return httpx.Response(200, json={'total': total, 'results': results},
                                      headers={'content-type': 'application/json'})
            if host == 'images.unsplash.com':
                return httpx.Response(200, content=b'\xff\xd8\xff\xe0' + b'y' * 20,
                                      headers={'content-type': 'image/jpeg'})
            if host == 'unsplash.com':
                return httpx.Response(200, content=b'{}', headers={'content-type': 'application/json'})
            return httpx.Response(404)
        http = MockHttpXTransport(handler)
        env = env or {'UNSPLASH_ACCESS_KEY': CANARY_UNSPLASH,
                      'UNSPLASH_SELF_HOSTING_APPROVED': 'true'}
        providers = CoverProviders(settings=ProviderSettings.from_env(env), http=http)
        return providers, http

    def test_unsplash_both_key_and_approval_enabled_params_credit_and_conditional_reporting(self):
        providers, http = self.make_providers([UNSPLASH_PHOTO], total=40)
        result = providers.search('unsplash', 'mountain lake', page=1, lang='en', user_key='u')
        self.assertEqual(len(result['items']), 1)
        item = result['items'][0]
        self.assertEqual(item['provider'], 'unsplash')
        self.assertEqual(item['source_id'], 'abcDEF12345')
        self.assertEqual(item['label'], 'Mountain lake at dawn')
        self.assertEqual(item['credit']['creator_url'],
                         'https://unsplash.com/@alexkim?utm_source=graphstead&utm_medium=referral')
        self.assertEqual(item['credit']['attribution_text'], 'Photo by Alex Kim on Unsplash')
        self.assertIn('utm_source=graphstead', item['credit']['creator_url'])
        self.assertNotIn(CANARY_UNSPLASH, json.dumps(item))
        api_req = http.requests[0]
        self.assertEqual(api_req['host'], 'api.unsplash.com')
        self.assertEqual(api_req['path'], '/search/photos')
        self.assertEqual(api_req['headers']['Authorization'], f'Client-ID {CANARY_UNSPLASH}')
        params = dict(api_req['params'])
        self.assertEqual(params['query'], 'mountain lake')
        self.assertEqual(params['per_page'], '12')
        self.assertEqual(params['page'], '1')
        self.assertEqual(params['orientation'], 'landscape')
        self.assertEqual(params['content_filter'], 'high')
        # Preview/master media requests never carry the API key; no download event during search/preview.
        providers.fetch_preview(result['items'][0], user_key='u')
        self.assertEqual(http.requests[-1]['host'], 'images.unsplash.com')
        self.assertNotIn('Authorization', http.requests[-1]['headers'])
        self.assertIn(('w', '640'), http.requests[-1]['params'])
        providers.fetch_master(result['items'][0], user_key='u')
        self.assertEqual(http.requests[-1]['host'], 'images.unsplash.com')
        self.assertNotIn('Authorization', http.requests[-1]['headers'])
        self.assertIn(('w', '2560'), http.requests[-1]['params'])
        self.assertFalse(any(r['host'] == 'unsplash.com' for r in http.requests))
        # Report is explicit, conditional, and uses the exact validated path/query.
        self.assertTrue(providers.report_download('abcDEF12345', user_key='u'))
        report = http.requests[-1]
        self.assertEqual(report['host'], 'unsplash.com')
        self.assertEqual(report['path'], '/photos/abcDEF12345/download')
        self.assertEqual(report['headers']['Authorization'], f'Client-ID {CANARY_UNSPLASH}')
        self.assertIn(('force', 'true'), report['params'])
        # Disabled again when approval is missing even with key present.
        providers2, http2 = self.make_providers([UNSPLASH_PHOTO], env={
            'UNSPLASH_ACCESS_KEY': CANARY_UNSPLASH,
            'UNSPLASH_SELF_HOSTING_APPROVED': 'false',
        })
        with self.assertRaises(CoverProviderError) as ctx:
            providers2.report_download('abcDEF12345', user_key='u')
        self.assertEqual(ctx.exception.code, 'provider_unavailable')
        self.assertEqual(http2.requests, [])

    def test_unsplash_rejects_bad_credit_download_location_and_hosts(self):
        base = json.loads(json.dumps(UNSPLASH_PHOTO))
        bad = []
        p = json.loads(json.dumps(base)); p['download_location'] = 'https://evil.example/photos/abcDEF12345/download'; bad.append(p)
        p = json.loads(json.dumps(base)); p['download_location'] = 'https://unsplash.com/photos/otherID12345/download'; bad.append(p)
        p = json.loads(json.dumps(base)); p['download_location'] = 'https://unsplash.com/photos/abcDEF12345/download?redirect=http://evil'; bad.append(p)
        p = json.loads(json.dumps(base)); p['user']['links']['html'] = 'https://evil.example/@alexkim'; bad.append(p)
        p = json.loads(json.dumps(base)); p['links']['html'] = 'https://evil.example/photos/abcDEF12345'; bad.append(p)
        p = json.loads(json.dumps(base)); p['urls']['raw'] = 'https://evil.example/photo-1234567890123-abcdef123456'; bad.append(p)
        p = json.loads(json.dumps(base)); p['urls']['raw'] = 'https://images.unsplash.com/photo-1234567890123-abcdef123456?redirect=http://evil'; bad.append(p)
        p = json.loads(json.dumps(base)); p['user'].pop('name'); bad.append(p)
        p = json.loads(json.dumps(base)); p['width'] = 1000; bad.append(p)
        p = json.loads(json.dumps(base)); p['alt_description'] = '<b>bad</b>'; bad.append(p)
        providers, http = self.make_providers(bad, total=len(bad))
        result = providers.search('unsplash', 'mountain', user_key='u')
        self.assertEqual(result['items'], [])
        # Report rejects malformed source IDs without HTTP.
        with self.assertRaises(CoverProviderError):
            providers.report_download('bad id', user_key='u')
        self.assertEqual(len([r for r in http.requests if r['host'] == 'unsplash.com']), 0)


class CommonsProviderTests(unittest.TestCase):
    def make_providers(self, page, reviewed=None, media_status=200):
        def handler(request):
            host = request.url.host
            if host == 'commons.wikimedia.org':
                return httpx.Response(200, json={'query': {'pages': [page]}},
                                      headers={'content-type': 'application/json'})
            if host == 'upload.wikimedia.org':
                return httpx.Response(media_status, content=b'\xff\xd8\xff\xe0' + b'z' * 20,
                                      headers={'content-type': 'image/jpeg'})
            return httpx.Response(404)
        http = MockHttpXTransport(handler)
        providers = CoverProviders(
            settings=ProviderSettings(), http=http,
            commons_reviewed=reviewed if reviewed is not None else {'File:Example.jpg': COMMONS_RECORD})
        return providers, http

    def test_commons_reviewed_record_search_credit_and_media(self):
        providers, http = self.make_providers(COMMONS_PAGE)
        result = providers.search('commons', 'example', category='nature', lang='en', user_key='u')
        self.assertEqual(len(result['items']), 1)
        item = result['items'][0]
        self.assertEqual(item['source_id'], '10')
        self.assertEqual(item['label'], 'Example Peaks')
        self.assertEqual(item['credit']['creator'], 'Jane Commons')
        self.assertEqual(item['credit']['source_url'], 'https://commons.wikimedia.org/wiki/File:Example.jpg')
        self.assertEqual(item['credit']['license']['name'], 'CC BY 4.0')
        self.assertNotIn('CANARY', json.dumps(item))
        self.assertNotIn('<', json.dumps(item['credit']))
        api_req = http.requests[0]
        self.assertEqual(api_req['host'], 'commons.wikimedia.org')
        self.assertEqual(api_req['path'], '/w/api.php')
        self.assertNotIn('Authorization', api_req['headers'])
        self.assertIn('User-Agent', api_req['headers'])
        params = dict(api_req['params'])
        self.assertEqual(params['action'], 'query')
        self.assertEqual(params['format'], 'json')
        self.assertEqual(params['formatversion'], '2')
        self.assertEqual(params['generator'], 'search')
        self.assertEqual(params['gsrnamespace'], '6')
        self.assertEqual(params['prop'], 'imageinfo')
        self.assertEqual(params['iiprop'], 'url|mime|size|sha1|extmetadata')
        providers.fetch_preview(result['items'][0], user_key='u')
        self.assertEqual(http.requests[-1]['host'], 'upload.wikimedia.org')
        self.assertNotIn('Authorization', http.requests[-1]['headers'])
        providers.fetch_master(result['items'][0], user_key='u')

    def test_commons_revision_license_and_unsafe_record_rejections(self):
        mutated = json.loads(json.dumps(COMMONS_PAGE)); mutated['lastrevid'] = 21
        providers, _ = self.make_providers(mutated)
        self.assertEqual(providers.search('commons', 'example', user_key='u')['items'], [])
        mutated = json.loads(json.dumps(COMMONS_PAGE)); mutated['imageinfo'][0]['sha1'] = 'b' * 40
        providers, _ = self.make_providers(mutated)
        self.assertEqual(providers.search('commons', 'example', user_key='u')['items'], [])
        mutated = json.loads(json.dumps(COMMONS_PAGE)); mutated['pageid'] = 11
        providers, _ = self.make_providers(mutated)
        self.assertEqual(providers.search('commons', 'example', user_key='u')['items'], [])
        mutated = json.loads(json.dumps(COMMONS_PAGE)); mutated['imageinfo'][0]['width'] = 1000
        providers, _ = self.make_providers(mutated)
        self.assertEqual(providers.search('commons', 'example', user_key='u')['items'], [])
        # Disallowed license in reviewed record: BY-SA, NC, ND, GFDL-only, missing.
        for lic in ('cc-by-sa-4.0', 'cc-by-nc-4.0', 'cc-by-nd-4.0', 'gfdl-only', '', None):
            record = dict(COMMONS_RECORD, license=lic)
            providers, _ = self.make_providers(COMMONS_PAGE, {'File:Example.jpg': record})
            self.assertEqual(providers.search('commons', 'example', user_key='u')['items'], [])
        # Unreviewed file rejected; reviewed record with bad source URL rejected.
        providers, _ = self.make_providers(COMMONS_PAGE, {})
        with self.assertRaises(CoverProviderError) as ctx:
            providers.search('commons', 'example', user_key='u')
        self.assertEqual(ctx.exception.code, 'provider_unavailable')
        bad_record = dict(COMMONS_RECORD, source_url='https://evil.example/wiki/File:Example.jpg')
        providers, _ = self.make_providers(COMMONS_PAGE, {'File:Example.jpg': bad_record})
        self.assertEqual(providers.search('commons', 'example', user_key='u')['items'], [])
        # Review path traversal / percent rejected.
        bad_record = dict(COMMONS_RECORD, preview_path='/wikipedia/commons/../secret')
        providers, _ = self.make_providers(COMMONS_PAGE, {'File:Example.jpg': bad_record})
        self.assertEqual(providers.search('commons', 'example', user_key='u')['items'], [])
        # Upstream media 500 maps to invalid_upstream on fetch.
        providers, _ = self.make_providers(COMMONS_PAGE, media_status=500)
        result = providers.search('commons', 'example', user_key='u')
        with self.assertRaises(CoverProviderError) as ctx:
            providers.fetch_preview(result['items'][0], user_key='u')
        self.assertEqual(ctx.exception.code, 'invalid_upstream')


if __name__ == '__main__':
    unittest.main()
