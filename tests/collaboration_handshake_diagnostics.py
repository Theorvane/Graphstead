"""Test-only metadata observer. Never retain headers or frame payloads."""
import asyncio
from datetime import datetime, timezone
import json
import time

CASES = ('origin', 'csrf', 'workspace', 'epoch', 'host', 'missing-origin', 'missing-protocol')
ERRORS = frozenset(('unauthorized', 'epoch_changed', 'storage_unavailable'))


class UnexpectedFrame(AssertionError):
    pass


class HandshakeObservation:
    def __init__(self, case):
        if case not in CASES:
            raise ValueError('unknown diagnostic case')
        self.case = case
        self.events = []
        self.started = time.monotonic()
        self.accepted = False
        self.closed = False
        self.unexpected = False
        self.record('start')

    def record(self, event, **metadata):
        self.events.append({'event': event, 'elapsed_ms': round((time.monotonic() - self.started) * 1000, 3),
                            'utc': datetime.now(timezone.utc).isoformat(), **metadata})

    async def observe_send(self, send, message):
        kind = message['type']
        if kind == 'websocket.accept':
            self.accepted = True
            self.record('accept')
        elif kind == 'websocket.close':
            self.closed = True
            self.record('close', code=message.get('code', 1000))
        elif kind == 'websocket.send':
            # Parse transiently to enforce the negative-case contract. Unknown
            # values never enter the receipt, including exception messages.
            try:
                value = json.loads(message.get('text', ''))
                allowed = (isinstance(value, dict) and set(value) == {'type', 'code'}
                           and value['type'] == 'error' and value['code'] in ERRORS)
            except (ValueError, TypeError):
                allowed = False
            if not allowed:
                self.unexpected = True
                self.record('unexpected-frame')
                raise UnexpectedFrame('negative case emitted unexpected frame')
            self.record('error', code=value['code'])
        else:
            self.unexpected = True
            self.record('unexpected-event')
            raise UnexpectedFrame('unexpected ASGI event')
        await send(message)

    async def run(self, app, scope, receive, send, timeout=1):
        if not 0 < timeout <= 10:
            raise ValueError('diagnostic deadline must be within ten seconds')
        async def observed(message):
            await self.observe_send(send, message)
        try:
            async with asyncio.timeout(timeout):
                await app(scope, receive, observed)
        except TimeoutError:
            self.record('timeout')
            if self.unexpected:
                raise UnexpectedFrame('negative case emitted unexpected frame') from None
            return self.receipt('timeout-inconclusive')
        except Exception:
            self.record('exception')
            raise
        if self.unexpected:
            raise UnexpectedFrame('negative case emitted unexpected frame')
        outcome = ('post-accept-denial' if self.accepted else 'pre-accept-rejection') if self.closed else 'incomplete'
        return self.receipt(outcome)

    def receipt(self, outcome):
        self.record('end')
        return {'case': self.case, 'layer': 'isolated-asgi', 'outcome': outcome, 'events': list(self.events)}
