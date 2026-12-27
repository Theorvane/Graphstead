"""Adoption is deferred pending a separately approved sharing/ACL design."""
from fastapi import HTTPException


def preview(body, scope):
    # No database, source read, token issuance or canonical writer is reachable.
    raise HTTPException(404, "Adoption unavailable")


def confirm(body, scope):
    # Includes previously issued/consumed intents: never apply or replay them.
    raise HTTPException(404, "Adoption unavailable")
