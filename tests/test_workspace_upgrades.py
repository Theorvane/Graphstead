"""Exercise the two historical meanings of migration 12 on isolated PostgreSQL."""
from unittest.mock import patch

from app import artifact_migration
from app.migrations import migrate
from test_knowledge_sql import _KnowledgeDatabaseFixture


class WorkspaceUpgrades(_KnowledgeDatabaseFixture):
    def test_dev_artifacts_without_note_appearance(self):
        with self.db() as c:
            c.execute('ALTER TABLE notes DROP COLUMN icon, DROP COLUMN cover')
            c.execute('DELETE FROM schema_migrations WHERE version=18')
            c.execute("""INSERT INTO artifact_identifiers
                         SELECT workspace_id, id, 1 FROM notes WHERE id=%s""", (self.nid,))
            migrate(c)
            migrate(c)
            row = c.execute("""SELECT n.icon,n.cover,a.last_version FROM notes n
                               JOIN artifact_identifiers a ON a.artifact_id=n.id WHERE n.id=%s""",
                            (self.nid,)).fetchone()
            self.assertEqual(row, dict(icon='', cover='', last_version=1))


class PreviewUpgrades(_KnowledgeDatabaseFixture):
    def setUp(self):
        # Preview databases recorded 12 without installing the artifact schema.
        with patch.object(artifact_migration, 'migrate'):
            super().setUp()

    def test_preview_with_existing_appearance(self):
        with self.db() as c:
            c.execute('DELETE FROM schema_migrations WHERE version=18')
            c.execute("UPDATE notes SET icon='book',cover='blue' WHERE id=%s", (self.nid,))
            migrate(c)
            migrate(c)
            row = c.execute('SELECT icon,cover FROM notes WHERE id=%s', (self.nid,)).fetchone()
            self.assertEqual(row, dict(icon='book', cover='blue'))
            self.assertEqual(c.execute('SELECT count(*) AS n FROM artifact_versions').fetchone()['n'], 0)
            self.assertEqual(c.execute('SELECT count(*) AS n FROM schema_migrations WHERE version IN (12,18)').fetchone()['n'], 2)
