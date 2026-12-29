"""Typed deferred NDJSON stream for POST /api/agent/run.

This module deliberately has no imports from ``agent_api`` or ``access``;
the route injects the turn factory and the short authorization gate.  All
progress frames are serialized before the gate and sent only after a fresh,
bounded authorization decision closes its database transaction.
"""
from __future__ import annotations

import asyncio
import concurrent.futures
import json
import threading
import time
from typing import Callable

from fastapi import HTTPException
from fastapi.encoders import jsonable_encoder

from . import chat_outbox

CAPABILITY = object()
CAPABILITY_KEY = '_agent_run_stream_capability'
STREAM_KEY = '_agent_run_stream_instance'

NDJSON_MEDIA_TYPE = 'application/x-ndjson'
NDJSON_CONTENT_TYPE = 'application/x-ndjson; charset=utf-8'

STREAM_HEADERS = {
    'Content-Type': NDJSON_CONTENT_TYPE,
    'Cache-Control': 'no-store',
    'X-Accel-Buffering': 'no',
    'Vary': 'Accept',
}

MAX_FRAME_BYTES = 4_096
MAX_RESULT_BYTES = 4_194_304
MAX_RECORDS = 128
MAX_STREAM_BYTES = 4_718_592
# Keep room for a maximum-sized terminal result record.
NONTERMINAL_BYTE_BUDGET = MAX_STREAM_BYTES - MAX_RESULT_BYTES
MIN_END_RESERVE = 256

SEND_TIMEOUT_SECONDS = 5.0
IDLE_RECHECK_SECONDS = 1.0
HEARTBEAT_QUIET_SECONDS = 15.0
GATE_TIMEOUT_SECONDS = 8.0
MAX_LIVE_STEPS = 16

STAGES = frozenset({
    'preparing', 'choosing', 'continuing', 'searching',
    'generating', 'saving', 'recovering',
})

SAFE_HTTP_ERRORS = frozenset({
    (401, 'Login required'),
    (403, 'Workspace membership required'),
    (403, 'Source access revoked'),
    (403, 'Select a page in this workspace'),
    (403, 'Graph seed page is unavailable'),
    (409, 'Source access changed'),
    (409, 'Agent settings changed'),
    (409, 'Agent settings changed. Please retry.'),
    (409, 'Selected reasoning effort is unavailable'),
    (409, 'Selected model is unavailable'),
    (409, 'Select a model first'),
    (409, 'Graph is too large to verify'),
    (409, 'session_busy'),
    (409, 'session_stale'),
    (409, 'turn_id_conflict'),
    (409, 'proposal_stale'),
    (404, 'Session not found'),
    (429, 'Agent busy. Try again later.'),
    (429, 'Model catalog unavailable'),
    (502, 'Model catalog unavailable'),
    (503, 'Model catalog unavailable'),
    (504, 'Model catalog unavailable'),
    (503, 'chat_unavailable'),
    (504, 'Agent timed out'),
    (400, 'Invalid agent request'),
})


class ProgressStopped(BaseException):
    """Raised inside a worker when the stream stopped or was denied."""


def is_ndjson_request(scope) -> bool:
    if scope.get('type') != 'http':
        return False
    if scope.get('method') != 'POST' or scope.get('path') != '/api/agent/run':
        return False
    values = [
        value for key, value in (scope.get('headers') or ())
        if bytes(key).lower() == b'accept'
    ]
    if len(values) != 1:
        return False
    try:
        raw = bytes(values[0]).decode('latin-1').strip().lower()
    except (UnicodeError, ValueError, TypeError):
        return False
    return raw == NDJSON_MEDIA_TYPE


def safe_error(exc: BaseException) -> tuple[int, str]:
    if isinstance(exc, HTTPException):
        status = exc.status_code
        detail = exc.detail
        if isinstance(status, int) and isinstance(detail, str):
            if (status, detail) in SAFE_HTTP_ERRORS:
                return status, detail
            if 400 <= status <= 599:
                return status, 'Request failed'
        return 500, 'Request failed'
    if isinstance(exc, ValueError):
        return 400, 'Invalid agent request'
    if isinstance(exc, TimeoutError):
        return 504, 'Agent timed out'
    return 503, 'chat_unavailable'


def encode_record(event: dict) -> bytes:
    return json.dumps(
        event, ensure_ascii=False, separators=(',', ':'), allow_nan=False
    ).encode('utf-8')


def _copy_snapshot(snapshot: dict) -> dict:
    out = dict(snapshot)
    if out.get('sources') is not None:
        out['sources'] = frozenset(out['sources'])
    if out.get('graph_frozen_ids') is not None:
        out['graph_frozen_ids'] = frozenset(out['graph_frozen_ids'])
    return out


class RunProgress:
    """Request-scoped progress observer shared by one worker and one writer."""

    def __init__(self, loop: asyncio.AbstractEventLoop, gate: Callable):
        self.loop = loop
        self.gate = gate
        self.queue: asyncio.Queue = asyncio.Queue(maxsize=1)
        self._lock = threading.Lock()
        self._stopped = threading.Event()
        self._stopped_async = asyncio.Event()
        self._snapshot = {
            'ready': False,
            'scope': None,
            'sources': frozenset(),
            'anchor_note_id': None,
            'graph_seed_id': None,
            'graph_frozen_ids': None,
            'config_id': None,
            'desktop': False,
            'session_id': None,
        }
        self._next_id = 0
        self._open_id = None
        self._open_tool = None
        self._pair_lock = threading.Lock()

    # -- immutable snapshot -------------------------------------------------
    def snapshot(self) -> dict:
        with self._lock:
            return _copy_snapshot(self._snapshot)

    def update_scope(
        self,
        *,
        scope=None,
        sources=None,
        anchor_note_id=...,
        graph_seed_id=...,
        graph_frozen_ids=...,
        config_id=...,
        desktop=...,
        session_id=...,
        ready=None,
    ):
        with self._lock:
            snap = self._snapshot
            if scope is not None:
                snap['scope'] = scope
            if sources is not None:
                snap['sources'] = frozenset(str(item) for item in sources)
            if anchor_note_id is not ...:
                snap['anchor_note_id'] = anchor_note_id
            if graph_seed_id is not ...:
                snap['graph_seed_id'] = graph_seed_id
            if graph_frozen_ids is not ...:
                snap['graph_frozen_ids'] = (
                    None if graph_frozen_ids is None
                    else frozenset(str(item) for item in graph_frozen_ids)
                )
            if config_id is not ...:
                snap['config_id'] = config_id
            if desktop is not ...:
                snap['desktop'] = bool(desktop)
            if session_id is not ...:
                snap['session_id'] = session_id
            if ready is not None:
                snap['ready'] = bool(ready)

    def add_sources(self, sources):
        if sources is None:
            return
        additions = {str(item) for item in sources}
        if not additions:
            return
        with self._lock:
            self._snapshot['sources'] = frozenset(self._snapshot['sources']) | additions

    # -- stop handling ------------------------------------------------------
    def checkpoint(self) -> None:
        if self._stopped.is_set():
            raise ProgressStopped()

    def signal_stop(self) -> None:
        self._stopped.set()
        try:
            running = asyncio.get_running_loop()
        except RuntimeError:
            running = None
        if running is self.loop:
            self._stopped_async.set()
        else:
            try:
                self.loop.call_soon_threadsafe(self._stopped_async.set)
            except RuntimeError:
                pass

    def stop_publication(self) -> None:
        """Stop further observer output without ending the writer."""
        self._stopped.set()
        try:
            running = asyncio.get_running_loop()
        except RuntimeError:
            running = None
        if running is self.loop:
            self._stopped_async.set()
        else:
            try:
                self.loop.call_soon_threadsafe(self._stopped_async.set)
            except RuntimeError:
                pass

    # -- observer operations ------------------------------------------------
    def status(self, stage: str) -> None:
        self.checkpoint()
        if stage not in STAGES:
            return
        self._publish_sync({'type': 'status', 'stage': stage})

    async def astatus(self, stage: str) -> None:
        self.checkpoint()
        if stage not in STAGES:
            return
        await self._offer(
            {'type': 'status', 'stage': stage}, self.snapshot()
        )

    def start(self, tool: str, label: str) -> int | None:
        self.checkpoint()
        if not isinstance(tool, str) or not isinstance(label, str):
            return None
        if tool == 'reasoning' or tool not in chat_outbox.KNOWN_TOOL_NAMES:
            return None
        clean = chat_outbox.sanitize_steps([{
            'tool': tool,
            'label': label,
            'status': 'running',
            'detail': '',
        }])
        if len(clean) != 1:
            return None
        row = clean[0]
        if (
            row.get('tool') != tool
            or row.get('status') != 'running'
            or row.get('detail') != ''
        ):
            return None
        wire_step = {
            'tool': row['tool'],
            'label': row['label'],
            'kind': row['kind'],
            'status': 'running',
            'detail': '',
        }
        with self._pair_lock:
            if self._open_id is not None or self._next_id >= MAX_LIVE_STEPS:
                return None
            tentative = self._next_id + 1
            self._open_id = tentative
            self._open_tool = tool
        event = {'type': 'step_start', 'id': tentative, 'step': wire_step}
        try:
            ok = self._publish_sync(event)
        except BaseException:
            with self._pair_lock:
                if self._open_id == tentative:
                    self._open_id = None
                    self._open_tool = None
            raise
        if not ok:
            with self._pair_lock:
                if self._open_id == tentative:
                    self._open_id = None
                    self._open_tool = None
            return None
        with self._pair_lock:
            self._next_id = tentative
        return tentative

    def end(self, ident: int | None, row: dict, *, sources=None) -> None:
        if ident is None:
            return
        self.checkpoint()
        with self._pair_lock:
            if self._open_id != ident or not isinstance(row, dict):
                return
            open_tool = self._open_tool
            self._open_id = None
            self._open_tool = None
        tool = row.get('tool')
        if tool != open_tool:
            return
        candidate = {
            'tool': tool,
            'label': row.get('label'),
            'status': row.get('status'),
            'detail': row.get('detail'),
        }
        for key in ('target', 'duration_ms', 'partial'):
            if key in row:
                candidate[key] = row[key]
        clean = chat_outbox.sanitize_steps([candidate])
        if len(clean) != 1:
            return
        clean_row = clean[0]
        if (
            clean_row.get('tool') != open_tool
            or clean_row.get('status') not in ('done', 'error')
        ):
            return
        duration = clean_row.get('duration_ms')
        if type(duration) is not int or not 0 <= duration <= 120_000:
            duration = 0
        wire_step = {
            'tool': clean_row['tool'],
            'label': clean_row['label'],
            'kind': clean_row['kind'],
            'status': clean_row['status'],
            'detail': clean_row['detail'],
            'duration_ms': duration,
        }
        if clean_row.get('target'):
            wire_step['target'] = clean_row['target']
        if clean_row.get('partial') is True:
            wire_step['partial'] = True
        if sources is not None:
            self.add_sources(sources)
        event = {'type': 'step_end', 'id': ident, 'step': wire_step}
        self._publish_sync(event)

    def _publish_sync(self, event: dict) -> bool:
        self.checkpoint()
        try:
            running = asyncio.get_running_loop()
        except RuntimeError:
            running = None
        if running is self.loop:
            raise RuntimeError('Use async publish from the event loop')
        snapshot = self.snapshot()
        future = asyncio.run_coroutine_threadsafe(
            self._offer(event, snapshot), self.loop
        )
        deadline = time.monotonic() + 30.0
        while True:
            if future.done():
                try:
                    return bool(future.result())
                except BaseException:
                    raise ProgressStopped() from None
            if self._stopped.is_set():
                future.cancel()
                raise ProgressStopped()
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                future.cancel()
                raise ProgressStopped()
            try:
                return bool(future.result(timeout=min(0.05, remaining)))
            except concurrent.futures.TimeoutError:
                continue

    async def _wait_task_or_stop(self, coro):
        task = asyncio.ensure_future(coro)
        stop = asyncio.ensure_future(self._stopped_async.wait())
        try:
            done, _pending = await asyncio.wait(
                {task, stop}, return_when=asyncio.FIRST_COMPLETED
            )
            if task in done:
                stop.cancel()
                try:
                    await stop
                except BaseException:
                    pass
                return task.result()
            if stop.result():
                if not task.done():
                    task.cancel()
                try:
                    await task
                except BaseException:
                    pass
                raise ProgressStopped()
            return task.result()
        finally:
            if not stop.done():
                stop.cancel()
            try:
                await stop
            except BaseException:
                pass

    async def _offer(self, event: dict, snapshot: dict) -> bool:
        self.checkpoint()
        ack = self.loop.create_future()

        async def _put():
            await self.queue.put((event, snapshot, ack))

        await self._wait_task_or_stop(_put())
        try:
            result = await self._wait_task_or_stop(_ack_wait(ack))
        except ProgressStopped:
            if not ack.done():
                ack.cancel()
            raise
        if self._stopped.is_set():
            raise ProgressStopped()
        return bool(result)

    async def cancel_pending(self) -> None:
        self._stopped.set()
        self._stopped_async.set()
        while True:
            try:
                _event, _snapshot, ack = self.queue.get_nowait()
            except asyncio.QueueEmpty:
                break
            if not ack.done():
                try:
                    ack.set_result(False)
                except asyncio.InvalidStateError:
                    pass


async def _ack_wait(ack: asyncio.Future):
    return await ack


class AgentRunStream:
    """One deferred, writer-controlled NDJSON response."""

    def __init__(self, *, turn_factory: Callable, gate: Callable):
        self.turn_factory = turn_factory
        self.gate = gate
        self.progress: RunProgress | None = None

    async def _send_raw(self, send, message: dict) -> bool:
        try:
            async with asyncio.timeout(SEND_TIMEOUT_SECONDS):
                await send(message)
            return True
        except TimeoutError:
            return False
        except Exception:
            return False

    async def _gate_check(self, snapshot: dict, final: bool = False):
        try:
            async with asyncio.timeout(GATE_TIMEOUT_SECONDS):
                await asyncio.to_thread(self.gate, snapshot, final)
        except TimeoutError:
            return 503, 'chat_unavailable'
        except HTTPException as exc:
            return safe_error(exc)
        except asyncio.CancelledError:
            raise
        except BaseException as exc:
            return safe_error(exc)
        return None

    async def serve(self, receive, send, start: dict) -> None:
        loop = asyncio.get_running_loop()
        progress = RunProgress(loop, self.gate)
        self.progress = progress
        counters = {'records': 0, 'bytes': 0}
        last_sent = time.monotonic()
        next_check = time.monotonic() + IDLE_RECHECK_SECONDS
        halt: tuple[int, str] | None = None
        transport_failed = False
        disconnected = asyncio.Event()
        producer_done = asyncio.Event()
        producer: asyncio.Task | None = None
        disconnect_task: asyncio.Task | None = None

        if not await self._send_raw(send, start):
            await progress.cancel_pending()
            return

        async def _producer_wrapper():
            try:
                return await self.turn_factory(progress)
            finally:
                producer_done.set()

        async def _disconnect_listener():
            try:
                while True:
                    message = await receive()
                    if message.get('type') == 'http.disconnect':
                        disconnected.set()
                        progress.signal_stop()
                        return
            except asyncio.CancelledError:
                raise
            except Exception:
                return

        async def _send_frame(payload: bytes, *, terminal_frame: bool) -> bool:
            nonlocal last_sent
            message = {
                'type': 'http.response.body',
                'body': payload + b'\n',
                'more_body': not terminal_frame,
            }
            if not await self._send_raw(send, message):
                return False
            last_sent = time.monotonic()
            return True

        async def _emit_error(status: int, detail: str) -> bool:
            status, detail = safe_error(HTTPException(status, detail))
            event = {'type': 'error', 'status': status, 'detail': detail}
            try:
                payload = encode_record(event)
            except Exception:
                payload = encode_record({
                    'type': 'error', 'status': 503, 'detail': 'chat_unavailable'
                })
            if (
                counters['records'] + 1 > MAX_RECORDS
                or counters['bytes'] + len(payload) > MAX_STREAM_BYTES
            ):
                return False
            if not await _send_frame(payload, terminal_frame=True):
                return False
            counters['records'] += 1
            counters['bytes'] += len(payload)
            return True

        async def _process_offer(event: dict, snapshot: dict) -> bool:
            nonlocal halt, transport_failed
            try:
                payload = encode_record(event)
            except Exception:
                return False
            if len(payload) > MAX_FRAME_BYTES:
                return False
            reserve_records = 2 if event.get('type') == 'step_start' else 1
            reserve_bytes = (
                len(payload) + MIN_END_RESERVE
                if event.get('type') == 'step_start'
                else len(payload)
            )
            if counters['records'] + reserve_records > MAX_RECORDS - 1:
                return False
            if counters['bytes'] + reserve_bytes > NONTERMINAL_BYTE_BUDGET:
                return False
            failure = await self._gate_check(snapshot, final=False)
            if failure is not None:
                halt = failure
                progress.signal_stop()
                return False
            if not await _send_frame(payload, terminal_frame=False):
                transport_failed = True
                progress.signal_stop()
                return False
            counters['records'] += 1
            counters['bytes'] += len(payload)
            return True

        async def _next_wait(timeout: float):
            get_task = asyncio.create_task(progress.queue.get())
            done_task = asyncio.create_task(producer_done.wait())
            disc_task = asyncio.create_task(disconnected.wait())
            tasks = {get_task, done_task, disc_task}
            try:
                done, _ = await asyncio.wait(
                    tasks, timeout=timeout, return_when=asyncio.FIRST_COMPLETED
                )
                if not done:
                    return ('idle', None)
                if disc_task in done:
                    return ('disconnect', None)
                if get_task in done:
                    return ('offer', get_task.result())
                return ('producer', None)
            finally:
                for task in tasks:
                    if not task.done():
                        task.cancel()
                for task in tasks:
                    try:
                        await task
                    except BaseException:
                        pass

        async def _release_done(result) -> None:
            nonlocal transport_failed
            try:
                encoded = jsonable_encoder(result)
                payload = encode_record({'type': 'done', 'result': encoded})
            except Exception:
                await progress.cancel_pending()
                await _emit_error(503, 'chat_unavailable')
                return
            if len(payload) > MAX_RESULT_BYTES or counters['records'] + 1 > MAX_RECORDS:
                await progress.cancel_pending()
                await _emit_error(503, 'chat_unavailable')
                return
            if counters['bytes'] + len(payload) > MAX_STREAM_BYTES:
                await progress.cancel_pending()
                await _emit_error(503, 'chat_unavailable')
                return
            failure = await self._gate_check(progress.snapshot(), final=True)
            if failure is not None:
                await progress.cancel_pending()
                await _emit_error(failure[0], failure[1])
                return
            if await _send_frame(payload, terminal_frame=True):
                counters['records'] += 1
                counters['bytes'] += len(payload)
            else:
                transport_failed = True
                progress.signal_stop()

        producer = asyncio.create_task(_producer_wrapper())
        disconnect_task = asyncio.create_task(_disconnect_listener())
        try:
            while (
                not transport_failed
                and halt is None
                and not disconnected.is_set()
                and not producer_done.is_set()
            ):
                now = time.monotonic()
                timeout = max(0.001, min(1.0, next_check - now))
                kind, item = await _next_wait(timeout)
                if disconnected.is_set():
                    break
                if kind == 'offer':
                    event, snapshot, ack = item
                    ok = await _process_offer(event, snapshot)
                    if not ack.done():
                        ack.set_result(ok)
                    continue
                if kind == 'producer':
                    while not progress.queue.empty() and halt is None and not transport_failed:
                        try:
                            event, snapshot, ack = progress.queue.get_nowait()
                        except asyncio.QueueEmpty:
                            break
                        ok = await _process_offer(event, snapshot)
                        if not ack.done():
                            ack.set_result(ok)
                    break
                if kind == 'idle':
                    latest = progress.snapshot()
                    failure = await self._gate_check(latest, final=False)
                    if failure is not None:
                        halt = failure
                        progress.signal_stop()
                        break
                    next_check = time.monotonic() + IDLE_RECHECK_SECONDS
                    if time.monotonic() - last_sent >= HEARTBEAT_QUIET_SECONDS:
                        heartbeat = encode_record({'type': 'heartbeat'})
                        if (
                            counters['records'] + 1 <= MAX_RECORDS - 1
                            and counters['bytes'] + len(heartbeat) <= NONTERMINAL_BYTE_BUDGET
                        ):
                            if await _send_frame(heartbeat, terminal_frame=False):
                                counters['records'] += 1
                                counters['bytes'] += len(heartbeat)
                            else:
                                transport_failed = True
                                progress.signal_stop()
                                break

            if halt is not None and not transport_failed and not disconnected.is_set():
                await progress.cancel_pending()
                if producer is not None and not producer.done():
                    producer.cancel()
                await _emit_error(halt[0], halt[1])
            elif transport_failed or disconnected.is_set():
                progress.signal_stop()
            else:
                # Wait for producer completion and service any remaining offers.
                if not producer_done.is_set():
                    await producer_done.wait()
                while not progress.queue.empty() and halt is None and not transport_failed:
                    try:
                        event, snapshot, ack = progress.queue.get_nowait()
                    except asyncio.QueueEmpty:
                        break
                    ok = await _process_offer(event, snapshot)
                    if not ack.done():
                        ack.set_result(ok)
                if halt is not None and not transport_failed and not disconnected.is_set():
                    await progress.cancel_pending()
                    await _emit_error(halt[0], halt[1])
                elif not transport_failed and not disconnected.is_set():
                    try:
                        result = await producer
                    except asyncio.CancelledError:
                        pass
                    except BaseException as exc:
                        if not isinstance(exc, ProgressStopped):
                            await progress.cancel_pending()
                            status, detail = safe_error(exc)
                            await _emit_error(status, detail)
                        else:
                            await progress.cancel_pending()
                            await _emit_error(503, 'chat_unavailable')
                    else:
                        await _release_done(result)
        finally:
            progress.signal_stop()
            if disconnect_task is not None:
                disconnect_task.cancel()
                try:
                    await disconnect_task
                except BaseException:
                    pass
            await progress.cancel_pending()
            if producer is not None:
                if not producer.done():
                    producer.cancel()
                try:
                    await producer
                except BaseException:
                    pass
