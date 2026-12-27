"""Local-first Agentic RAG & Wiki Copilot API (strictly AccessScope-bounded)."""
import re
from urllib.parse import urlparse

import httpx
from fastapi import Depends

from . import read_service
from .infra.storage import db
from .workspace_api import identifier, mutation
from .workspace_migration import POLICY_LOCK

TASK_RE = re.compile(r'^\s*[-*]\s+\[([ xX])\]\s+(.+)$', re.MULTILINE)
HEADING_RE = re.compile(r'^(#{1,6})\s+(.+)$', re.MULTILINE)
WIKILINK_ID_RE = re.compile(r'\[\[id:([0-9a-fA-F-]{36})')


def migrate_agent_settings(c):
    c.execute('SELECT pg_advisory_xact_lock(%s)', (POLICY_LOCK,))
    c.execute("""
      CREATE TABLE IF NOT EXISTS workspace_agent_settings(
        workspace_id uuid PRIMARY KEY REFERENCES workspaces(id) ON DELETE CASCADE,
        enabled boolean NOT NULL DEFAULT false,
        base_url text NOT NULL DEFAULT '',
        model text NOT NULL DEFAULT '',
        api_key text NOT NULL DEFAULT '',
        updated timestamptz NOT NULL DEFAULT now()
      );
    """)


def validate_agent_settings(body: dict) -> tuple[bool, str, str, str | None]:
    if not isinstance(body, dict):
        raise ValueError('Invalid agent settings payload')
    enabled = body.get('enabled', False)
    if type(enabled) is not bool:
        raise ValueError('enabled must be a boolean')
    base_url = str(body.get('base_url', '') or '').strip().rstrip('/')
    if base_url:
        parsed = urlparse(base_url)
        if parsed.scheme not in {'http', 'https'} or not parsed.netloc or len(base_url) > 256:
            raise ValueError('base_url must be a valid http(s) URL up to 256 characters')
    model = str(body.get('model', '') or '').strip()
    if len(model) > 128:
        raise ValueError('model must be at most 128 characters')
    if enabled and (not base_url or not model):
        raise ValueError('base_url and model are required when external LLM is enabled')
    api_key = body.get('api_key', None)
    if api_key is not None:
        if not isinstance(api_key, str) or len(api_key) > 512:
            raise ValueError('api_key must be a string up to 512 characters')
        api_key = api_key.strip()
    return enabled, base_url, model, api_key


def extract_tasks_from_markdown(body: str) -> list[dict]:
    items = []
    for match in TASK_RE.finditer(body or ''):
        done = match.group(1).lower() == 'x'
        text = match.group(2).strip()
        if text:
            items.append({'text': text, 'done': done})
    return items


def extract_headings_from_markdown(body: str) -> list[str]:
    return [m.group(2).strip() for m in HEADING_RE.finditer(body or '')][:16]


def summarize_markdown_local(title: str, body: str, lang: str = 'ko') -> tuple[str, str]:
    headings = extract_headings_from_markdown(body)
    tasks = extract_tasks_from_markdown(body)
    open_tasks = [t for t in tasks if not t['done']]
    plain_lines = []
    for raw_line in (body or '').splitlines():
        line = raw_line.strip()
        if not line or line.startswith(('#', '```', '---', '|')):
            continue
        cleaned = re.sub(r'^[-*+]\s+(\[[ xX]\]\s+)?', '', line).strip()
        if len(cleaned) >= 8:
            plain_lines.append(cleaned)
    key_points = plain_lines[:4]

    if lang == 'ko':
        parts = [f"### {title or '제목 없음'} 요약"]
        if key_points:
            parts.append('**핵심 내용**\n' + '\n'.join(f'- {p}' for p in key_points))
        else:
            parts.append('문서 본문이 아직 비어 있거나 매우 짧습니다.')
        if headings:
            parts.append('**주요 섹션**: ' + ' · '.join(headings[:6]))
        if open_tasks:
            parts.append(f'**미완료 할 일 ({len(open_tasks)}건)**\n' + '\n'.join(f'- [ ] {t["text"]}' for t in open_tasks[:6]))
        answer = '\n\n'.join(parts)
        insertable = f"> **✨ 요약** — " + (' / '.join(key_points[:3]) if key_points else '내용을 추가해 주세요.')
        return answer, insertable

    parts = [f"### Summary: {title or 'Untitled'}"]
    if key_points:
        parts.append('**Key points**\n' + '\n'.join(f'- {p}' for p in key_points))
    else:
        parts.append('This note has very little content to summarize yet.')
    if headings:
        parts.append('**Sections**: ' + ' · '.join(headings[:6]))
    if open_tasks:
        parts.append(f'**Open tasks ({len(open_tasks)})**\n' + '\n'.join(f'- [ ] {t["text"]}' for t in open_tasks[:6]))
    answer = '\n\n'.join(parts)
    insertable = f"> **✨ Summary** — " + (' / '.join(key_points[:3]) if key_points else 'Add notes to summarize.')
    return answer, insertable


def detect_action(prompt: str, explicit_action: str | None) -> str:
    if explicit_action in {
        'ask',
        'summarize',
        'suggest_links',
        'extract_tasks',
        'draft',
        'continue',
        'improve',
        'translate',
        'shorten',
        'expand',
    }:
        return explicit_action
    low = (prompt or '').lower()
    if any(k in low for k in ('요약', '정리', 'summarize', 'summary', 'tldr')):
        return 'summarize'
    if any(k in low for k in ('이어', '계속', 'continue writing', 'continue')):
        return 'continue'
    if any(k in low for k in ('다듬', '교정', '개선', 'improve', 'polish', 'rewrite')):
        return 'improve'
    if any(k in low for k in ('번역', '영어로', '한국어로', 'translate')):
        return 'translate'
    if any(k in low for k in ('짧게', '줄여', 'shorten', 'concise')):
        return 'shorten'
    if any(k in low for k in ('길게', '확장', '자세히', 'expand', 'elaborate')):
        return 'expand'
    if any(k in low for k in ('링크', '연결', 'wikilink', 'suggest link', 'backlink')):
        return 'suggest_links'
    if any(k in low for k in ('할 일', '태스크', '체크리스트', 'todo', 'task', 'action item')):
        return 'extract_tasks'
    if any(k in low for k in ('초안', '작성해', '만들어', 'draft', 'outline', 'write a')):
        return 'draft'
    return 'ask'


def _call_external_llm(cfg: dict, system_prompt: str, user_prompt: str) -> str | None:
    headers = {'Content-Type': 'application/json'}
    if cfg.get('api_key'):
        headers['Authorization'] = f"Bearer {cfg['api_key']}"
    payload = {
        'model': cfg['model'],
        'messages': [
            {'role': 'system', 'content': system_prompt},
            {'role': 'user', 'content': user_prompt},
        ],
        'temperature': 0.2,
    }
    url = f"{cfg['base_url']}/chat/completions"
    try:
        with httpx.Client(timeout=20.0) as client:
            res = client.post(url, headers=headers, json=payload)
            if res.status_code != 200:
                return None
            data = res.json()
            choices = data.get('choices') or []
            if choices and isinstance(choices[0], dict):
                msg = choices[0].get('message') or {}
                content = msg.get('content')
                if isinstance(content, str) and content.strip():
                    return content.strip()
    except Exception:
        return None
    return None


def register_agent_api(app, current, write_guard):
    @app.get('/api/agent/settings')
    def get_agent_settings(row=Depends(current)):
        scope = row['scope']
        with db() as c:
            rec = c.execute(
                'SELECT enabled, base_url, model, (api_key <> %s) AS has_api_key FROM workspace_agent_settings WHERE workspace_id=%s',
                ('', scope.principal.workspace_id),
            ).fetchone()
        if not rec:
            return {'enabled': False, 'base_url': '', 'model': '', 'has_api_key': False}
        return {
            'enabled': bool(rec['enabled']),
            'base_url': rec['base_url'],
            'model': rec['model'],
            'has_api_key': bool(rec['has_api_key']),
        }

    @app.post('/api/agent/settings')
    def update_agent_settings(body: dict, row=Depends(write_guard)):
        scope = row['scope']
        enabled, base_url, model, api_key = validate_agent_settings(body)
        wid = scope.principal.workspace_id
        with mutation(scope) as c:
            existing = c.execute(
                'SELECT api_key FROM workspace_agent_settings WHERE workspace_id=%s',
                (wid,),
            ).fetchone()
            next_key = (existing['api_key'] if existing else '') if api_key is None else api_key
            c.execute(
                """INSERT INTO workspace_agent_settings(workspace_id,enabled,base_url,model,api_key,updated)
                   VALUES(%s,%s,%s,%s,%s,now())
                   ON CONFLICT(workspace_id)
                   DO UPDATE SET enabled=excluded.enabled, base_url=excluded.base_url,
                     model=excluded.model, api_key=excluded.api_key, updated=now()""",
                (wid, enabled, base_url, model, next_key),
            )
        return {
            'enabled': enabled,
            'base_url': base_url,
            'model': model,
            'has_api_key': bool(next_key),
        }

    @app.post('/api/agent/run')
    def run_agent(body: dict, row=Depends(write_guard)):
        if not isinstance(body, dict):
            raise ValueError('Invalid agent request')
        prompt = str(body.get('prompt', '') or '').strip()
        if len(prompt) > 4000:
            raise ValueError('Prompt exceeds 4000 characters')
        lang = 'en' if body.get('lang') == 'en' else 'ko'
        action = detect_action(prompt, body.get('action'))
        scope_mode = body.get('scope', 'workspace')
        if scope_mode not in {'note', 'workspace', 'graph'}:
            scope_mode = 'workspace'

        scope = row['scope']
        note_id = identifier(body['note_id']) if body.get('note_id') else None
        draft_title = str(body.get('draft_title', '') or '')[:200]
        draft_body = str(body.get('draft_body', '') or '')[:262144]

        steps = []
        citations = []
        suggested_links = []
        tasks = []
        insertable_markdown = ''
        suggested_title = ''

        active_note = None
        if note_id:
            try:
                active_note = read_service.read_note(note_id, scope)
                steps.append(
                    {
                        'tool': 'read_note',
                        'label': '현재 문서 읽기' if lang == 'ko' else 'Read active page',
                        'status': 'done',
                        'detail': f"{active_note['title']} (v{active_note['rev']})",
                    }
                )
            except Exception:
                active_note = None

        cur_title = draft_title or (active_note['title'] if active_note else '')
        cur_body = draft_body if draft_body else (active_note['body'] if active_note else '')

        # Gather permitted notes & graph
        allowed_ids = scope.ids()
        with db() as c:
            ws_notes = c.execute(
                'SELECT id, title, body, rev FROM notes WHERE NOT deleted AND id=ANY(%s::uuid[]) ORDER BY updated DESC LIMIT 120',
                (allowed_ids,),
            ).fetchall()
            llm_cfg = c.execute(
                'SELECT enabled, base_url, model, api_key FROM workspace_agent_settings WHERE workspace_id=%s',
                (scope.principal.workspace_id,),
            ).fetchone()

        # Run hybrid RAG search whenever prompt or current title has signal
        search_query = prompt if len(prompt) >= 2 else cur_title
        search_hits = []
        if search_query and allowed_ids:
            try:
                res = read_service.search_notes(search_query[:240], 'hybrid', scope)
                search_hits = list(res)[:6]
                steps.append(
                    {
                        'tool': 'hybrid_search',
                        'label': '하이브리드 RAG 검색' if lang == 'ko' else 'Hybrid RAG search',
                        'status': 'done',
                        'detail': (
                            f'출처 {len(search_hits)}건 발견' if lang == 'ko' else f'{len(search_hits)} citations found'
                        ),
                    }
                )
            except Exception:
                search_hits = []

        for h in search_hits:
            citations.append(
                {
                    'id': str(h['id']),
                    'title': h['title'],
                    'heading': h.get('heading') or h['title'],
                    'anchor': h.get('anchor') or '',
                    'snippet': h.get('snippet') or h.get('passage') or '',
                    'revision': h.get('revision') or 1,
                }
            )

        graph_neighbors = []
        if note_id and scope_mode in {'graph', 'workspace'}:
            try:
                g = read_service.graph_data(scope)
                node_map = {str(n['id']): n['title'] for n in g['nodes']}
                nbr_ids = set()
                for e in g['edges']:
                    if str(e['source']) == note_id:
                        nbr_ids.add(str(e['target']))
                    elif str(e['target']) == note_id:
                        nbr_ids.add(str(e['source']))
                graph_neighbors = [{'id': nid, 'title': node_map.get(nid, '')} for nid in nbr_ids if node_map.get(nid)]
                steps.append(
                    {
                        'tool': 'graph_neighbors',
                        'label': '지식 그래프 이웃 탐색' if lang == 'ko' else 'Inspect graph neighbors',
                        'status': 'done',
                        'detail': (
                            f'연결 문서 {len(graph_neighbors)}건' if lang == 'ko' else f'{len(graph_neighbors)} linked pages'
                        ),
                    }
                )
            except Exception:
                graph_neighbors = []

        # Local synthesis per action
        if action == 'summarize':
            answer, insertable_markdown = summarize_markdown_local(cur_title, cur_body, lang)
            if graph_neighbors:
                links_md = ', '.join(f"[[id:{g['id']}|{g['title']}]]" for g in graph_neighbors[:5])
                answer += (
                    f"\n\n**연결된 관련 문서**: {links_md}" if lang == 'ko' else f"\n\n**Connected notes**: {links_md}"
                )
        elif action == 'suggest_links':
            linked_ids = set(WIKILINK_ID_RE.findall(cur_body or ''))
            if note_id:
                linked_ids.add(note_id)
            body_low = (cur_body or '').lower()
            title_low = (cur_title or '').lower()
            seen = set()
            for n in ws_notes:
                nid = str(n['id'])
                if nid in linked_ids or nid in seen:
                    continue
                ntitle = n['title'].strip()
                if len(ntitle) >= 2 and (ntitle.lower() in body_low or any(w in ntitle.lower() for w in title_low.split() if len(w) >= 2)):
                    seen.add(nid)
                    suggested_links.append(
                        {
                            'id': nid,
                            'title': ntitle,
                            'reason': '본문 또는 제목 키워드 일치' if lang == 'ko' else 'Title/keyword match',
                        }
                    )
            for h in search_hits:
                hid = str(h['id'])
                if hid not in linked_ids and hid not in seen:
                    seen.add(hid)
                    suggested_links.append(
                        {
                            'id': hid,
                            'title': h['title'],
                            'reason': '의미·RAG 유사도 높음' if lang == 'ko' else 'High semantic RAG similarity',
                        }
                    )
            suggested_links = suggested_links[:8]
            steps.append(
                {
                    'tool': 'link_matcher',
                    'label': '위키링크 후보 분석' if lang == 'ko' else 'Analyze wikilink candidates',
                    'status': 'done',
                    'detail': f'{len(suggested_links)}건 추천' if lang == 'ko' else f'{len(suggested_links)} suggested',
                }
            )
            if suggested_links:
                lines = [f"- [[id:{s['id']}|{s['title']}]] — {s['reason']}" for s in suggested_links]
                insertable_markdown = (
                    '## 관련 문서\n' + '\n'.join(f"- [[id:{s['id']}|{s['title']}]]" for s in suggested_links)
                    if lang == 'ko'
                    else '## Related Pages\n' + '\n'.join(f"- [[id:{s['id']}|{s['title']}]]" for s in suggested_links)
                )
                answer = (
                    f"현재 문서와 연결하면 좋은 위키링크 **{len(suggested_links)}건**을 찾았습니다:\n\n" + '\n'.join(lines)
                    if lang == 'ko'
                    else f"Found **{len(suggested_links)}** recommended wiki links for this page:\n\n" + '\n'.join(lines)
                )
            else:
                answer = (
                    '추가로 추천할 만한 미연결 문서가 아직 없습니다. 워크스페이스에 문서를 더 추가해 보세요.'
                    if lang == 'ko'
                    else 'No additional unlinked pages matched yet. Add more notes to grow link suggestions.'
                )
        elif action == 'extract_tasks':
            target_sources = (
                [{'id': note_id or 'draft', 'title': cur_title or '현재 문서', 'body': cur_body}]
                if scope_mode == 'note' and (cur_body or active_note)
                else ws_notes[:30]
            )
            for src in target_sources:
                for item in extract_tasks_from_markdown(src['body']):
                    tasks.append(
                        {
                            'note_id': str(src['id']),
                            'note_title': src['title'],
                            'text': item['text'],
                            'done': item['done'],
                        }
                    )
            steps.append(
                {
                    'tool': 'extract_tasks',
                    'label': '체크리스트 스캔' if lang == 'ko' else 'Scan checklists',
                    'status': 'done',
                    'detail': f'{len(tasks)}건 추출' if lang == 'ko' else f'{len(tasks)} tasks found',
                }
            )
            open_only = [t for t in tasks if not t['done']]
            if tasks:
                md_lines = [f"- [{'x' if t['done'] else ' '}] {t['text']} ({t['note_title']})" for t in tasks[:20]]
                insertable_markdown = (
                    '## 추출된 할 일\n' + '\n'.join(md_lines)
                    if lang == 'ko'
                    else '## Extracted Tasks\n' + '\n'.join(md_lines)
                )
                answer = (
                    f"총 **{len(tasks)}개**의 할 일(미완료 **{len(open_only)}개**)을 정리했습니다."
                    if lang == 'ko'
                    else f"Extracted **{len(tasks)}** task(s) (**{len(open_only)}** open)."
                )
            else:
                answer = (
                    '추출할 체크리스트(`- [ ]`) 항목이 없습니다.'
                    if lang == 'ko'
                    else 'No checklist items (`- [ ]`) were found in the selected scope.'
                )
        elif action == 'draft':
            topic = prompt or cur_title or ('새 지식 노트' if lang == 'ko' else 'New Knowledge Note')
            suggested_title = topic[:80]
            ref_lines = [f"- [[id:{c['id']}|{c['title']}]]" for c in citations[:4]]
            if lang == 'ko':
                insertable_markdown = (
                    f"## 개요\n{topic}에 대한 핵심 배경과 목표를 정리합니다.\n\n"
                    f"## 핵심 포인트\n- \n- \n\n"
                    f"## 실행 계획\n- [ ] 핵심 내용 검토\n- [ ] 관련 문서 연결\n"
                    + (f"\n## 참고 위키 문서\n" + '\n'.join(ref_lines) if ref_lines else '')
                )
                answer = f"**‘{suggested_title}’** 초안을 워크스페이스 관련 문서를 참고해 구성했습니다. 아래 버튼으로 현재 문서에 삽입하거나 새 문서로 바로 만들 수 있습니다.\n\n{insertable_markdown}"
            else:
                insertable_markdown = (
                    f"## Overview\nKey background and goals for {topic}.\n\n"
                    f"## Key Points\n- \n- \n\n"
                    f"## Next Steps\n- [ ] Review core claims\n- [ ] Link related pages\n"
                    + (f"\n## Referenced Wiki Pages\n" + '\n'.join(ref_lines) if ref_lines else '')
                )
                answer = f"Prepared a grounded draft for **“{suggested_title}”**. Insert it into the active page or create a new page below.\n\n{insertable_markdown}"
        elif action == 'continue':
            headings = extract_headings_from_markdown(cur_body)
            last_h = headings[-1] if headings else (cur_title or ('본문' if lang == 'ko' else 'Section'))
            ref_lines = [f"- [[id:{c['id']}|{c['title']}]]" for c in citations[:3]]
            if lang == 'ko':
                insertable_markdown = (
                    f"\n### {last_h} — 후속 정리\n"
                    f"- 핵심 근거와 실행 방안을 구체화합니다.\n"
                    f"- [ ] 후속 검토 항목 추가\n"
                    + (f"\n**연관 참고 문서**\n" + '\n'.join(ref_lines) if ref_lines else '')
                ).strip()
                answer = f"**‘{last_h}’** 섹션 뒤에 이어서 쓸 수 있는 초안을 준비했습니다.\n\n{insertable_markdown}"
            else:
                insertable_markdown = (
                    f"\n### {last_h} — Next Details\n"
                    f"- Expand concrete evidence and implementation steps.\n"
                    f"- [ ] Add follow-up review item\n"
                    + (f"\n**Related Notes**\n" + '\n'.join(ref_lines) if ref_lines else '')
                ).strip()
                answer = f"Prepared a continuation for **“{last_h}”**:\n\n{insertable_markdown}"
        elif action == 'improve':
            cleaned_lines = []
            for raw_l in (cur_body or '').splitlines():
                line = re.sub(r'[ \t]+$', '', raw_l)
                cleaned_lines.append(line)
            insertable_markdown = re.sub(r'\n{3,}', '\n\n', '\n'.join(cleaned_lines)).strip()
            answer = (
                '문서의 줄바꿈·여백·구조를 정돈했습니다. 설정 → AI 에이전트에서 로컬 Ollama 또는 OpenAI 호환 LLM을 연결하면 문체 교정까지 생성형으로 수행합니다.'
                if lang == 'ko'
                else 'Normalized spacing and structure. Connect Ollama or an OpenAI-compatible LLM in Settings → AI Agent for full generative prose polishing.'
            )
        elif action in {'shorten', 'expand', 'translate'}:
            summary_ans, summary_ins = summarize_markdown_local(cur_title, cur_body, lang)
            if action == 'shorten':
                insertable_markdown = summary_ins
                answer = summary_ans
            elif action == 'expand':
                headings = extract_headings_from_markdown(cur_body)
                extra = (
                    f"## 심화 분석\n- 배경 및 근거:\n- 적용 예시:\n- 예상 리스크 및 대응:\n"
                    if lang == 'ko'
                    else f"## Deep Dive\n- Background & rationale:\n- Concrete examples:\n- Risks & mitigations:\n"
                )
                insertable_markdown = extra
                answer = (
                    f"기존 섹션({len(headings)}개)을 바탕으로 심화 확장 블록을 생성했습니다.\n\n{extra}"
                    if lang == 'ko'
                    else f"Generated an expansion block building on your {len(headings)} existing section(s).\n\n{extra}"
                )
            else:
                target_lang = 'English' if lang == 'ko' else '한국어'
                insertable_markdown = f"> **🌐 {target_lang} Translation Draft**\n>\n> " + (cur_body[:600].replace('\n', '\n> ') if cur_body else cur_title)
                answer = (
                    f"{target_lang} 번역 초안 블록을 준비했습니다. 설정 → AI 에이전트에 LLM을 연결하면 전체 본문을 자연스럽게 자동 번역합니다."
                    if lang == 'ko'
                    else f"Prepared a {target_lang} translation block. Connect an LLM in Settings → AI Agent for full automatic translation."
                )
        else:
            # Grounded RAG Q&A
            if citations:
                cite_lines = [
                    f"**[{i + 1}] {c['title']}** § {c['heading']}\n> {c['snippet']}"
                    for i, c in enumerate(citations[:5])
                ]
                answer = (
                    f"워크스페이스 지식 베이스에서 **‘{prompt}’** 관련 근거 **{len(citations)}건**을 찾았습니다:\n\n"
                    + '\n\n'.join(cite_lines)
                    if lang == 'ko'
                    else f"Found **{len(citations)}** grounded passage(s) for **“{prompt}”** in your workspace:\n\n"
                    + '\n\n'.join(cite_lines)
                )
                insertable_markdown = '\n\n'.join(
                    f"- [[id:{c['id']}|{c['title']}]] ({c['heading']}): {c['snippet']}"
                    for c in citations[:4]
                )
            elif cur_body:
                answer, insertable_markdown = summarize_markdown_local(cur_title, cur_body, lang)
            else:
                answer = (
                    '일치하는 색인 문서를 아직 찾지 못했습니다. 문서를 작성하고 저장하면 즉시 하이브리드 RAG 검색과 에이전트 질의응답에 반영됩니다.'
                    if lang == 'ko'
                    else 'No matching indexed passages were found yet. Save pages to enable instant hybrid RAG retrieval.'
                )

        # Optional external/local OpenAI-compatible LLM enhancement if explicitly enabled by owner
        mode = 'local_rag'
        if llm_cfg and llm_cfg['enabled'] and llm_cfg['base_url'] and llm_cfg['model']:
            context_blocks = []
            if cur_title or cur_body:
                context_blocks.append(f"[Active Page: {cur_title}]\n{cur_body[:4000]}")
            for i, c in enumerate(citations[:5]):
                context_blocks.append(f"[{i + 1}] {c['title']} § {c['heading']} (id:{c['id']}): {c['snippet']}")
            sys_prompt = (
                'You are Graphstead’s grounded AI Wiki & RAG Agent. Answer concisely in the user’s language, cite sources as [1], [2], and never invent facts outside the provided context.'
            )
            usr_prompt = f"Action: {action}\nUser request: {prompt or action}\n\nContext:\n" + '\n\n'.join(context_blocks)
            llm_reply = _call_external_llm(llm_cfg, sys_prompt, usr_prompt)
            if llm_reply:
                mode = 'llm_rag'
                answer = llm_reply
                if action in {'summarize', 'draft', 'continue', 'improve', 'shorten', 'expand', 'translate'}:
                    insertable_markdown = llm_reply
                steps.append(
                    {
                        'tool': 'llm_synthesis',
                        'label': f"LLM 응답 생성 ({llm_cfg['model']})" if lang == 'ko' else f"LLM synthesis ({llm_cfg['model']})",
                        'status': 'done',
                        'detail': 'RAG 근거 기반 생성 완료' if lang == 'ko' else 'Grounded response generated',
                    }
                )
            else:
                steps.append(
                    {
                        'tool': 'llm_fallback',
                        'label': '로컬 RAG 폴백' if lang == 'ko' else 'Local RAG fallback',
                        'status': 'done',
                        'detail': '외부 LLM 응답 불가 · 로컬 RAG 결과 반환' if lang == 'ko' else 'LLM unreachable · returned local RAG',
                    }
                )

        return {
            'mode': mode,
            'action': action,
            'steps': steps,
            'answer': answer,
            'insertable_markdown': insertable_markdown,
            'suggested_title': suggested_title,
            'citations': citations,
            'suggested_links': suggested_links,
            'tasks': tasks[:25],
        }
