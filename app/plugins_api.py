"""Workspace plugin registry & curated Marketplace API (strictly declarative, CSP-safe)."""
import json
import re

from fastapi import Depends, HTTPException

from .infra.storage import db
from .workspace_api import mutation
from .workspace_migration import POLICY_LOCK

PLUGIN_ID_RE = re.compile(r'^[a-z0-9][a-z0-9._-]{1,63}$')
SAFE_CSS_VARS = {
    '--out',
    '--out-soft',
    '--surface',
    '--ground',
    '--ink',
    '--ink-2',
    '--line',
    '--measure',
}
SAFE_CSS_VAL_RE = re.compile(r'^[#a-zA-Z0-9(),.%\s_-]{1,64}$')

MARKETPLACE_CATALOG = [
    {
        'id': 'obsidian-daily-notes',
        'version': '1.2.0',
        'author': 'Graphstead Core',
        'category': 'productivity',
        'icon': 'i:calendar',
        'verified': True,
        'default_enabled': True,
        'name': {'ko': '데일리 노트', 'en': 'Daily Notes'},
        'description': {
            'ko': '오늘 날짜(YYYY-MM-DD) 문서를 원클릭·단축키로 생성하고 일일 기록 템플릿을 자동 적용합니다.',
            'en': 'Create or open today’s dated note (YYYY-MM-DD) with one click or command, using your daily template.',
        },
        'capabilities': ['sidebar_action', 'command_palette', 'note_creator'],
        'default_settings': {'dateFormat': 'YYYY-MM-DD', 'prefix': ''},
    },
    {
        'id': 'obsidian-templates',
        'version': '1.1.0',
        'author': 'Graphstead Core',
        'category': 'writing',
        'icon': 'i:plugin',
        'verified': True,
        'default_enabled': True,
        'name': {'ko': '템플릿 엔진', 'en': 'Templates'},
        'description': {
            'ko': '회의록, 프로젝트 기획서, 제텔카스텐 영구 메모, RAG 요약 템플릿을 {{date}}·{{title}} 변수와 함께 즉시 삽입합니다.',
            'en': 'Insert Meeting Notes, Project Spec, Zettelkasten, and RAG Summary templates with {{date}} and {{title}} variables.',
        },
        'capabilities': ['command_palette', 'editor_action'],
        'default_settings': {'customTemplate': ''},
    },
    {
        'id': 'obsidian-word-count',
        'version': '1.0.4',
        'author': 'Graphstead Core',
        'category': 'editor',
        'icon': 'i:word',
        'verified': True,
        'default_enabled': True,
        'name': {'ko': '단어 수 · 백링크 카운터', 'en': 'Word Count & Backlinks'},
        'description': {
            'ko': '옵시디언 하단 상태바처럼 실시간 백링크 수, 단어 수, 문자 수, 예상 읽기 시간을 표시합니다.',
            'en': 'Displays live backlink count, word count, character count, and estimated reading time in the status bar.',
        },
        'capabilities': ['status_bar'],
        'default_settings': {'wpm': 220},
    },
    {
        'id': 'obsidian-tag-explorer',
        'version': '1.1.2',
        'author': 'Graphstead Core',
        'category': 'navigation',
        'icon': 'i:hash',
        'verified': True,
        'default_enabled': True,
        'name': {'ko': '태그 탐색기', 'en': 'Tag Explorer'},
        'description': {
            'ko': '오른쪽 사이드바에 전체 문서의 #태그와 분류 빈도를 모아 보여주고 태그별로 문서를 즉시 탐색합니다.',
            'en': 'Adds a Tag Explorer tab to the right sidebar aggregating #tags and categories with instant filtering.',
        },
        'capabilities': ['right_sidebar_tab'],
        'default_settings': {'sortBy': 'count'},
    },
    {
        'id': 'obsidian-unlinked-mentions',
        'version': '1.0.3',
        'author': 'Graphstead Core',
        'category': 'graph',
        'icon': 'i:link',
        'verified': True,
        'default_enabled': True,
        'name': {'ko': '연결되지 않은 언급', 'en': 'Unlinked Mentions'},
        'description': {
            'ko': '다른 문서에서 현재 문서 제목이 텍스트로 언급된 곳을 찾아 원클릭으로 [[위키링크]]로 연결합니다.',
            'en': 'Detects plain-text mentions of the active page across your workspace and converts them into [[wikilinks]] in one click.',
        },
        'capabilities': ['right_sidebar_section'],
        'default_settings': {'minTitleLength': 2},
    },
    {
        'id': 'obsidian-random-note',
        'version': '1.0.1',
        'author': 'Graphstead Core',
        'category': 'navigation',
        'icon': 'i:shuffle',
        'verified': True,
        'default_enabled': False,
        'name': {'ko': '랜덤 노트', 'en': 'Random Note'},
        'description': {
            'ko': '워크스페이스에서 무작위 문서를 열어 잊고 있던 메모를 재발견하고 새로운 연결을 만듭니다.',
            'en': 'Jump to a random note in your workspace to resurface forgotten ideas and spark new connections.',
        },
        'capabilities': ['sidebar_action', 'command_palette'],
        'default_settings': {},
    },
    {
        'id': 'rag-prompt-pack',
        'version': '1.3.0',
        'author': 'Graphstead AI',
        'category': 'ai',
        'icon': 'i:spark',
        'verified': True,
        'default_enabled': True,
        'name': {'ko': 'LLM Wiki · RAG 프롬프트 팩', 'en': 'LLM Wiki & RAG Prompt Pack'},
        'description': {
            'ko': '현재 문서와 백링크·인접 노트를 묶어 요약, Q&A, 위키 리팩토링용 구조화 RAG 프롬프트를 원클릭 복사합니다.',
            'en': 'Copy structured Summarize, Q&A, and Wiki Refactoring prompts grounded in the active note and its linked graph.',
        },
        'capabilities': ['rag_panel', 'command_palette'],
        'default_settings': {'includeBacklinks': True},
    },
    {
        'id': 'obsidian-focus-mode',
        'version': '1.0.2',
        'author': 'Graphstead Community',
        'category': 'editor',
        'icon': 'i:focus',
        'verified': True,
        'default_enabled': False,
        'name': {'ko': '집중 글쓰기 모드', 'en': 'Focus Writing Mode'},
        'description': {
            'ko': '양쪽 사이드바와 부가 UI를 한 번에 숨겨 글쓰기에만 몰입하는 젠(Zen) 모드를 제공합니다.',
            'en': 'Toggle a distraction-free Zen writing mode that hides sidebars and softens surrounding chrome.',
        },
        'capabilities': ['command_palette', 'topbar_action'],
        'default_settings': {},
    },
]

CATALOG_BY_ID = {item['id']: item for item in MARKETPLACE_CATALOG}


def migrate_plugins(c):
    c.execute('SELECT pg_advisory_xact_lock(%s)', (POLICY_LOCK,))
    c.execute("""
      CREATE TABLE IF NOT EXISTS workspace_plugins(
        workspace_id uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
        plugin_id text NOT NULL,
        enabled boolean NOT NULL DEFAULT true,
        version text NOT NULL DEFAULT '1.0.0',
        source text NOT NULL CHECK(source IN ('marketplace','custom')),
        manifest jsonb NOT NULL DEFAULT '{}'::jsonb,
        settings jsonb NOT NULL DEFAULT '{}'::jsonb,
        installed_by uuid REFERENCES app_users(id),
        installed_at timestamptz NOT NULL DEFAULT now(),
        PRIMARY KEY(workspace_id, plugin_id)
      );
      CREATE INDEX IF NOT EXISTS workspace_plugins_ws_idx ON workspace_plugins(workspace_id);
    """)


def validate_plugin_id(plugin_id: str) -> str:
    if not isinstance(plugin_id, str) or not PLUGIN_ID_RE.fullmatch(plugin_id):
        raise ValueError('Plugin ID must be 2–64 lowercase letters, digits, dots, underscores or hyphens')
    return plugin_id


def _validate_text(value):
    stack = [value]
    while stack:
        item = stack.pop()
        if isinstance(item, dict):
            stack.extend(item.keys())
            stack.extend(item.values())
        elif isinstance(item, list):
            stack.extend(item)
        elif isinstance(item, str) and '\x00' in item:
            raise ValueError('Invalid character in plugin data')


def validate_plugin_settings(settings) -> dict:
    if settings is None:
        return {}
    if not isinstance(settings, dict):
        raise ValueError('Plugin settings must be a JSON object')
    _validate_text(settings)
    encoded = json.dumps(settings, ensure_ascii=False)
    if len(encoded.encode('utf-8')) > 16384:
        raise ValueError('Plugin settings exceed 16 KiB')
    return settings


def validate_custom_manifest(manifest: dict) -> dict:
    if not isinstance(manifest, dict):
        raise ValueError('Custom plugin manifest must be a JSON object')
    _validate_text(manifest)
    pid = validate_plugin_id(manifest.get('id', ''))
    if pid in CATALOG_BY_ID:
        raise ValueError('Custom plugin ID conflicts with a marketplace plugin')
    name = manifest.get('name')
    if not isinstance(name, str) or not 1 <= len(name.strip()) <= 80:
        raise ValueError('Plugin name requires 1–80 characters')
    description = manifest.get('description', '')
    if not isinstance(description, str) or len(description) > 400:
        raise ValueError('Plugin description must be at most 400 characters')
    author = manifest.get('author', 'Custom')
    if not isinstance(author, str) or not 1 <= len(author.strip()) <= 64:
        raise ValueError('Plugin author requires 1–64 characters')
    version = manifest.get('version', '1.0.0')
    if not isinstance(version, str) or not re.fullmatch(r'[0-9A-Za-z._-]{1,24}', version):
        raise ValueError('Invalid plugin version')
    icon = manifest.get('icon', 'i:plugin')
    if not isinstance(icon, str) or len(icon) > 8:
        raise ValueError('Plugin icon must be a short emoji or symbol')
    category = manifest.get('category', 'custom')
    if category not in {'productivity', 'writing', 'editor', 'navigation', 'graph', 'ai', 'custom'}:
        raise ValueError('Unknown plugin category')

    commands_in = manifest.get('commands', [])
    if not isinstance(commands_in, list) or len(commands_in) > 20:
        raise ValueError('Plugin commands must be a list of at most 20 items')
    commands = []
    for cmd in commands_in:
        if not isinstance(cmd, dict):
            raise ValueError('Invalid command definition')
        cid = validate_plugin_id(cmd.get('id', ''))
        label = cmd.get('label')
        if not isinstance(label, str) or not 1 <= len(label.strip()) <= 80:
            raise ValueError('Command label requires 1–80 characters')
        action = cmd.get('action')
        if action not in {'insert_snippet', 'create_note', 'copy_rag_prompt'}:
            raise ValueError('Command action must be insert_snippet, create_note, or copy_rag_prompt')
        content = cmd.get('content', '')
        if not isinstance(content, str) or len(content) > 8192:
            raise ValueError('Command content must be a string up to 8192 characters')
        title_tpl = cmd.get('title', '')
        if not isinstance(title_tpl, str) or len(title_tpl) > 120:
            raise ValueError('Command title must be at most 120 characters')
        commands.append(
            {
                'id': cid,
                'label': label.strip(),
                'action': action,
                'content': content,
                'title': title_tpl.strip(),
            }
        )

    theme_vars_in = manifest.get('themeVars', {})
    if not isinstance(theme_vars_in, dict):
        raise ValueError('themeVars must be a JSON object')
    theme_vars = {}
    for k, v in theme_vars_in.items():
        if k not in SAFE_CSS_VARS:
            raise ValueError(f'Unsupported CSS variable: {k}')
        if not isinstance(v, str) or not SAFE_CSS_VAL_RE.fullmatch(v.strip()):
            raise ValueError(f'Invalid CSS value for {k}')
        theme_vars[k] = v.strip()

    clean = {
        'id': pid,
        'name': name.strip(),
        'description': description.strip(),
        'author': author.strip(),
        'version': version,
        'icon': icon or 'i:plugin',
        'category': category,
        'commands': commands,
        'themeVars': theme_vars,
    }
    if len(json.dumps(clean, ensure_ascii=False).encode('utf-8')) > 32768:
        raise ValueError('Custom plugin manifest exceeds 32 KiB')
    return clean


def _ensure_default_plugins(c, workspace_id: str):
    """Seed core built-in defaults once if a workspace has never configured plugins yet."""
    first = c.execute(
        'INSERT INTO workspace_plugin_initialization VALUES(%s) ON CONFLICT DO NOTHING RETURNING workspace_id',
        (workspace_id,),
    ).fetchone()
    if not first or c.execute('SELECT 1 FROM workspace_plugins WHERE workspace_id=%s LIMIT 1',(workspace_id,)).fetchone():
        return
    for item in MARKETPLACE_CATALOG:
        if item.get('default_enabled'):
            c.execute(
                """INSERT INTO workspace_plugins(workspace_id,plugin_id,enabled,version,source,manifest,settings)
                   VALUES(%s,%s,true,%s,'marketplace','{}'::jsonb,%s::jsonb)
                   ON CONFLICT DO NOTHING""",
                (workspace_id, item['id'], item['version'], json.dumps(item['default_settings'])),
            )


def _format_installed(row: dict) -> dict:
    pid = row['plugin_id']
    catalog_entry = CATALOG_BY_ID.get(pid)
    manifest = row['manifest'] if isinstance(row['manifest'], dict) else {}
    settings = row['settings'] if isinstance(row['settings'], dict) else {}
    return {
        'id': pid,
        'enabled': bool(row['enabled']),
        'version': row['version'],
        'source': row['source'],
        'settings': settings,
        'manifest': manifest if row['source'] == 'custom' else None,
        'catalog': catalog_entry,
        'installed_at': row['installed_at'],
    }


def _workspace_plugins(scope):
    wid = scope.principal.workspace_id
    with db() as c:
        scope.authenticate(c)
        membership = c.execute(
            'SELECT 1 FROM workspace_members WHERE workspace_id=%s AND user_id=%s FOR SHARE',
            (wid, scope.principal.user_id),
        ).fetchone()
        if not membership:
            raise HTTPException(403, 'Workspace membership required')
        _ensure_default_plugins(c, wid)
        return c.execute(
            'SELECT * FROM workspace_plugins WHERE workspace_id=%s ORDER BY installed_at ASC',
            (wid,),
        ).fetchall()


def register_plugins_api(app, current, write_guard):
    @app.get('/api/plugins/marketplace')
    def get_marketplace(row=Depends(current)):
        installed_rows = _workspace_plugins(row['scope'])
        installed_map = {r['plugin_id']: r for r in installed_rows}
        catalog = []
        for item in MARKETPLACE_CATALOG:
            inst = installed_map.get(item['id'])
            catalog.append(
                {
                    **item,
                    'installed': bool(inst),
                    'enabled': bool(inst['enabled']) if inst else False,
                    'settings': (inst['settings'] if inst and isinstance(inst['settings'], dict) else item['default_settings']),
                }
            )
        custom = [_format_installed(r) for r in installed_rows if r['source'] == 'custom']
        return {'catalog': catalog, 'custom': custom}

    @app.get('/api/plugins/installed')
    def get_installed_plugins(row=Depends(current)):
        rows = _workspace_plugins(row['scope'])
        return [_format_installed(r) for r in rows]

    @app.post('/api/plugins/install')
    def install_plugin(body: dict, row=Depends(write_guard)):
        scope = row['scope']
        wid = scope.principal.workspace_id
        if not isinstance(body, dict):
            raise ValueError('Invalid install payload')
        source = body.get('source', 'marketplace')
        if source == 'marketplace':
            pid = validate_plugin_id(body.get('plugin_id', ''))
            entry = CATALOG_BY_ID.get(pid)
            if not entry:
                raise HTTPException(404, 'Marketplace plugin not found')
            settings = validate_plugin_settings(body.get('settings', entry['default_settings']))
            with mutation(scope, False) as c:
                scope.can_create(c)
                rec = c.execute(
                    """INSERT INTO workspace_plugins(workspace_id,plugin_id,enabled,version,source,manifest,settings,installed_by)
                       VALUES(%s,%s,true,%s,'marketplace','{}'::jsonb,%s::jsonb,%s)
                       ON CONFLICT(workspace_id,plugin_id)
                       DO UPDATE SET enabled=true, version=excluded.version, settings=excluded.settings
                       RETURNING *""",
                    (wid, pid, entry['version'], json.dumps(settings), scope.principal.user_id),
                ).fetchone()
            return _format_installed(rec)

        if source == 'custom':
            manifest = validate_custom_manifest(body.get('manifest'))
            settings = validate_plugin_settings(body.get('settings', {}))
            with mutation(scope, False) as c:
                scope.can_create(c)
                rec = c.execute(
                    """INSERT INTO workspace_plugins(workspace_id,plugin_id,enabled,version,source,manifest,settings,installed_by)
                       VALUES(%s,%s,true,%s,'custom',%s::jsonb,%s::jsonb,%s)
                       ON CONFLICT(workspace_id,plugin_id)
                       DO UPDATE SET enabled=true, version=excluded.version, manifest=excluded.manifest, settings=excluded.settings
                       RETURNING *""",
                    (
                        wid,
                        manifest['id'],
                        manifest['version'],
                        json.dumps(manifest, ensure_ascii=False),
                        json.dumps(settings, ensure_ascii=False),
                        scope.principal.user_id,
                    ),
                ).fetchone()
            return _format_installed(rec)

        raise ValueError('source must be marketplace or custom')

    @app.put('/api/plugins/{plugin_id}')
    def update_plugin(plugin_id: str, body: dict, row=Depends(write_guard)):
        pid = validate_plugin_id(plugin_id)
        scope = row['scope']
        wid = scope.principal.workspace_id
        if not isinstance(body, dict):
            raise ValueError('Invalid plugin update payload')
        enabled = body.get('enabled')
        if enabled is not None and type(enabled) is not bool:
            raise ValueError('enabled must be a boolean')
        settings = body.get('settings')
        if settings is not None:
            settings = validate_plugin_settings(settings)
        with mutation(scope, False) as c:
            scope.can_create(c)
            cur = c.execute(
                'SELECT * FROM workspace_plugins WHERE workspace_id=%s AND plugin_id=%s',
                (wid, pid),
            ).fetchone()
            if not cur:
                raise HTTPException(404, 'Plugin not installed')
            next_enabled = cur['enabled'] if enabled is None else enabled
            next_settings = cur['settings'] if settings is None else settings
            rec = c.execute(
                """UPDATE workspace_plugins SET enabled=%s, settings=%s::jsonb
                   WHERE workspace_id=%s AND plugin_id=%s RETURNING *""",
                (next_enabled, json.dumps(next_settings, ensure_ascii=False), wid, pid),
            ).fetchone()
        return _format_installed(rec)

    @app.delete('/api/plugins/{plugin_id}')
    def uninstall_plugin(plugin_id: str, row=Depends(write_guard)):
        pid = validate_plugin_id(plugin_id)
        scope = row['scope']
        wid = scope.principal.workspace_id
        with mutation(scope, False) as c:
            scope.can_create(c)
            deleted = c.execute(
                'DELETE FROM workspace_plugins WHERE workspace_id=%s AND plugin_id=%s RETURNING plugin_id',
                (wid, pid),
            ).fetchone()
            if not deleted:
                raise HTTPException(404, 'Plugin not installed')
        return {'ok': True}
