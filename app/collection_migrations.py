"""Historical v16 storage bootstrap and atomic in-place v42 collection migration."""
from .workspace_migration import POLICY_LOCK


def migrate_v16(c):
    """Historical migration 16 DDL, extracted so fresh startup no longer depends on a router."""
    c.execute('SELECT pg_advisory_xact_lock(%s)', (POLICY_LOCK,))
    c.execute("""
      CREATE TABLE IF NOT EXISTS workspace_databases(
        id uuid PRIMARY KEY,
        workspace_id uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
        name text NOT NULL,
        icon text NOT NULL DEFAULT 'i:table',
        description text NOT NULL DEFAULT '',
        properties jsonb NOT NULL DEFAULT '[]'::jsonb,
        default_view text NOT NULL DEFAULT 'table' CHECK(default_view IN ('table','board','gallery','list')),
        created_by uuid REFERENCES app_users(id),
        created timestamptz NOT NULL DEFAULT now(),
        updated timestamptz NOT NULL DEFAULT now()
      );
      CREATE INDEX IF NOT EXISTS workspace_databases_ws_idx ON workspace_databases(workspace_id);

      CREATE TABLE IF NOT EXISTS database_rows(
        id uuid PRIMARY KEY,
        database_id uuid NOT NULL REFERENCES workspace_databases(id) ON DELETE CASCADE,
        workspace_id uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
        note_id uuid REFERENCES notes(id) ON DELETE SET NULL,
        title text NOT NULL,
        icon text NOT NULL DEFAULT '',
        cover text NOT NULL DEFAULT '',
        values jsonb NOT NULL DEFAULT '{}'::jsonb,
        position int NOT NULL DEFAULT 0,
        created timestamptz NOT NULL DEFAULT now(),
        updated timestamptz NOT NULL DEFAULT now()
      );
      CREATE INDEX IF NOT EXISTS database_rows_db_idx ON database_rows(database_id, position, created);
    """)


_SOURCE_VALIDATION = r"""
SELECT pg_advisory_xact_lock(1737001);
DO $mig42$
DECLARE
  source_rels int; target_rels int; act_count int;
  bad_cols int; extra_cols int;
  bad_coll bigint; bad_items bigint; bad_defs_rows bigint; bad_nps bigint;
  bad_item_parents bigint; bad_item_notes bigint; bad_np_notes bigint; dup_links bigint;
  bad_pk int; bad_uq int; bad_fk int; extra_fk int; bad_ck int; bad_idx int; bad_inv_idx int;
  bad_nav int; old_trig int; old_fn int; new_trig int; new_fn int; fence_trig int; fence_fn int;
  notes_unique int;
BEGIN
  SELECT count(*) INTO source_rels
    FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
   WHERE n.nspname=current_schema() AND c.relkind IN ('r','p')
     AND c.relname IN ('workspace_databases','database_rows','workspace_property_definitions','note_properties');
  SELECT count(*) INTO target_rels
    FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
   WHERE n.nspname=current_schema() AND c.relkind IN ('r','p')
     AND c.relname IN ('collections','collection_items','property_definitions');
  IF source_rels <> 4 OR target_rels <> 0 THEN
    RAISE EXCEPTION 'Migration 42 rejected mixed source/target relations: source=%, target=%', source_rels, target_rels;
  END IF;

  IF to_regclass(format('%I.workspace_property_migration_state', current_schema())) IS NULL THEN
    RAISE EXCEPTION 'Migration 42 rejected missing activation state: absent=1';
  END IF;
  SELECT count(*) INTO act_count FROM workspace_property_migration_state;
  IF act_count <> 1 OR NOT EXISTS (SELECT 1 FROM workspace_property_migration_state WHERE id=1) THEN
    RAISE EXCEPTION 'Migration 42 rejected activation state: rows=%', act_count;
  END IF;

  WITH expected(tbl,col,typ,is_not_null,def_expr) AS (VALUES
    ('workspace_databases','id','uuid',true,NULL::text),
    ('workspace_databases','workspace_id','uuid',true,NULL::text),
    ('workspace_databases','name','text',true,NULL::text),
    ('workspace_databases','icon','text',true,$d$'i:table'::text$d$),
    ('workspace_databases','description','text',true,$d$''::text$d$),
    ('workspace_databases','properties','jsonb',true,$d$'[]'::jsonb$d$),
    ('workspace_databases','default_view','text',true,$d$'table'::text$d$),
    ('workspace_databases','created_by','uuid',false,NULL::text),
    ('workspace_databases','created','timestamp with time zone',true,$d$now()$d$),
    ('workspace_databases','updated','timestamp with time zone',true,$d$now()$d$),
    ('workspace_databases','rev','bigint',true,$d$1$d$),
    ('workspace_databases','content_rev','bigint',true,$d$1$d$),
    ('workspace_databases','views','jsonb',true,$d$'[]'::jsonb$d$),
    ('workspace_databases','default_view_id','text',false,NULL::text),
    ('database_rows','id','uuid',true,NULL::text),
    ('database_rows','database_id','uuid',true,NULL::text),
    ('database_rows','workspace_id','uuid',true,NULL::text),
    ('database_rows','note_id','uuid',false,NULL::text),
    ('database_rows','title','text',true,NULL::text),
    ('database_rows','icon','text',true,$d$''::text$d$),
    ('database_rows','cover','text',true,$d$''::text$d$),
    ('database_rows','values','jsonb',true,$d$'{}'::jsonb$d$),
    ('database_rows','position','integer',true,$d$0$d$),
    ('database_rows','created','timestamp with time zone',true,$d$now()$d$),
    ('database_rows','updated','timestamp with time zone',true,$d$now()$d$),
    ('database_rows','rev','bigint',true,$d$1$d$),
    ('workspace_property_definitions','workspace_id','uuid',true,NULL::text),
    ('workspace_property_definitions','id','text',true,NULL::text),
    ('workspace_property_definitions','name','text',true,NULL::text),
    ('workspace_property_definitions','type','text',true,NULL::text),
    ('workspace_property_definitions','options','jsonb',true,$d$'[]'::jsonb$d$),
    ('workspace_property_definitions','rev','bigint',true,$d$1$d$),
    ('workspace_property_definitions','created','timestamp with time zone',true,$d$now()$d$),
    ('workspace_property_definitions','updated','timestamp with time zone',true,$d$now()$d$),
    ('note_properties','workspace_id','uuid',true,NULL::text),
    ('note_properties','note_id','uuid',true,NULL::text),
    ('note_properties','properties','jsonb',true,$d$'{}'::jsonb$d$),
    ('note_properties','rev','bigint',true,$d$1$d$),
    ('note_properties','updated','timestamp with time zone',true,$d$now()$d$)
  ), actual AS (
    SELECT c.relname AS tbl, a.attname AS col, format_type(a.atttypid,a.atttypmod) AS typ,
           a.attnotnull AS is_not_null,
           pg_get_expr(ad.adbin, ad.adrelid) AS def_expr
      FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
      JOIN pg_attribute a ON a.attrelid=c.oid AND a.attnum>0 AND NOT a.attisdropped
      LEFT JOIN pg_attrdef ad ON ad.adrelid=c.oid AND ad.adnum=a.attnum
     WHERE n.nspname=current_schema()
       AND c.relname IN ('workspace_databases','database_rows','workspace_property_definitions','note_properties')
  )
  SELECT
    (SELECT count(*) FROM expected e LEFT JOIN actual a USING (tbl,col)
      WHERE a.col IS NULL OR a.typ<>e.typ OR a.is_not_null<>e.is_not_null
        OR a.def_expr IS DISTINCT FROM e.def_expr),
    (SELECT count(*) FROM actual a LEFT JOIN expected e USING (tbl,col) WHERE e.col IS NULL)
  INTO bad_cols, extra_cols;
  IF bad_cols>0 OR extra_cols>0 THEN
    RAISE EXCEPTION 'Migration 42 rejected source column shape: bad_columns=%, extra_columns=%', bad_cols, extra_cols;
  END IF;

  SELECT count(*) INTO bad_coll FROM workspace_databases d
   WHERE d.rev<=0 OR d.content_rev<=0
      OR jsonb_typeof(d.properties) IS DISTINCT FROM 'array'
      OR jsonb_typeof(d.views) IS DISTINCT FROM 'array'
      OR d.default_view NOT IN ('table','board','gallery','list')
      OR EXISTS (SELECT 1 FROM jsonb_array_elements(CASE WHEN jsonb_typeof(d.properties)='array' THEN d.properties ELSE '[]'::jsonb END) p
                 WHERE jsonb_typeof(p) IS DISTINCT FROM 'object')
      OR EXISTS (SELECT 1 FROM jsonb_array_elements(CASE WHEN jsonb_typeof(d.views)='array' THEN d.views ELSE '[]'::jsonb END) v
                 WHERE jsonb_typeof(v) IS DISTINCT FROM 'object');
  SELECT count(*) INTO bad_items FROM database_rows r
   WHERE r.rev<=0 OR jsonb_typeof(r.values) IS DISTINCT FROM 'object' OR r.title IS NULL;
  SELECT count(*) INTO bad_defs_rows FROM workspace_property_definitions w
   WHERE w.rev<=0 OR jsonb_typeof(w.options) IS DISTINCT FROM 'array';
  SELECT count(*) INTO bad_nps FROM note_properties np
   WHERE np.rev<=0 OR jsonb_typeof(np.properties) IS DISTINCT FROM 'object';
  SELECT count(*) INTO bad_item_parents FROM database_rows r
   WHERE NOT EXISTS (SELECT 1 FROM workspace_databases d WHERE d.id=r.database_id AND d.workspace_id=r.workspace_id);
  SELECT count(*) INTO bad_item_notes FROM database_rows r
   WHERE r.note_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM notes n WHERE n.id=r.note_id AND n.workspace_id=r.workspace_id);
  SELECT count(*) INTO bad_np_notes FROM note_properties np
   WHERE NOT EXISTS (SELECT 1 FROM notes n WHERE n.id=np.note_id AND n.workspace_id=np.workspace_id);
  SELECT count(*) INTO dup_links FROM (
    SELECT 1 FROM database_rows WHERE note_id IS NOT NULL
     GROUP BY database_id, note_id HAVING count(*)>1) x;
  IF bad_coll>0 OR bad_items>0 OR bad_defs_rows>0 OR bad_nps>0 OR bad_item_parents>0
     OR bad_item_notes>0 OR bad_np_notes>0 OR dup_links>0 THEN
    RAISE EXCEPTION 'Migration 42 rejected source data shapes: collections=%, items=%, definitions=%, note_properties=%, orphan_items=%, orphan_notes=%, orphan_note_properties=%, duplicate_links=%',
      bad_coll, bad_items, bad_defs_rows, bad_nps, bad_item_parents, bad_item_notes, bad_np_notes, dup_links;
  END IF;

  SELECT count(*) INTO notes_unique FROM pg_constraint c
   WHERE c.conrelid='notes'::regclass AND c.contype='u' AND c.convalidated
     AND (SELECT array_agg(a.attname::text ORDER BY k.ord)
            FROM unnest(c.conkey) WITH ORDINALITY k(attnum,ord)
            JOIN pg_attribute a ON a.attrelid=c.conrelid AND a.attnum=k.attnum)
         = ARRAY['workspace_id','id'];
  IF notes_unique < 1 THEN
    RAISE EXCEPTION 'Migration 42 rejected missing notes unique key: count=%', notes_unique;
  END IF;

  SELECT count(*) INTO bad_pk FROM (VALUES
    ('workspace_databases','workspace_databases_pkey',ARRAY['id']::text[]),
    ('database_rows','database_rows_pkey',ARRAY['id']::text[]),
    ('workspace_property_definitions','workspace_property_definitions_pkey',ARRAY['workspace_id','id']::text[]),
    ('note_properties','note_properties_pkey',ARRAY['workspace_id','note_id']::text[])
  ) e(tbl, cname, cols)
  WHERE NOT EXISTS (
    SELECT 1 FROM pg_constraint c
     WHERE c.conrelid=e.tbl::regclass AND c.conname=e.cname AND c.contype='p'
       AND (SELECT array_agg(a.attname::text ORDER BY k.ord)
              FROM unnest(c.conkey) WITH ORDINALITY k(attnum,ord)
              JOIN pg_attribute a ON a.attrelid=c.conrelid AND a.attnum=k.attnum) = e.cols);

  SELECT count(*) INTO bad_uq FROM (
    SELECT 1 WHERE NOT EXISTS (
      SELECT 1 FROM pg_constraint c
       WHERE c.conrelid='workspace_databases'::regclass
         AND c.conname='workspace_databases_workspace_id_id_key'
         AND c.contype='u' AND c.convalidated
         AND (SELECT array_agg(a.attname::text ORDER BY k.ord)
                FROM unnest(c.conkey) WITH ORDINALITY k(attnum,ord)
                JOIN pg_attribute a ON a.attrelid=c.conrelid AND a.attnum=k.attnum)
             = ARRAY['workspace_id','id']));

  SELECT count(*) INTO bad_fk FROM (VALUES
    ('workspace_databases','workspace_databases_workspace_id_fkey','workspaces',
     ARRAY['workspace_id']::text[],ARRAY['id']::text[],'a','c'),
    ('workspace_databases','workspace_databases_created_by_fkey','app_users',
     ARRAY['created_by']::text[],ARRAY['id']::text[],'a','a'),
    ('database_rows','database_rows_database_workspace_fkey','workspace_databases',
     ARRAY['workspace_id','database_id']::text[],ARRAY['workspace_id','id']::text[],'a','c'),
    ('database_rows','database_rows_note_workspace_fkey','notes',
     ARRAY['workspace_id','note_id']::text[],ARRAY['workspace_id','id']::text[],'a','c'),
    ('workspace_property_definitions','workspace_property_definitions_workspace_id_fkey','workspaces',
     ARRAY['workspace_id']::text[],ARRAY['id']::text[],'a','c'),
    ('note_properties','note_properties_workspace_id_note_id_fkey','notes',
     ARRAY['workspace_id','note_id']::text[],ARRAY['workspace_id','id']::text[],'a','c'),
    ('note_properties','note_properties_workspace_id_fkey','workspaces',
     ARRAY['workspace_id']::text[],ARRAY['id']::text[],'a','c')
  ) e(tbl, cname, target, cols, targetcols, upd_action, del_action)
  WHERE NOT EXISTS (
    SELECT 1 FROM pg_constraint c
     WHERE c.conrelid=e.tbl::regclass AND c.conname=e.cname AND c.contype='f'
       AND c.convalidated AND NOT c.condeferrable AND c.confmatchtype='s'
       AND c.confupdtype::text=e.upd_action AND c.confdeltype::text=e.del_action
       AND c.confrelid=e.target::regclass
       AND (SELECT array_agg(k.attnum ORDER BY k.ord)
              FROM unnest(c.conkey) WITH ORDINALITY k(attnum,ord))
         = (SELECT array_agg(a.attnum ORDER BY eo.ord)
              FROM unnest(e.cols) WITH ORDINALITY eo(col,ord)
              JOIN pg_attribute a ON a.attrelid=e.tbl::regclass AND a.attname=eo.col)
       AND (SELECT array_agg(k.attnum ORDER BY k.ord)
              FROM unnest(c.confkey) WITH ORDINALITY k(attnum,ord))
         = (SELECT array_agg(a.attnum ORDER BY eo.ord)
              FROM unnest(e.targetcols) WITH ORDINALITY eo(col,ord)
              JOIN pg_attribute a ON a.attrelid=e.target::regclass AND a.attname=eo.col));

  SELECT count(*) INTO extra_fk FROM (
    SELECT 1 FROM pg_constraint c
     WHERE c.contype='f' AND (
       (c.conrelid='database_rows'::regclass AND NOT (
          (c.conname='database_rows_database_workspace_fkey' AND c.confrelid='workspace_databases'::regclass
           AND c.confdeltype='c' AND c.confupdtype='a' AND c.convalidated AND NOT c.condeferrable)
          OR (c.conname='database_rows_note_workspace_fkey' AND c.confrelid='notes'::regclass
              AND c.confdeltype='c' AND c.confupdtype='a' AND c.convalidated AND NOT c.condeferrable)))
       OR (c.conrelid='note_properties'::regclass AND NOT (
          (c.conname='note_properties_workspace_id_note_id_fkey' AND c.confrelid='notes'::regclass
           AND c.confdeltype='c' AND c.confupdtype='a' AND c.convalidated AND NOT c.condeferrable)
          OR (c.conname='note_properties_workspace_id_fkey' AND c.confrelid='workspaces'::regclass
              AND c.confdeltype='c' AND c.convalidated)))
       OR (c.conrelid='workspace_databases'::regclass AND NOT (
          (c.conname='workspace_databases_workspace_id_fkey' AND c.confrelid='workspaces'::regclass
           AND c.confdeltype='c' AND c.convalidated)
          OR (c.conname='workspace_databases_created_by_fkey' AND c.confrelid='app_users'::regclass
              AND c.convalidated)))
       OR (c.conrelid='workspace_property_definitions'::regclass AND NOT (
          (c.conname='workspace_property_definitions_workspace_id_fkey' AND c.confrelid='workspaces'::regclass
           AND c.confdeltype='c' AND c.convalidated)))
     )
    UNION ALL
    SELECT 1 FROM pg_constraint c
     WHERE c.contype='f' AND c.confrelid='notes'::regclass
       AND c.conrelid IN ('database_rows'::regclass,'note_properties'::regclass)
       AND c.conname NOT IN ('database_rows_note_workspace_fkey','note_properties_workspace_id_note_id_fkey')
  ) x;

  SELECT count(*) INTO bad_ck FROM (VALUES
    ('workspace_databases','workspace_databases_default_view_check',
     $c$(default_view = ANY (ARRAY['table'::text, 'board'::text, 'gallery'::text, 'list'::text]))$c$),
    ('workspace_property_definitions','workspace_property_definitions_id_check',
     $c$(id ~ '^[a-z0-9][a-z0-9_-]{0,47}$'::text)$c$),
    ('workspace_property_definitions','workspace_property_definitions_type_check',
     $c$(type = ANY (ARRAY['text'::text, 'select'::text, 'multi_select'::text, 'number'::text, 'date'::text, 'checkbox'::text, 'url'::text]))$c$),
    ('workspace_property_definitions','workspace_property_definitions_options_check',
     $c$(jsonb_typeof(options) = 'array'::text)$c$),
    ('workspace_property_definitions','workspace_property_definitions_rev_check',
     $c$(rev > 0)$c$),
    ('note_properties','note_properties_properties_check',
     $c$(jsonb_typeof(properties) = 'object'::text)$c$),
    ('note_properties','note_properties_rev_check',
     $c$(rev > 0)$c$)
  ) e(tbl, cname, expr)
  WHERE NOT EXISTS (
    SELECT 1 FROM pg_constraint c
     WHERE c.conrelid=e.tbl::regclass AND c.conname=e.cname AND c.contype='c' AND c.convalidated
       AND regexp_replace(pg_get_expr(c.conbin, c.conrelid), '\s+', ' ', 'g') = e.expr);

  SELECT count(*) INTO bad_idx FROM (VALUES
    ('workspace_databases_ws_idx','workspace_databases',false,ARRAY['workspace_id']::text[],''),
    ('database_rows_db_idx','database_rows',false,ARRAY['database_id','position','created']::text[],''),
    ('database_rows_db_note_uidx','database_rows',true,ARRAY['database_id','note_id']::text[],'(note_id IS NOT NULL)'),
    ('database_rows_note_db_idx','database_rows',false,ARRAY['workspace_id','note_id','database_id']::text[],'(note_id IS NOT NULL)')
  ) e(iname, tbl, uniq, cols, pred)
  WHERE NOT EXISTS (
    SELECT 1 FROM pg_index i
      JOIN pg_class c ON c.oid=i.indexrelid
      JOIN pg_class t ON t.oid=i.indrelid
      JOIN pg_namespace ns ON ns.oid=c.relnamespace
     WHERE ns.nspname=current_schema() AND c.relname=e.iname AND t.relname=e.tbl
       AND i.indisunique=e.uniq AND i.indisvalid AND i.indisready
       AND (SELECT array_agg(a.attname::text ORDER BY k.ord)
              FROM unnest(i.indkey) WITH ORDINALITY k(attnum,ord)
              JOIN pg_attribute a ON a.attrelid=t.oid AND a.attnum=k.attnum
             WHERE k.ord <= i.indnkeyatts) = e.cols
       AND regexp_replace(coalesce(pg_get_expr(i.indpred,i.indrelid),''),'\s+',' ','g') = e.pred);

  SELECT count(*) INTO bad_inv_idx
    FROM pg_index i JOIN pg_class t ON t.oid=i.indrelid JOIN pg_namespace n ON n.oid=t.relnamespace
   WHERE n.nspname=current_schema()
     AND t.relname IN ('workspace_databases','database_rows','workspace_property_definitions','note_properties')
     AND (NOT i.indisvalid OR NOT i.indisready);
  IF bad_pk>0 OR bad_uq>0 OR bad_fk>0 OR extra_fk>0 OR bad_ck>0 OR bad_idx>0 OR bad_inv_idx>0 THEN
    RAISE EXCEPTION 'Migration 42 rejected source catalog shape: pk=%, unique=%, fk=%, extra_fk=%, check=%, index=%, invalid_index=%',
      bad_pk, bad_uq, bad_fk, extra_fk, bad_ck, bad_idx, bad_inv_idx;
  END IF;

  SELECT count(*) INTO old_trig FROM pg_trigger t
    JOIN pg_proc p ON p.oid=t.tgfoid
    JOIN pg_namespace pn ON pn.oid=p.pronamespace
   WHERE t.tgrelid='notes'::regclass AND t.tgname='linked_database_invalidation' AND NOT t.tgisinternal
     AND pn.nspname=current_schema() AND p.proname='invalidate_linked_database_views' AND p.pronargs=0
     AND p.prorettype='trigger'::regtype
     AND t.tgtype=16 AND t.tgenabled='O'
     AND t.tgoldtable='old_notes' AND t.tgnewtable='new_notes'
     AND t.tgqual IS NULL AND cardinality(t.tgattr::smallint[])=0;
  SELECT count(*) INTO old_fn FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
   WHERE n.nspname=current_schema() AND p.proname='invalidate_linked_database_views' AND p.pronargs=0;
  SELECT count(*) INTO new_trig FROM pg_trigger
   WHERE tgrelid='notes'::regclass AND tgname='linked_collection_invalidation' AND NOT tgisinternal;
  SELECT count(*) INTO new_fn FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
   WHERE n.nspname=current_schema() AND p.proname='invalidate_linked_collection_views' AND p.pronargs=0;
  SELECT count(*) INTO fence_trig FROM pg_trigger t
    JOIN pg_proc p ON p.oid=t.tgfoid
    JOIN pg_namespace pn ON pn.oid=p.pronamespace
   WHERE t.tgrelid='notes'::regclass AND t.tgname='collaboration_write_fence' AND NOT t.tgisinternal
     AND pn.nspname=current_schema() AND p.proname='collaboration_write_fence' AND p.pronargs=0
     AND p.prorettype='trigger'::regtype
     AND t.tgtype=19 AND t.tgenabled='O'
     AND t.tgoldtable IS NULL AND t.tgnewtable IS NULL
     AND t.tgqual IS NULL
     AND (SELECT array_agg(a.attname::text ORDER BY k.ord)
            FROM unnest(t.tgattr) WITH ORDINALITY k(attnum,ord)
            JOIN pg_attribute a ON a.attrelid=t.tgrelid AND a.attnum=k.attnum)
         = ARRAY['title','body','rev','deleted'];
  SELECT count(*) INTO fence_fn FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
   WHERE n.nspname=current_schema() AND p.proname='collaboration_write_fence' AND p.pronargs=0;
  IF old_trig<>1 OR old_fn<>1 OR new_trig<>0 OR new_fn<>0 OR fence_trig<>1 OR fence_fn<>1 THEN
    RAISE EXCEPTION 'Migration 42 rejected trigger shape: old_trigger=%, old_function=%, new_trigger=%, new_function=%, fence_trigger=%, fence_function=%',
      old_trig, old_fn, new_trig, new_fn, fence_trig, fence_fn;
  END IF;

  SELECT count(*) INTO bad_nav FROM workspace_navigation nav
   WHERE NOT (
     cardinality(nav.section_order)=5
     AND (SELECT count(DISTINCT x) FROM unnest(nav.section_order) x)=5
     AND nav.section_order <@ ARRAY['favorites','recent','shared','databases','pages']::text[]
     AND cardinality(nav.section_collapsed) <= 5
     AND (SELECT count(DISTINCT x) FROM unnest(nav.section_collapsed) x)=cardinality(nav.section_collapsed)
     AND nav.section_collapsed <@ ARRAY['favorites','recent','shared','databases','pages']::text[]
     AND cardinality(nav.section_hidden) <= 5
     AND (SELECT count(DISTINCT x) FROM unnest(nav.section_hidden) x)=cardinality(nav.section_hidden)
     AND nav.section_hidden <@ ARRAY['favorites','recent','shared','databases','pages']::text[]
   );
  IF bad_nav>0 THEN
    RAISE EXCEPTION 'Migration 42 rejected invalid source navigation: invalid=%, state=present', bad_nav;
  END IF;
END $mig42$;
"""


_APPLY_V42 = r"""
CREATE TEMP TABLE mig42_before_collections ON COMMIT DROP AS
  SELECT id, workspace_id, name, icon, description, properties,
         default_view AS fallback_view_kind, created_by, created, updated,
         rev, content_rev, views, default_view_id
    FROM workspace_databases;
CREATE TEMP TABLE mig42_before_items ON COMMIT DROP AS
  SELECT id, database_id AS collection_id, workspace_id, note_id, title, icon,
         cover, values, position, created, updated, rev
    FROM database_rows;

ALTER TABLE workspace_databases RENAME TO collections;
ALTER TABLE collections RENAME COLUMN default_view TO fallback_view_kind;
ALTER TABLE database_rows RENAME TO collection_items;
ALTER TABLE collection_items RENAME COLUMN database_id TO collection_id;
ALTER TABLE workspace_property_definitions RENAME TO property_definitions;

ALTER TABLE collections RENAME CONSTRAINT workspace_databases_pkey TO collections_pkey;
ALTER TABLE collections RENAME CONSTRAINT workspace_databases_workspace_id_id_key TO collections_workspace_id_id_key;
ALTER TABLE collections RENAME CONSTRAINT workspace_databases_workspace_id_fkey TO collections_workspace_id_fkey;
ALTER TABLE collections RENAME CONSTRAINT workspace_databases_created_by_fkey TO collections_created_by_fkey;
ALTER TABLE collections RENAME CONSTRAINT workspace_databases_default_view_check TO collections_fallback_view_kind_check;
ALTER TABLE collection_items RENAME CONSTRAINT database_rows_pkey TO collection_items_pkey;
ALTER TABLE collection_items RENAME CONSTRAINT database_rows_database_workspace_fkey TO collection_items_collection_workspace_fkey;
ALTER TABLE collection_items RENAME CONSTRAINT database_rows_note_workspace_fkey TO collection_items_note_workspace_fkey;
ALTER TABLE property_definitions RENAME CONSTRAINT workspace_property_definitions_pkey TO property_definitions_pkey;
ALTER TABLE property_definitions RENAME CONSTRAINT workspace_property_definitions_workspace_id_fkey TO property_definitions_workspace_id_fkey;
ALTER TABLE property_definitions RENAME CONSTRAINT workspace_property_definitions_id_check TO property_definitions_id_check;
ALTER TABLE property_definitions RENAME CONSTRAINT workspace_property_definitions_type_check TO property_definitions_type_check;
ALTER TABLE property_definitions RENAME CONSTRAINT workspace_property_definitions_options_check TO property_definitions_options_check;
ALTER TABLE property_definitions RENAME CONSTRAINT workspace_property_definitions_rev_check TO property_definitions_rev_check;

ALTER TABLE collections
  ADD CONSTRAINT collections_properties_check CHECK (jsonb_typeof(properties)='array'),
  ADD CONSTRAINT collections_views_check CHECK (jsonb_typeof(views)='array'),
  ADD CONSTRAINT collections_rev_check CHECK (rev > 0),
  ADD CONSTRAINT collections_content_rev_check CHECK (content_rev > 0);
ALTER TABLE collection_items
  ADD CONSTRAINT collection_items_values_check CHECK (jsonb_typeof(values)='object'),
  ADD CONSTRAINT collection_items_rev_check CHECK (rev > 0);

ALTER INDEX workspace_databases_ws_idx RENAME TO collections_ws_idx;
ALTER INDEX database_rows_db_idx RENAME TO collection_items_order_idx;
ALTER INDEX database_rows_db_note_uidx RENAME TO collection_items_collection_note_uidx;
ALTER INDEX database_rows_note_db_idx RENAME TO collection_items_note_collection_idx;

ALTER TABLE workspace_navigation
  ALTER COLUMN section_order SET DEFAULT ARRAY['favorites','recent','shared','collections','pages'];
UPDATE workspace_navigation nav
   SET section_order = array_replace(nav.section_order, 'databases', 'collections'),
       section_collapsed = array_replace(nav.section_collapsed, 'databases', 'collections'),
       section_hidden = array_replace(nav.section_hidden, 'databases', 'collections'),
       rev = nav.rev + 1,
       updated_at = clock_timestamp()
 WHERE 'databases' = ANY(nav.section_order)
    OR 'databases' = ANY(nav.section_collapsed)
    OR 'databases' = ANY(nav.section_hidden);

DROP TRIGGER linked_database_invalidation ON notes;
DROP FUNCTION invalidate_linked_database_views();
CREATE FUNCTION invalidate_linked_collection_views() RETURNS trigger LANGUAGE plpgsql AS $fn$
BEGIN
  IF COALESCE(current_setting('graphstead.skip_note_db_bump', true), '') IN ('on','true','1') THEN
    RETURN NULL;
  END IF;
  IF EXISTS (
    SELECT 1
    FROM new_notes n JOIN old_notes o ON o.id=n.id
    WHERE (n.title IS DISTINCT FROM o.title OR n.icon IS DISTINCT FROM o.icon
           OR n.cover IS DISTINCT FROM o.cover OR n.deleted IS DISTINCT FROM o.deleted
           OR n.updated IS DISTINCT FROM o.updated)
      AND EXISTS (SELECT 1 FROM collection_items r WHERE r.note_id=n.id AND r.workspace_id=n.workspace_id)
  ) THEN
    UPDATE collections d
    SET content_rev=d.content_rev+1, updated=now()
    WHERE EXISTS (
      SELECT 1
      FROM new_notes n JOIN old_notes o ON o.id=n.id
      JOIN collection_items r ON r.note_id=n.id AND r.workspace_id=n.workspace_id
      WHERE r.collection_id=d.id AND r.workspace_id=d.workspace_id
        AND (n.title IS DISTINCT FROM o.title OR n.icon IS DISTINCT FROM o.icon
             OR n.cover IS DISTINCT FROM o.cover OR n.deleted IS DISTINCT FROM o.deleted
             OR n.updated IS DISTINCT FROM o.updated)
    );
  END IF;
  RETURN NULL;
END $fn$;
CREATE TRIGGER linked_collection_invalidation AFTER UPDATE ON notes
  REFERENCING OLD TABLE AS old_notes NEW TABLE AS new_notes
  FOR EACH STATEMENT EXECUTE FUNCTION invalidate_linked_collection_views();
"""


_SHARED_TARGET_CHECKS = r"""
DO $mig42$
DECLARE
  target_rels int; old_rels int; act_count int;
  bad_cols int; extra_cols int;
  diff_c bigint; diff_i bigint; count_diff bigint;
  bad_pk int; bad_uq int; bad_fk int; extra_fk int; bad_ck int; bad_idx int; bad_inv_idx int; bad_old_idx int;
  old_trig int; old_fn int; new_trig int; new_fn int; fence_trig int; fence_fn int;
  bad_nav int; bad_default int; notes_unique int;
  bad_coll bigint; bad_items bigint; bad_defs_rows bigint; bad_nps bigint;
  bad_item_parents bigint; bad_item_notes bigint; bad_np_notes bigint; dup_links bigint;
BEGIN
  SELECT count(*) INTO target_rels FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
   WHERE n.nspname=current_schema() AND c.relkind IN ('r','p')
     AND c.relname IN ('collections','collection_items','property_definitions','note_properties');
  SELECT count(*) INTO old_rels FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
   WHERE n.nspname=current_schema() AND c.relkind IN ('r','p')
     AND c.relname IN ('workspace_databases','database_rows','workspace_property_definitions');
  IF target_rels <> 4 OR old_rels <> 0 THEN
    RAISE EXCEPTION 'Migration 42 rejected mixed source/target relations: target=%, old=%', target_rels, old_rels;
  END IF;

  IF to_regclass(format('%I.workspace_property_migration_state', current_schema())) IS NULL THEN
    RAISE EXCEPTION 'Migration 42 rejected missing activation state: absent=1';
  END IF;
  SELECT count(*) INTO act_count FROM workspace_property_migration_state;
  IF act_count <> 1 OR NOT EXISTS (SELECT 1 FROM workspace_property_migration_state WHERE id=1) THEN
    RAISE EXCEPTION 'Migration 42 rejected activation state: rows=%', act_count;
  END IF;

  WITH expected(tbl,col,typ,is_not_null,def_expr) AS (VALUES
    ('collections','id','uuid',true,NULL::text),
    ('collections','workspace_id','uuid',true,NULL::text),
    ('collections','name','text',true,NULL::text),
    ('collections','icon','text',true,$d$'i:table'::text$d$),
    ('collections','description','text',true,$d$''::text$d$),
    ('collections','properties','jsonb',true,$d$'[]'::jsonb$d$),
    ('collections','fallback_view_kind','text',true,$d$'table'::text$d$),
    ('collections','created_by','uuid',false,NULL::text),
    ('collections','created','timestamp with time zone',true,$d$now()$d$),
    ('collections','updated','timestamp with time zone',true,$d$now()$d$),
    ('collections','rev','bigint',true,$d$1$d$),
    ('collections','content_rev','bigint',true,$d$1$d$),
    ('collections','views','jsonb',true,$d$'[]'::jsonb$d$),
    ('collections','default_view_id','text',false,NULL::text),
    ('collection_items','id','uuid',true,NULL::text),
    ('collection_items','collection_id','uuid',true,NULL::text),
    ('collection_items','workspace_id','uuid',true,NULL::text),
    ('collection_items','note_id','uuid',false,NULL::text),
    ('collection_items','title','text',true,NULL::text),
    ('collection_items','icon','text',true,$d$''::text$d$),
    ('collection_items','cover','text',true,$d$''::text$d$),
    ('collection_items','values','jsonb',true,$d$'{}'::jsonb$d$),
    ('collection_items','position','integer',true,$d$0$d$),
    ('collection_items','created','timestamp with time zone',true,$d$now()$d$),
    ('collection_items','updated','timestamp with time zone',true,$d$now()$d$),
    ('collection_items','rev','bigint',true,$d$1$d$),
    ('property_definitions','workspace_id','uuid',true,NULL::text),
    ('property_definitions','id','text',true,NULL::text),
    ('property_definitions','name','text',true,NULL::text),
    ('property_definitions','type','text',true,NULL::text),
    ('property_definitions','options','jsonb',true,$d$'[]'::jsonb$d$),
    ('property_definitions','rev','bigint',true,$d$1$d$),
    ('property_definitions','created','timestamp with time zone',true,$d$now()$d$),
    ('property_definitions','updated','timestamp with time zone',true,$d$now()$d$),
    ('note_properties','workspace_id','uuid',true,NULL::text),
    ('note_properties','note_id','uuid',true,NULL::text),
    ('note_properties','properties','jsonb',true,$d$'{}'::jsonb$d$),
    ('note_properties','rev','bigint',true,$d$1$d$),
    ('note_properties','updated','timestamp with time zone',true,$d$now()$d$)
  ), actual AS (
    SELECT c.relname AS tbl, a.attname AS col, format_type(a.atttypid,a.atttypmod) AS typ,
           a.attnotnull AS is_not_null,
           pg_get_expr(ad.adbin, ad.adrelid) AS def_expr
      FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
      JOIN pg_attribute a ON a.attrelid=c.oid AND a.attnum>0 AND NOT a.attisdropped
      LEFT JOIN pg_attrdef ad ON ad.adrelid=c.oid AND ad.adnum=a.attnum
     WHERE n.nspname=current_schema()
       AND c.relname IN ('collections','collection_items','property_definitions','note_properties')
  )
  SELECT
    (SELECT count(*) FROM expected e LEFT JOIN actual a USING (tbl,col)
      WHERE a.col IS NULL OR a.typ<>e.typ OR a.is_not_null<>e.is_not_null
        OR a.def_expr IS DISTINCT FROM e.def_expr),
    (SELECT count(*) FROM actual a LEFT JOIN expected e USING (tbl,col) WHERE e.col IS NULL)
  INTO bad_cols, extra_cols;
  IF bad_cols>0 OR extra_cols>0 THEN
    RAISE EXCEPTION 'Migration 42 rejected target column shape: bad_columns=%, extra_columns=%', bad_cols, extra_cols;
  END IF;

  SELECT count(*) INTO notes_unique FROM pg_constraint c
   WHERE c.conrelid='notes'::regclass AND c.contype='u' AND c.convalidated
     AND (SELECT array_agg(a.attname::text ORDER BY k.ord)
            FROM unnest(c.conkey) WITH ORDINALITY k(attnum,ord)
            JOIN pg_attribute a ON a.attrelid=c.conrelid AND a.attnum=k.attnum)
         = ARRAY['workspace_id','id'];
  SELECT count(*) INTO bad_pk FROM (VALUES
    ('collections','collections_pkey',ARRAY['id']::text[]),
    ('collection_items','collection_items_pkey',ARRAY['id']::text[]),
    ('property_definitions','property_definitions_pkey',ARRAY['workspace_id','id']::text[]),
    ('note_properties','note_properties_pkey',ARRAY['workspace_id','note_id']::text[])
  ) e(tbl, cname, cols)
  WHERE NOT EXISTS (
    SELECT 1 FROM pg_constraint c
     WHERE c.conrelid=e.tbl::regclass AND c.conname=e.cname AND c.contype='p'
       AND (SELECT array_agg(a.attname::text ORDER BY k.ord)
              FROM unnest(c.conkey) WITH ORDINALITY k(attnum,ord)
              JOIN pg_attribute a ON a.attrelid=c.conrelid AND a.attnum=k.attnum) = e.cols);

  SELECT count(*) INTO bad_uq FROM (
    SELECT 1 WHERE NOT EXISTS (
      SELECT 1 FROM pg_constraint c
       WHERE c.conrelid='collections'::regclass
         AND c.conname='collections_workspace_id_id_key'
         AND c.contype='u' AND c.convalidated
         AND (SELECT array_agg(a.attname::text ORDER BY k.ord)
                FROM unnest(c.conkey) WITH ORDINALITY k(attnum,ord)
                JOIN pg_attribute a ON a.attrelid=c.conrelid AND a.attnum=k.attnum)
             = ARRAY['workspace_id','id']));

  SELECT count(*) INTO bad_fk FROM (VALUES
    ('collections','collections_workspace_id_fkey','workspaces',
     ARRAY['workspace_id']::text[],ARRAY['id']::text[],'a','c'),
    ('collections','collections_created_by_fkey','app_users',
     ARRAY['created_by']::text[],ARRAY['id']::text[],'a','a'),
    ('collection_items','collection_items_collection_workspace_fkey','collections',
     ARRAY['workspace_id','collection_id']::text[],ARRAY['workspace_id','id']::text[],'a','c'),
    ('collection_items','collection_items_note_workspace_fkey','notes',
     ARRAY['workspace_id','note_id']::text[],ARRAY['workspace_id','id']::text[],'a','c'),
    ('property_definitions','property_definitions_workspace_id_fkey','workspaces',
     ARRAY['workspace_id']::text[],ARRAY['id']::text[],'a','c'),
    ('note_properties','note_properties_workspace_id_note_id_fkey','notes',
     ARRAY['workspace_id','note_id']::text[],ARRAY['workspace_id','id']::text[],'a','c'),
    ('note_properties','note_properties_workspace_id_fkey','workspaces',
     ARRAY['workspace_id']::text[],ARRAY['id']::text[],'a','c')
  ) e(tbl, cname, target, cols, targetcols, upd_action, del_action)
  WHERE NOT EXISTS (
    SELECT 1 FROM pg_constraint c
     WHERE c.conrelid=e.tbl::regclass AND c.conname=e.cname AND c.contype='f'
       AND c.convalidated AND NOT c.condeferrable AND c.confmatchtype='s'
       AND c.confupdtype::text=e.upd_action AND c.confdeltype::text=e.del_action
       AND c.confrelid=e.target::regclass
       AND (SELECT array_agg(k.attnum ORDER BY k.ord)
              FROM unnest(c.conkey) WITH ORDINALITY k(attnum,ord))
         = (SELECT array_agg(a.attnum ORDER BY eo.ord)
              FROM unnest(e.cols) WITH ORDINALITY eo(col,ord)
              JOIN pg_attribute a ON a.attrelid=e.tbl::regclass AND a.attname=eo.col)
       AND (SELECT array_agg(k.attnum ORDER BY k.ord)
              FROM unnest(c.confkey) WITH ORDINALITY k(attnum,ord))
         = (SELECT array_agg(a.attnum ORDER BY eo.ord)
              FROM unnest(e.targetcols) WITH ORDINALITY eo(col,ord)
              JOIN pg_attribute a ON a.attrelid=e.target::regclass AND a.attname=eo.col));

  SELECT count(*) INTO extra_fk FROM (
    SELECT 1 FROM pg_constraint c
     WHERE c.contype='f' AND (
       (c.conrelid='collection_items'::regclass AND NOT (
          (c.conname='collection_items_collection_workspace_fkey' AND c.confrelid='collections'::regclass
           AND c.confdeltype='c' AND c.confupdtype='a' AND c.convalidated AND NOT c.condeferrable)
          OR (c.conname='collection_items_note_workspace_fkey' AND c.confrelid='notes'::regclass
              AND c.confdeltype='c' AND c.confupdtype='a' AND c.convalidated AND NOT c.condeferrable)))
       OR (c.conrelid='note_properties'::regclass AND NOT (
          (c.conname='note_properties_workspace_id_note_id_fkey' AND c.confrelid='notes'::regclass
           AND c.confdeltype='c' AND c.confupdtype='a' AND c.convalidated AND NOT c.condeferrable)
          OR (c.conname='note_properties_workspace_id_fkey' AND c.confrelid='workspaces'::regclass
              AND c.confdeltype='c' AND c.convalidated)))
       OR (c.conrelid='collections'::regclass AND NOT (
          (c.conname='collections_workspace_id_fkey' AND c.confrelid='workspaces'::regclass
           AND c.confdeltype='c' AND c.convalidated)
          OR (c.conname='collections_created_by_fkey' AND c.confrelid='app_users'::regclass
              AND c.convalidated)))
       OR (c.conrelid='property_definitions'::regclass AND NOT (
          (c.conname='property_definitions_workspace_id_fkey' AND c.confrelid='workspaces'::regclass
           AND c.confdeltype='c' AND c.convalidated)))
     )
    UNION ALL
    SELECT 1 FROM pg_constraint c
     WHERE c.contype='f' AND c.confrelid='notes'::regclass
       AND c.conrelid IN ('collection_items'::regclass,'note_properties'::regclass)
       AND c.conname NOT IN ('collection_items_note_workspace_fkey','note_properties_workspace_id_note_id_fkey')
  ) x;

  SELECT count(*) INTO bad_ck FROM (VALUES
    ('collections','collections_fallback_view_kind_check',
     $c$(fallback_view_kind = ANY (ARRAY['table'::text, 'board'::text, 'gallery'::text, 'list'::text]))$c$),
    ('collections','collections_properties_check',
     $c$(jsonb_typeof(properties) = 'array'::text)$c$),
    ('collections','collections_views_check',
     $c$(jsonb_typeof(views) = 'array'::text)$c$),
    ('collections','collections_rev_check',
     $c$(rev > 0)$c$),
    ('collections','collections_content_rev_check',
     $c$(content_rev > 0)$c$),
    ('collection_items','collection_items_values_check',
     $c$(jsonb_typeof("values") = 'object'::text)$c$),
    ('collection_items','collection_items_rev_check',
     $c$(rev > 0)$c$),
    ('property_definitions','property_definitions_id_check',
     $c$(id ~ '^[a-z0-9][a-z0-9_-]{0,47}$'::text)$c$),
    ('property_definitions','property_definitions_type_check',
     $c$(type = ANY (ARRAY['text'::text, 'select'::text, 'multi_select'::text, 'number'::text, 'date'::text, 'checkbox'::text, 'url'::text]))$c$),
    ('property_definitions','property_definitions_options_check',
     $c$(jsonb_typeof(options) = 'array'::text)$c$),
    ('property_definitions','property_definitions_rev_check',
     $c$(rev > 0)$c$),
    ('note_properties','note_properties_properties_check',
     $c$(jsonb_typeof(properties) = 'object'::text)$c$),
    ('note_properties','note_properties_rev_check',
     $c$(rev > 0)$c$)
  ) e(tbl, cname, expr)
  WHERE NOT EXISTS (
    SELECT 1 FROM pg_constraint c
     WHERE c.conrelid=e.tbl::regclass AND c.conname=e.cname AND c.contype='c' AND c.convalidated
       AND regexp_replace(pg_get_expr(c.conbin, c.conrelid), '\s+', ' ', 'g') = e.expr);

  SELECT count(*) INTO bad_idx FROM (VALUES
    ('collections_ws_idx','collections',false,ARRAY['workspace_id']::text[],''),
    ('collection_items_order_idx','collection_items',false,ARRAY['collection_id','position','created']::text[],''),
    ('collection_items_collection_note_uidx','collection_items',true,ARRAY['collection_id','note_id']::text[],'(note_id IS NOT NULL)'),
    ('collection_items_note_collection_idx','collection_items',false,ARRAY['workspace_id','note_id','collection_id']::text[],'(note_id IS NOT NULL)')
  ) e(iname, tbl, uniq, cols, pred)
  WHERE NOT EXISTS (
    SELECT 1 FROM pg_index i
      JOIN pg_class c ON c.oid=i.indexrelid
      JOIN pg_class t ON t.oid=i.indrelid
      JOIN pg_namespace ns ON ns.oid=c.relnamespace
     WHERE ns.nspname=current_schema() AND c.relname=e.iname AND t.relname=e.tbl
       AND i.indisunique=e.uniq AND i.indisvalid AND i.indisready
       AND (SELECT array_agg(a.attname::text ORDER BY k.ord)
              FROM unnest(i.indkey) WITH ORDINALITY k(attnum,ord)
              JOIN pg_attribute a ON a.attrelid=t.oid AND a.attnum=k.attnum
             WHERE k.ord <= i.indnkeyatts) = e.cols
       AND regexp_replace(coalesce(pg_get_expr(i.indpred,i.indrelid),''),'\s+',' ','g') = e.pred);

  SELECT count(*) INTO bad_inv_idx
    FROM pg_index i JOIN pg_class t ON t.oid=i.indrelid JOIN pg_namespace n ON n.oid=t.relnamespace
   WHERE n.nspname=current_schema()
     AND t.relname IN ('collections','collection_items','property_definitions','note_properties')
     AND (NOT i.indisvalid OR NOT i.indisready);
  SELECT count(*) INTO bad_old_idx FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
   WHERE n.nspname=current_schema() AND c.relkind='i'
     AND c.relname IN ('workspace_databases_ws_idx','database_rows_db_idx','database_rows_db_note_uidx','database_rows_note_db_idx');

  SELECT count(*) INTO old_trig FROM pg_trigger
   WHERE tgrelid='notes'::regclass AND tgname='linked_database_invalidation' AND NOT tgisinternal;
  SELECT count(*) INTO old_fn FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
   WHERE n.nspname=current_schema() AND p.proname='invalidate_linked_database_views' AND p.pronargs=0;
  SELECT count(*) INTO new_trig FROM pg_trigger t
    JOIN pg_proc p ON p.oid=t.tgfoid
    JOIN pg_namespace pn ON pn.oid=p.pronamespace
   WHERE t.tgrelid='notes'::regclass AND t.tgname='linked_collection_invalidation' AND NOT t.tgisinternal
     AND pn.nspname=current_schema() AND p.proname='invalidate_linked_collection_views' AND p.pronargs=0
     AND p.prorettype='trigger'::regtype
     AND t.tgtype=16 AND t.tgenabled='O'
     AND t.tgoldtable='old_notes' AND t.tgnewtable='new_notes'
     AND t.tgqual IS NULL AND cardinality(t.tgattr::smallint[])=0;
  SELECT count(*) INTO new_fn FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
   WHERE n.nspname=current_schema() AND p.proname='invalidate_linked_collection_views' AND p.pronargs=0
     AND p.prorettype='trigger'::regtype
     AND p.prosrc LIKE '%collection_items%' AND p.prosrc LIKE '%collections%'
     AND p.prosrc LIKE '%skip_note_db_bump%' AND p.prosrc LIKE '%IS DISTINCT FROM%'
     AND p.prosrc NOT LIKE '%workspace_databases%';
  SELECT count(*) INTO fence_trig FROM pg_trigger t
    JOIN pg_proc p ON p.oid=t.tgfoid
    JOIN pg_namespace pn ON pn.oid=p.pronamespace
   WHERE t.tgrelid='notes'::regclass AND t.tgname='collaboration_write_fence' AND NOT t.tgisinternal
     AND pn.nspname=current_schema() AND p.proname='collaboration_write_fence' AND p.pronargs=0
     AND p.prorettype='trigger'::regtype
     AND t.tgtype=19 AND t.tgenabled='O'
     AND t.tgoldtable IS NULL AND t.tgnewtable IS NULL
     AND t.tgqual IS NULL
     AND (SELECT array_agg(a.attname::text ORDER BY k.ord)
            FROM unnest(t.tgattr) WITH ORDINALITY k(attnum,ord)
            JOIN pg_attribute a ON a.attrelid=t.tgrelid AND a.attnum=k.attnum)
         = ARRAY['title','body','rev','deleted'];
  SELECT count(*) INTO fence_fn FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
   WHERE n.nspname=current_schema() AND p.proname='collaboration_write_fence' AND p.pronargs=0
     AND p.prorettype='trigger'::regtype;

  IF notes_unique<1 OR bad_pk>0 OR bad_uq>0 OR bad_fk>0 OR extra_fk>0 OR bad_ck>0 OR bad_idx>0
     OR bad_inv_idx>0 OR bad_old_idx>0 OR old_trig<>0 OR old_fn<>0
     OR new_trig<>1 OR new_fn<>1 OR fence_trig<>1 OR fence_fn<>1 THEN
    RAISE EXCEPTION 'Migration 42 rejected target catalog shape: unique=%, pk=%, unique_key=%, fk=%, extra_fk=%, check=%, index=%, invalid_index=%, old_index=%, old_trigger=%, old_function=%, trigger=%, function=%, fence_trigger=%, fence_function=%',
      notes_unique, bad_pk, bad_uq, bad_fk, extra_fk, bad_ck, bad_idx, bad_inv_idx, bad_old_idx,
      old_trig, old_fn, new_trig, new_fn, fence_trig, fence_fn;
  END IF;

  SELECT count(*) INTO bad_nav FROM workspace_navigation nav
   WHERE NOT (
     cardinality(nav.section_order)=5
     AND (SELECT count(DISTINCT x) FROM unnest(nav.section_order) x)=5
     AND nav.section_order <@ ARRAY['favorites','recent','shared','collections','pages']::text[]
     AND cardinality(nav.section_collapsed) <= 5
     AND (SELECT count(DISTINCT x) FROM unnest(nav.section_collapsed) x)=cardinality(nav.section_collapsed)
     AND nav.section_collapsed <@ ARRAY['favorites','recent','shared','collections','pages']::text[]
     AND cardinality(nav.section_hidden) <= 5
     AND (SELECT count(DISTINCT x) FROM unnest(nav.section_hidden) x)=cardinality(nav.section_hidden)
     AND nav.section_hidden <@ ARRAY['favorites','recent','shared','collections','pages']::text[]
   );
  SELECT count(*) INTO bad_default FROM pg_attrdef d
    JOIN pg_attribute a ON a.attrelid=d.adrelid AND a.attnum=d.adnum
    JOIN pg_class c ON c.oid=d.adrelid JOIN pg_namespace n ON n.oid=c.relnamespace
   WHERE n.nspname=current_schema() AND c.relname='workspace_navigation' AND a.attname='section_order'
     AND (pg_get_expr(d.adbin,d.adrelid) NOT LIKE '%collections%' OR pg_get_expr(d.adbin,d.adrelid) LIKE '%databases%');
  IF bad_nav>0 OR bad_default>0 THEN
    RAISE EXCEPTION 'Migration 42 rejected target navigation: invalid=%, default=%', bad_nav, bad_default;
  END IF;

  SELECT count(*) INTO bad_coll FROM collections d
   WHERE d.rev<=0 OR d.content_rev<=0
      OR jsonb_typeof(d.properties) IS DISTINCT FROM 'array'
      OR jsonb_typeof(d.views) IS DISTINCT FROM 'array'
      OR d.fallback_view_kind NOT IN ('table','board','gallery','list');
  SELECT count(*) INTO bad_items FROM collection_items r
   WHERE r.rev<=0 OR jsonb_typeof(r.values) IS DISTINCT FROM 'object' OR r.title IS NULL;
  SELECT count(*) INTO bad_defs_rows FROM property_definitions w
   WHERE w.rev<=0 OR jsonb_typeof(w.options) IS DISTINCT FROM 'array';
  SELECT count(*) INTO bad_nps FROM note_properties np
   WHERE np.rev<=0 OR jsonb_typeof(np.properties) IS DISTINCT FROM 'object';
  SELECT count(*) INTO bad_item_parents FROM collection_items r
   WHERE NOT EXISTS (SELECT 1 FROM collections d WHERE d.id=r.collection_id AND d.workspace_id=r.workspace_id);
  SELECT count(*) INTO bad_item_notes FROM collection_items r
   WHERE r.note_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM notes n WHERE n.id=r.note_id AND n.workspace_id=r.workspace_id);
  SELECT count(*) INTO bad_np_notes FROM note_properties np
   WHERE NOT EXISTS (SELECT 1 FROM notes n WHERE n.id=np.note_id AND n.workspace_id=np.workspace_id);
  SELECT count(*) INTO dup_links FROM (
    SELECT 1 FROM collection_items WHERE note_id IS NOT NULL
     GROUP BY collection_id, note_id HAVING count(*)>1) x;
  IF bad_coll>0 OR bad_items>0 OR bad_defs_rows>0 OR bad_nps>0 OR bad_item_parents>0
     OR bad_item_notes>0 OR bad_np_notes>0 OR dup_links>0 THEN
    RAISE EXCEPTION 'Migration 42 rejected target data shapes: collections=%, items=%, definitions=%, note_properties=%, orphan_items=%, orphan_notes=%, orphan_note_properties=%, duplicate_links=%',
      bad_coll, bad_items, bad_defs_rows, bad_nps, bad_item_parents, bad_item_notes, bad_np_notes, dup_links;
  END IF;
END $mig42$;
"""


_EQUALITY_CHECK = r"""
DO $mig42$
DECLARE diff_c bigint; diff_i bigint; count_diff bigint;
BEGIN
  SELECT count(*) INTO diff_c FROM (
    (SELECT id, workspace_id, name, icon, description, properties, fallback_view_kind,
            created_by, created, updated, rev, content_rev, views, default_view_id
       FROM collections
     EXCEPT ALL
     SELECT id, workspace_id, name, icon, description, properties, fallback_view_kind,
            created_by, created, updated, rev, content_rev, views, default_view_id
       FROM mig42_before_collections)
    UNION ALL
    (SELECT id, workspace_id, name, icon, description, properties, fallback_view_kind,
            created_by, created, updated, rev, content_rev, views, default_view_id
       FROM mig42_before_collections
     EXCEPT ALL
     SELECT id, workspace_id, name, icon, description, properties, fallback_view_kind,
            created_by, created, updated, rev, content_rev, views, default_view_id
       FROM collections)
  ) x;
  SELECT count(*) INTO diff_i FROM (
    (SELECT id, collection_id, workspace_id, note_id, title, icon, cover, values,
            position, created, updated, rev
       FROM collection_items
     EXCEPT ALL
     SELECT id, collection_id, workspace_id, note_id, title, icon, cover, values,
            position, created, updated, rev
       FROM mig42_before_items)
    UNION ALL
    (SELECT id, collection_id, workspace_id, note_id, title, icon, cover, values,
            position, created, updated, rev
       FROM mig42_before_items
     EXCEPT ALL
     SELECT id, collection_id, workspace_id, note_id, title, icon, cover, values,
            position, created, updated, rev
       FROM collection_items)
  ) x;
  SELECT count(*) INTO count_diff FROM (
    SELECT workspace_id, linked
      FROM (
        SELECT 'before' AS side, workspace_id, (note_id IS NOT NULL) AS linked, count(*) AS n
          FROM mig42_before_items GROUP BY 1,2,3
        UNION ALL
        SELECT 'after' AS side, workspace_id, (note_id IS NOT NULL) AS linked, count(*) AS n
          FROM collection_items GROUP BY 1,2,3
      ) x
     GROUP BY workspace_id, linked
     HAVING count(DISTINCT n) > 1 OR count(DISTINCT side) <> 2
  ) y;
  IF diff_c>0 OR diff_i>0 OR count_diff>0 THEN
    RAISE EXCEPTION 'Migration 42 rejected projected data mismatch: collections=%, items=%, counts=%',
      diff_c, diff_i, count_diff;
  END IF;
END $mig42$;
"""


def migrate_v42(c, already=False):
    """Atomically rename v41 storage to collection storage, validate, and stamp 42 outside."""
    if already:
        c.execute(_SHARED_TARGET_CHECKS)
        return
    c.execute(_SOURCE_VALIDATION)
    c.execute(_APPLY_V42)
    c.execute(_EQUALITY_CHECK)
    c.execute(_SHARED_TARGET_CHECKS)
