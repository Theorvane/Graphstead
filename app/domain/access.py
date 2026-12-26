"""Deny-by-default workspace policy, independent of transports and storage.

Membership is necessary. Restrictions intersect down the whole ancestor chain;
children cannot reopen a restricted parent. Owners retain administration access.
An MCP allowlist only narrows the issuing user's live permissions.
"""
from dataclasses import dataclass


@dataclass(frozen=True)
class Principal:
    user_id: str
    workspace_id: str
    token_id: str | None = None


def permits(role, user_id, groups, ancestors, action="read"):
    if role not in {"owner", "editor", "viewer"}:
        return False
    if action not in {"read", "write", "admin"}:
        return False
    if action == "admin":
        return role == "owner"
    if action == "write" and role == "viewer":
        return False
    if role == "owner":
        return True
    subjects = {("user", user_id)} | {("group", group) for group in groups}
    for ancestor in ancestors:
        if ancestor["restricted"] and not subjects.intersection(ancestor["subjects"]):
            return False
    return True
