"""Per-user awareness opt-out preference API (migration 35).

Owner policy (issue #46, item 1814 e24282): display name and cursor are visible
only to editors on the same document; the per-user preference defaults ON
(opt_out=false) and opting out immediately purges active presence across tabs.

Deployment gate stays default-OFF: live awareness requires the literal
environment value ``AWARENESS_ENABLED=1``. Missing, empty, or any other value
keeps live awareness disabled. Persisting a preference never activates live
cursor sync.
"""
from __future__ import annotations

import json
import os
import threading

from fastapi import Depends, HTTPException, Request

from .collaboration_awareness import AwarenessActor, AwarenessPreference
from .infra.storage import db
from .workspace_api import mutation

SCOPE = 'editors_only'
# Single-tenant deployment key used to purge the user's ephemeral presence.
AWARENESS_TENANT_ID = 'graphstead'
# Serializes process-local registry reconciliation after DB commits.
_RECONCILE_LOCK = threading.Lock()


def deployment_enabled() -> bool:
    """Default-OFF deployment gate: only the literal string ``"1"`` enables."""
    return os.getenv('AWARENESS_ENABLED') == '1'


def register_awareness_api(app, current, write_guard, *, registry=None):
    @app.get('/api/settings/awareness')
    def get_awareness_settings(row=Depends(current)):
        scope = row['scope']
        with db() as c:
            scope.authenticate(c)
            record = c.execute(
                'SELECT opt_out FROM user_awareness_preferences WHERE user_id=%s',
                (scope.principal.user_id,),
            ).fetchone()
        return {
            'opt_out': bool(record['opt_out']) if record else False,
            'deployment_enabled': deployment_enabled(),
            'scope': SCOPE,
        }

    async def read_awareness_update(request: Request):
        raw = await request.body()
        try:
            body = json.loads(raw.decode('utf-8'))
        except (UnicodeDecodeError, ValueError):
            raise HTTPException(400, 'Invalid awareness settings request') from None
        if (
            not isinstance(body, dict)
            or set(body) != {'opt_out'}
            or type(body['opt_out']) is not bool
        ):
            raise HTTPException(400, 'Invalid awareness settings request')
        return body

    @app.put('/api/settings/awareness')
    def update_awareness_settings(
        row=Depends(write_guard),
        body: dict = Depends(read_awareness_update),
    ):
        opt_out = body['opt_out']
        scope = row['scope']
        # POLICY_LOCK stays strictly SQL-only: registry reconciliation runs after
        # the transaction and lock are released.
        with mutation(scope, False) as c:
            c.execute(
                '''INSERT INTO user_awareness_preferences(user_id,opt_out,updated_at)
                   VALUES(%s,%s,now())
                   ON CONFLICT(user_id) DO UPDATE SET
                     opt_out=excluded.opt_out,
                     updated_at=now()''',
                (scope.principal.user_id, opt_out),
            )
        persisted_opt_out = opt_out
        if registry is not None:
            # Reconcile in commit order independently of request finish order:
            # a single process lock plus a fresh read of the latest committed
            # preference prevents stale overlapping PUTs from regressing the
            # in-memory registry.
            with _RECONCILE_LOCK:
                with db() as c:
                    latest = c.execute(
                        'SELECT opt_out FROM user_awareness_preferences WHERE user_id=%s',
                        (scope.principal.user_id,),
                    ).fetchone()
                persisted_opt_out = bool(latest['opt_out']) if latest else opt_out
                actor = AwarenessActor(
                    tenant_id=AWARENESS_TENANT_ID,
                    workspace_id='00000000-0000-4000-8000-000000000000',
                    note_id='00000000-0000-4000-8000-000000000000',
                    epoch='00000000-0000-4000-8000-000000000000',
                    user_id=scope.principal.user_id,
                    session_id='awareness-settings',
                    connection_id='awareness-settings',
                )
                if persisted_opt_out:
                    registry.opt_out(actor)
                else:
                    # Clear an existing opt-out record while preserving its
                    # chosen display name; already-enabled or absent preferences
                    # are left untouched. Later publishes remain gated by live
                    # document authorization and the deployment flag inside the
                    # registry.
                    with registry._lock:
                        existing = registry._consents.get(actor.preference_key)
                        if existing is not None and existing.opt_out:
                            registry._consents[actor.preference_key] = AwarenessPreference(
                                tenant_id=existing.tenant_id,
                                user_id=existing.user_id,
                                opted_in=True,
                                opt_out=False,
                                display_name=existing.display_name,
                            )
        return {
            'opt_out': persisted_opt_out,
            'deployment_enabled': deployment_enabled(),
            'scope': SCOPE,
        }
