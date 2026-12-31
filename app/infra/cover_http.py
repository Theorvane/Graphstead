"""Cover-only pinned HTTPS client with strict provider destination policies.

Reuses the pure ``EndpointRule``/``EndpointAllowlist``/``validate_resolved_ip``
contract from ``app.llm.security`` and adds a cover-specific transport: one
DNS resolution, numeric-IP TCP connect, peer address verification, original
hostname for TLS SNI/certificate/Host, zero redirects, no proxy/environment
routing, identity-only encoding and bounded streaming reads.
"""
from dataclasses import dataclass
import ipaddress
import math
import re
import socket
import ssl
import threading
import time
from urllib.parse import quote, urlencode
import uuid

from ..llm.security import (
    EndpointAllowlist,
    EndpointRule,
    SecurityError,
    reject_redirect,
    validate_resolved_ip,
)

CONNECT_TIMEOUT = 3.0
READ_TIMEOUT = 5.0
TOTAL_DEADLINES = {'metadata': 5.0, 'preview': 5.0, 'master': 10.0}
MAX_BYTES_BY_KIND = {
    'metadata': 512 * 1024,
    'preview': 512 * 1024,
    'master': 5 * 1024 * 1024,
}
MAX_INFLIGHT_GLOBAL = 4
MAX_INFLIGHT_PER_USER = 2
MAX_HEADER_BYTES = 32 * 1024
_HEADER_NAME_RE = re.compile(r"^[A-Za-z0-9!#$%&'*+.^_`|~-]+$")
_PINNED_METHODS = frozenset({'GET'})


class CoverHttpError(Exception):
    CODES = frozenset({
        'invalid_request', 'timeout', 'rate_limited', 'busy', 'redirect',
        'ssrf', 'transport', 'invalid_upstream', 'provider_unavailable',
    })

    def __init__(self, code='transport', *, retry_after=None, local_cooldown=False):
        safe = code if code in self.CODES else 'transport'
        self.code = safe
        self.retry_after = retry_after if isinstance(retry_after, int) and 1 <= retry_after <= 3600 else None
        self.local_cooldown = bool(local_cooldown) and safe == 'rate_limited'
        super().__init__(safe)


@dataclass(frozen=True)
class EndpointPolicy:
    """Exact hosts, strict full-path templates and credential host allowlist."""
    hosts: frozenset
    path_patterns: tuple
    credential_hosts: frozenset = frozenset()

    def validate_destination(self, host, path):
        if type(host) is not str or host not in self.hosts:
            raise CoverHttpError('invalid_request')
        if type(path) is not str or not path.startswith('/') or len(path) > 512:
            raise CoverHttpError('invalid_request')
        if any(ch.isspace() or ord(ch) < 0x20 or ord(ch) == 0x7f for ch in path):
            raise CoverHttpError('invalid_request')
        if any(tok in path for tok in ('\\', '?', '#', '%', '//')):
            raise CoverHttpError('invalid_request')
        if any(seg in ('.', '..') for seg in path.split('/')[1:]):
            raise CoverHttpError('invalid_request')
        if not any(pattern.fullmatch(path) for pattern in self.path_patterns):
            raise CoverHttpError('invalid_request')


@dataclass(frozen=True)
class HttpResponse:
    status: int
    headers: tuple
    body: bytes
    content_type: str = ''

    def header(self, name, default=None):
        lowered = name.lower()
        for key, value in self.headers:
            if key == lowered:
                return value
        return default

    def header_values(self, name):
        lowered = name.lower()
        return [value for key, value in self.headers if key == lowered]


class _DeadlineSocket:
    """Clamps connect/read timeouts to one absolute deadline and tracks close."""

    def __init__(self, raw, deadline):
        self.raw = raw
        self._deadline = deadline
        self._timeout = None
        self._closed = threading.Event()

    def check_open(self):
        if self._closed.is_set():
            raise CoverHttpError('transport')

    def remaining(self):
        remaining = self._deadline - time.monotonic()
        if remaining <= 0:
            raise CoverHttpError('timeout')
        return remaining

    def clamp_timeout(self):
        self.check_open()
        remaining = self.remaining()
        self.raw.settimeout(remaining if self._timeout is None else min(self._timeout, remaining))

    def settimeout(self, value):
        self._timeout = value
        if self.raw is not None:
            self.clamp_timeout()

    def connect(self, address):
        self.clamp_timeout()
        self.raw.connect(address)
        self.check_open()

    def sendall(self, data):
        self.clamp_timeout()
        result = self.raw.sendall(data)
        if time.monotonic() > self._deadline:
            raise CoverHttpError('timeout')
        return result

    def recv(self, size):
        self.clamp_timeout()
        chunk = self.raw.recv(size)
        if time.monotonic() > self._deadline:
            raise CoverHttpError('timeout')
        return chunk

    def getpeername(self):
        return self.raw.getpeername()

    def gettimeout(self):
        return self._timeout

    def getsockopt(self, *args):
        return self.raw.getsockopt(*args)

    def close(self):
        self._closed.set()
        try:
            self.raw.close()
        except Exception:
            pass

    def shutdown(self, how):
        try:
            self.raw.shutdown(how)
        except Exception:
            pass


def _default_socket_factory(version):
    return socket.socket(socket.AF_INET6 if version == 6 else socket.AF_INET, socket.SOCK_STREAM)


def _default_tls_context():
    context = ssl.create_default_context()
    context.minimum_version = ssl.TLSVersion.TLSv1_2
    context.check_hostname = True
    context.verify_mode = ssl.CERT_REQUIRED
    return context


def _default_resolver(host, port):
    infos = socket.getaddrinfo(host, port, type=socket.SOCK_STREAM)
    result = []
    for info in infos:
        address = info[4][0]
        if isinstance(address, str) and address not in result:
            result.append(address)
    if not result:
        raise SecurityError('ssrf')
    return result


def _stable_rule_id(host, path):
    return str(uuid.uuid5(uuid.NAMESPACE_URL, f'graphstead-cover:{host}:{path}'))


class CoverHttpClient:
    """Bounded, cooldown-aware outbound cover client. Never reads proxy env."""

    trust_env = False

    def __init__(self, *,
                 resolver=None,
                 socket_factory=None,
                 tls_context_factory=None,
                 clock=time.monotonic,
                 max_global=MAX_INFLIGHT_GLOBAL,
                 max_per_user=MAX_INFLIGHT_PER_USER):
        self._resolver = resolver or _default_resolver
        self._socket_factory = socket_factory or _default_socket_factory
        self._tls_context_factory = tls_context_factory or _default_tls_context
        self._clock = clock
        self._global_sem = threading.BoundedSemaphore(int(max_global))
        self._per_user_limit = int(max_per_user)
        self._user_sems = {}
        self._user_lock = threading.Lock()
        self._resolve_sem = threading.BoundedSemaphore(4)
        self._cooldown = {}
        self._cooldown_lock = threading.Lock()

    def now(self):
        return self._clock()

    # ---- rate/cooldown/concurrency -------------------------------------
    def cooldown_remaining(self, provider):
        with self._cooldown_lock:
            until = self._cooldown.get(provider, 0.0)
        remaining = until - self._clock()
        return max(0.0, remaining)

    def is_cooling_down(self, provider):
        return self.cooldown_remaining(provider) > 0

    def note_rate_limit(self, provider, retry_after=None, *, default=60):
        seconds = retry_after if isinstance(retry_after, int) and 1 <= retry_after <= 3600 else default
        with self._cooldown_lock:
            current = self._cooldown.get(provider, 0.0)
            until = self._clock() + seconds
            self._cooldown[provider] = max(current, until)
        return seconds

    def _acquire(self, user_key):
        if not self._global_sem.acquire(blocking=False):
            raise CoverHttpError('busy')
        with self._user_lock:
            sem = self._user_sems.get(user_key)
            if sem is None:
                sem = threading.BoundedSemaphore(self._per_user_limit)
                self._user_sems[user_key] = sem
        if not sem.acquire(blocking=False):
            self._global_sem.release()
            raise CoverHttpError('busy')
        return sem

    def _release(self, user_key, sem):
        sem.release()
        self._global_sem.release()

    # ---- DNS ------------------------------------------------------------
    def _resolve_bounded(self, host, port, deadline, timed_out):
        if not self._resolve_sem.acquire(blocking=False):
            raise CoverHttpError('busy')
        holder = []

        def worker():
            try:
                holder.append(('ok', self._resolver(host, port)))
            except BaseException as exc:  # captured; never leaks to caller
                holder.append(('error', exc))
            finally:
                self._resolve_sem.release()

        thread = threading.Thread(target=worker, name='graphstead-cover-dns', daemon=True)
        thread.start()
        remaining = deadline - self._clock()
        if remaining <= 0:
            timed_out[0] = True
            raise CoverHttpError('timeout')
        thread.join(remaining)
        if thread.is_alive() or not holder:
            timed_out[0] = True
            raise CoverHttpError('timeout')
        status, value = holder[0]
        if status != 'ok':
            if isinstance(value, SecurityError):
                raise value
            raise SecurityError('ssrf')
        return value

    # ---- request --------------------------------------------------------
    def request(self, *, provider, host, path, params, policy, kind='metadata',
                user_key='anonymous', credential=None, credential_scheme=None,
                user_agent=None):
        try:
            return self._request(
                provider=provider, host=host, path=path, params=params, policy=policy,
                kind=kind, user_key=user_key, credential=credential,
                credential_scheme=credential_scheme, user_agent=user_agent,
            )
        except CoverHttpError:
            raise
        except SecurityError as error:
            code = 'ssrf' if error.code in ('ssrf', 'allowlist') else 'transport'
            raise CoverHttpError(code) from None
        except BaseException:
            raise

    def _request(self, *, provider, host, path, params, policy, kind, user_key,
                 credential, credential_scheme, user_agent):
        if type(kind) is not str or kind not in TOTAL_DEADLINES:
            raise CoverHttpError('invalid_request')
        if type(provider) is not str or not re.fullmatch(r'[a-z]{1,20}', provider):
            raise CoverHttpError('invalid_request')
        if type(user_key) is not str or not user_key or len(user_key) > 128:
            raise CoverHttpError('invalid_request')
        if type(policy) is not EndpointPolicy:
            raise CoverHttpError('invalid_request')
        policy.validate_destination(host, path)

        remaining = self.cooldown_remaining(provider)
        if remaining > 0:
            raise CoverHttpError(
                'rate_limited', retry_after=max(1, min(3600, math.ceil(remaining))),
                local_cooldown=True,
            )

        # App-owned query parameters: validated string pairs only.
        if params is None:
            pairs = []
        elif isinstance(params, (list, tuple)):
            pairs = []
            for item in params:
                if not isinstance(item, (list, tuple)) or len(item) != 2:
                    raise CoverHttpError('invalid_request')
                key, value = item
                if type(key) is not str or type(value) is not str:
                    raise CoverHttpError('invalid_request')
                if not re.fullmatch(r'[a-z0-9_]{1,32}', key):
                    raise CoverHttpError('invalid_request')
                if any(ord(ch) < 0x20 or ord(ch) == 0x7f for ch in value):
                    raise CoverHttpError('invalid_request')
                if len(value) > 512:
                    raise CoverHttpError('invalid_request')
                pairs.append((key, value))
        else:
            raise CoverHttpError('invalid_request')
        query = urlencode(pairs, doseq=False, quote_via=quote, safe='')
        if len(query) > 2048:
            raise CoverHttpError('invalid_request')

        if credential is not None:
            if host not in policy.credential_hosts or credential_scheme not in ('bearer', 'client-id'):
                raise CoverHttpError('invalid_request')
            if type(credential) is not str or not credential or len(credential) > 512:
                raise CoverHttpError('invalid_request')
            if any(ord(ch) < 0x21 or ord(ch) > 0x7e for ch in credential):
                raise CoverHttpError('invalid_request')
        if user_agent is not None:
            if type(user_agent) is not str or not user_agent or len(user_agent) > 128:
                raise CoverHttpError('invalid_request')
            if any(ord(ch) < 0x20 or ord(ch) > 0x7e for ch in user_agent):
                raise CoverHttpError('invalid_request')

        sem = self._acquire(user_key)
        raw = None
        tls_raw = None
        deadline = self._clock() + TOTAL_DEADLINES[kind]
        max_body = MAX_BYTES_BY_KIND[kind]
        try:
            canonical_url = f'https://{host}{path}'
            rule = EndpointRule(
                approval_id=_stable_rule_id(host, path),
                host=host,
                port=443,
                scheme='https',
                allowed_paths=frozenset({path}),
                approved_private_ips=frozenset(),
                require_tls=True,
            )
            allowlist = EndpointAllowlist([rule], trust_env=False)
            timed_out = [False]

            def resolver(host_arg, port_arg):
                return self._resolve_bounded(host_arg, port_arg, deadline, timed_out)

            try:
                validated = allowlist.validate_url(
                    canonical_url, approval_id=rule.approval_id, resolver=resolver,
                )
            except SecurityError:
                if timed_out[0]:
                    raise CoverHttpError('timeout') from None
                raise
            if timed_out[0] or self._clock() >= deadline:
                raise CoverHttpError('timeout')
            if not validated.resolved_ips:
                raise CoverHttpError('ssrf')
            pinned_ip = validated.resolved_ips[0]
            version = ipaddress.ip_address(pinned_ip).version
            if self._clock() >= deadline:
                raise CoverHttpError('timeout')
            try:
                raw = self._socket_factory(version)
            except Exception:
                raise CoverHttpError('transport') from None
            if raw is None:
                raise CoverHttpError('transport')
            connect_deadline = min(deadline, self._clock() + CONNECT_TIMEOUT)
            raw_wrapper = _DeadlineSocket(raw, connect_deadline)
            raw_wrapper.settimeout(CONNECT_TIMEOUT)
            try:
                raw_wrapper.connect((pinned_ip, 443))
            except CoverHttpError:
                raise
            except (socket.timeout, TimeoutError):
                raise CoverHttpError('timeout') from None
            except Exception:
                raise CoverHttpError('transport') from None
            # Peer must be the exact numeric IP we validated and connected to.
            try:
                peer = raw_wrapper.getpeername()
                peer_ip = validate_resolved_ip(str(peer[0]))
            except Exception:
                raise CoverHttpError('ssrf') from None
            if peer_ip != pinned_ip or peer_ip not in validated.resolved_ips:
                raise CoverHttpError('ssrf')
            if self._clock() >= deadline:
                raise CoverHttpError('timeout')

            try:
                context = self._tls_context_factory()
            except Exception:
                raise CoverHttpError('transport') from None
            if context is None:
                raise CoverHttpError('transport')
            if (getattr(context, 'check_hostname', None) is not True
                    or getattr(context, 'verify_mode', None) != ssl.CERT_REQUIRED):
                raise CoverHttpError('transport')
            minimum = getattr(context, 'minimum_version', None)
            try:
                if minimum is None or int(minimum) < int(ssl.TLSVersion.TLSv1_2):
                    raise CoverHttpError('transport')
            except (TypeError, ValueError):
                raise CoverHttpError('transport') from None
            try:
                tls_raw = context.wrap_socket(
                    raw, server_hostname=host, do_handshake_on_connect=False,
                )
            except TypeError:
                tls_raw = context.wrap_socket(raw, server_hostname=host)
            except Exception:
                raise CoverHttpError('transport') from None
            if tls_raw is None:
                raise CoverHttpError('transport')
            tls_wrapper = _DeadlineSocket(tls_raw, deadline)
            tls_wrapper.settimeout(READ_TIMEOUT)
            try:
                tls_wrapper.check_open()
                handshake = getattr(tls_raw, 'do_handshake', None)
                if callable(handshake):
                    handshake()
            except CoverHttpError:
                raise
            except (socket.timeout, TimeoutError):
                raise CoverHttpError('timeout') from None
            except Exception:
                raise CoverHttpError('transport') from None

            target = validated.path + (('?' + query) if query else '')
            if len(target) > 2048:
                raise CoverHttpError('invalid_request')
            lines = [
                f'GET {target} HTTP/1.1',
                f'Host: {host}',
                'Connection: close',
                'Accept-Encoding: identity',
            ]
            if credential is not None:
                if credential_scheme == 'bearer':
                    lines.append(f'Authorization: Bearer {credential}')
                else:
                    lines.append(f'Authorization: Client-ID {credential}')
            if user_agent is not None:
                lines.append(f'User-Agent: {user_agent}')
            request_bytes = ('\r\n'.join(lines) + '\r\n\r\n').encode('ascii')
            try:
                tls_wrapper.sendall(request_bytes)
            except CoverHttpError:
                raise
            except (socket.timeout, TimeoutError):
                raise CoverHttpError('timeout') from None
            except Exception:
                raise CoverHttpError('transport') from None

            try:
                return self._read_response(tls_wrapper, deadline, max_body)
            except CoverHttpError as error:
                if error.code == 'rate_limited':
                    retry = self.note_rate_limit(provider, error.retry_after)
                    raise CoverHttpError('rate_limited', retry_after=retry) from None
                raise
        finally:
            if tls_raw is not None:
                try:
                    tls_raw.close()
                except Exception:
                    pass
            if raw is not None and raw is not tls_raw:
                try:
                    raw.close()
                except Exception:
                    pass
            self._release(user_key, sem)

    def _read_response(self, sock, deadline, max_body):
        buffer = bytearray()
        header_end = -1
        while header_end < 0:
            if len(buffer) > MAX_HEADER_BYTES:
                raise CoverHttpError('invalid_upstream')
            try:
                chunk = sock.recv(4096)
            except CoverHttpError:
                raise
            except (socket.timeout, TimeoutError):
                raise CoverHttpError('timeout') from None
            except Exception:
                raise CoverHttpError('transport') from None
            if not chunk:
                raise CoverHttpError('invalid_upstream')
            if not isinstance(chunk, (bytes, bytearray)):
                raise CoverHttpError('invalid_upstream')
            buffer.extend(chunk)
            header_end = buffer.find(b'\r\n\r\n')
            if header_end < 0 and len(buffer) > MAX_HEADER_BYTES:
                raise CoverHttpError('invalid_upstream')
        try:
            head_text = bytes(buffer[:header_end]).decode('iso-8859-1')
        except UnicodeDecodeError:
            raise CoverHttpError('invalid_upstream') from None
        body_buffer = bytearray(buffer[header_end + 4:])
        lines = head_text.split('\r\n')
        if not lines:
            raise CoverHttpError('invalid_upstream')
        parts = lines[0].split(' ', 2)
        if (len(parts) < 2 or not parts[0].startswith('HTTP/1.') or not parts[1].isdigit()):
            raise CoverHttpError('invalid_upstream')
        status = int(parts[1])
        if not 100 <= status <= 599:
            raise CoverHttpError('invalid_upstream')
        headers = []
        header_map = {}
        for line in lines[1:]:
            if not line or ':' not in line:
                raise CoverHttpError('invalid_upstream')
            name, value = line.split(':', 1)
            if not name or any(ord(ch) < 0x20 or ord(ch) >= 0x7f for ch in name):
                raise CoverHttpError('invalid_upstream')
            lowered = name.lower()
            if lowered in header_map:
                raise CoverHttpError('invalid_upstream')
            stripped = value.strip()
            if any(ord(ch) < 0x20 and ch != '\t' for ch in stripped):
                raise CoverHttpError('invalid_upstream')
            header_map[lowered] = stripped
            headers.append((lowered, stripped))
        try:
            reject_redirect(status, header_map)
        except SecurityError:
            raise CoverHttpError('redirect') from None
        if status == 429:
            retry = None
            raw_retry = header_map.get('retry-after')
            if raw_retry and raw_retry.isdigit():
                value = int(raw_retry)
                if 1 <= value <= 3600:
                    retry = value
            raise CoverHttpError('rate_limited', retry_after=retry)
        if status != 200:
            raise CoverHttpError('invalid_upstream')

        encoding = header_map.get('content-encoding')
        if encoding is not None and encoding.strip().lower() != 'identity':
            raise CoverHttpError('invalid_upstream')
        lengths = [v for k, v in headers if k == 'content-length']
        transfer = header_map.get('transfer-encoding')
        if lengths and transfer is not None:
            raise CoverHttpError('invalid_upstream')
        if len(lengths) > 1:
            raise CoverHttpError('invalid_upstream')
        if transfer is not None and transfer.strip().lower() != 'chunked':
            raise CoverHttpError('invalid_upstream')

        def recv_more():
            try:
                chunk = sock.recv(4096)
            except CoverHttpError:
                raise
            except (socket.timeout, TimeoutError):
                raise CoverHttpError('timeout') from None
            except Exception:
                raise CoverHttpError('transport') from None
            if not isinstance(chunk, (bytes, bytearray)):
                raise CoverHttpError('invalid_upstream')
            return bytes(chunk)

        if lengths:
            declared_text = lengths[0]
            if not declared_text.isdigit():
                raise CoverHttpError('invalid_upstream')
            declared = int(declared_text)
            if declared > max_body:
                raise CoverHttpError('invalid_upstream')
            if len(body_buffer) > declared:
                raise CoverHttpError('invalid_upstream')
            while len(body_buffer) < declared:
                chunk = recv_more()
                if not chunk:
                    raise CoverHttpError('invalid_upstream')
                body_buffer.extend(chunk)
                if len(body_buffer) > declared:
                    raise CoverHttpError('invalid_upstream')
            body = bytes(body_buffer[:declared])
        elif transfer is not None:
            body = self._read_chunked(body_buffer, recv_more, max_body)
        else:
            body = bytearray(body_buffer)
            if len(body) > max_body:
                raise CoverHttpError('invalid_upstream')
            while True:
                chunk = recv_more()
                if not chunk:
                    break
                body.extend(chunk)
                if len(body) > max_body:
                    raise CoverHttpError('invalid_upstream')
            body = bytes(body)
        if self._clock() > deadline:
            raise CoverHttpError('timeout')
        return HttpResponse(
            status=status,
            headers=tuple(headers),
            body=body,
            content_type=header_map.get('content-type', ''),
        )

    def _read_chunked(self, initial, recv_more, max_body):
        buffer = bytearray(initial)
        body = bytearray()
        while True:
            while b'\r\n' not in buffer:
                if len(buffer) > 64:
                    raise CoverHttpError('invalid_upstream')
                chunk = recv_more()
                if not chunk:
                    raise CoverHttpError('invalid_upstream')
                buffer.extend(chunk)
            idx = buffer.find(b'\r\n')
            line = bytes(buffer[:idx])
            del buffer[:idx + 2]
            if not line or len(line) > 16:
                raise CoverHttpError('invalid_upstream')
            try:
                size = int(line, 16)
            except ValueError:
                raise CoverHttpError('invalid_upstream') from None
            if size < 0:
                raise CoverHttpError('invalid_upstream')
            if size == 0:
                # Trailer section ends with CRLF; strictly bounded.
                trailer_bytes = 0
                while True:
                    while b'\r\n' not in buffer:
                        trailer_bytes += len(buffer)
                        if trailer_bytes > MAX_HEADER_BYTES:
                            raise CoverHttpError('invalid_upstream')
                        chunk = recv_more()
                        if not chunk:
                            raise CoverHttpError('invalid_upstream')
                        buffer.extend(chunk)
                    idx = buffer.find(b'\r\n')
                    trailer = bytes(buffer[:idx])
                    del buffer[:idx + 2]
                    trailer_bytes += len(trailer) + 2
                    if trailer_bytes > MAX_HEADER_BYTES:
                        raise CoverHttpError('invalid_upstream')
                    if trailer == b'':
                        break
                if buffer:
                    raise CoverHttpError('invalid_upstream')
                return bytes(body)
            if len(body) + size > max_body:
                raise CoverHttpError('invalid_upstream')
            while len(buffer) < size + 2:
                chunk = recv_more()
                if not chunk:
                    raise CoverHttpError('invalid_upstream')
                buffer.extend(chunk)
            if bytes(buffer[size:size + 2]) != b'\r\n':
                raise CoverHttpError('invalid_upstream')
            body.extend(buffer[:size])
            del buffer[:size + 2]
