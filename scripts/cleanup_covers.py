#!/usr/bin/env python3
"""Safe maintenance for private cover assets.

Marks expired stages and long-unreferenced attached assets deleting under the
same row locks used by attachment, rechecks every physical reference, then
deletes only the derived immutable keys outside database locks.  Never lists
buckets, never looks at request payloads, never touches live containers.
"""
import argparse
import json
import os
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from app import cover_store
from app.infra import cover_storage
from app.infra.storage import db
from app.workspace_migration import POLICY_LOCK


def run_cleanup(*, dry_run=False, limit=100, db_factory=None, client_factory=None):
    db_factory = db_factory or db
    client_factory = client_factory or cover_storage.make_client
    summary = {'claimed': 0, 'objects_deleted': 0, 'rows_removed': 0, 'retry': 0, 'dry_run': bool(dry_run)}
    claimed = []
    with db_factory() as c:
        c.execute('SELECT pg_advisory_xact_lock(%s)', (POLICY_LOCK,))
        claimed = cover_store.claim_deletions(c, limit=limit)
        if dry_run:
            c.rollback()
        else:
            c.commit()
    if dry_run:
        summary['claimed'] = len(claimed)
        return summary
    summary['claimed'] = len(claimed)
    if not claimed:
        # Retry any rows that were already deleting from a previous failed pass.
        with db_factory() as c:
            claimed = cover_store.deleting_assets(c, limit=limit)
    if not claimed:
        return summary
    client = None
    for row in claimed:
        try:
            if client is None:
                client = client_factory()
            wid = str(row['workspace_id'])
            asset_hex = cover_store.asset_hex_for_id(row['id'])
            ok = True
            for size in ('banner', 'card'):
                try:
                    deleted = cover_storage.delete_cover(client, wid, asset_hex, size)
                    if deleted:
                        summary['objects_deleted'] += 1
                except cover_storage.CoverStorageError:
                    ok = False
                except Exception:
                    ok = False
            if ok:
                with db_factory() as c:
                    c.execute('SELECT pg_advisory_xact_lock(%s)', (POLICY_LOCK,))
                    if cover_store.remove_deleted_row(c, row['id']):
                        summary['rows_removed'] += 1
                    c.commit()
            else:
                summary['retry'] += 1
        except Exception:
            summary['retry'] += 1
    return summary


def main(argv=None):
    parser = argparse.ArgumentParser(description='Clean expired/unreferenced private cover assets')
    parser.add_argument('--dry-run', action='store_true', help='report candidates without changing anything')
    parser.add_argument('--limit', type=int, default=100, help='bounded rows per pass (1-500)')
    args = parser.parse_args(argv)
    limit = max(1, min(500, args.limit))
    summary = run_cleanup(dry_run=args.dry_run, limit=limit)
    print(json.dumps(summary, sort_keys=True))
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
