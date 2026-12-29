"""Per-user awareness opt-out preference API (migration 35).

Owner policy (issue #46, item 1814 e24282): display name and cursor are visible
only to editors on the same document; the per-user preference defaults ON
(opt_out=false) and opting out immediately purges active presence across tabs.

Deployment gate stays default-OFF: live awareness frames are not enabled in
collaboration_transport.py and no WSS integration is wired here. Persisting a
preference never activates live cursor sync.
"""
from __future__ import annotations

import json

from fastapi import Depends, HTTPException, Request

from .collaboration_awareness import AwarenessActor
from .infra.storage import db
from .workspace_api import mutation

SCOPE = 'editors_only'
DEPLOYMENT_ENABLED = False
# Single-tenant deployment key used to purge the user's ephemeral presence.
AWARENESS_TENANT_ID = 'graphstead'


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
            'deployment_enabled': DEPLOYMENT_ENABLED,
            'scope': SCOPE,
        }

    @app.put('/api/settings/awareness')
    async def update_awareness_settings(request: Request, row=Depends(write_guard)):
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
        if registry is not None:
            actor = AwarenessActor(
                tenant_id=AWARENESS_TENANT_ID,
                workspace_id='00000000-0000-4000-8000-000000000000',
                note_id='00000000-0000-4000-8000-000000000000',
                epoch='00000000-0000-4000-8000-000000000000',
                user_id=scope.principal.user_id,
                session_id='awareness-settings',
                connection_id='awareness-settings',
            )
            if opt_out:
                registry.opt_out(actor)
            else:
                # Clear any cached opt-out preference so the default-ON state
                # applies again; later publishes remain gated by live document
                # authorization and the deployment flag inside the registry.
                with registry._lock:
                    registry._consents.pop(actor.preference_key, None)
        return {
            'opt_out': opt_out,
            'deployment_enabled': DEPLOYMENT_ENABLED,
            'scope': SCOPE,
        }
