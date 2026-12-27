import type { Backlink, EditorDocument, NoteSummary } from "../contracts/wiki";

export interface TemplateDef {
  id: string;
  icon: string;
  name: { ko: string; en: string };
  body: { ko: string; en: string };
}

export const BUILTIN_TEMPLATES: TemplateDef[] = [
  {
    id: "meeting",
    icon: "pen",
    name: { ko: "회의록", en: "Meeting Notes" },
    body: {
      ko: "## 회의 개요\n- 날짜: {{date}}\n- 참석자: \n\n## 안건\n- \n\n## 결정 사항\n- \n\n## 액션 아이템\n- [ ] \n",
      en: "## Overview\n- Date: {{date}}\n- Attendees: \n\n## Agenda\n- \n\n## Decisions\n- \n\n## Action Items\n- [ ] \n",
    },
  },
  {
    id: "zettelkasten",
    icon: "sense",
    name: { ko: "제텔카스텐 영구 메모", en: "Zettelkasten Note" },
    body: {
      ko: "## 핵심 아이디어\n> {{title}}의 핵심 명제를 한 문장으로 정리하세요.\n\n## 근거 및 맥락\n- \n\n## 연결된 노트\n- \n\n## 출처\n- ({{date}}) \n",
      en: "## Core Idea\n> Summarize the key claim of {{title}} in one sentence.\n\n## Evidence & Context\n- \n\n## Linked Notes\n- \n\n## References\n- ({{date}}) \n",
    },
  },
  {
    id: "project-spec",
    icon: "bolt",
    name: { ko: "프로젝트 기획서", en: "Project Spec" },
    body: {
      ko: "## 목표\n\n## 배경 및 문제 정의\n\n## 범위 (In / Out)\n- 포함: \n- 제외: \n\n## 마일스톤\n- [ ] 설계 완료 ({{date}})\n- [ ] 구현 및 검증\n",
      en: "## Objective\n\n## Problem & Context\n\n## Scope (In / Out)\n- In scope: \n- Out of scope: \n\n## Milestones\n- [ ] Design complete ({{date}})\n- [ ] Implementation & verification\n",
    },
  },
  {
    id: "rag-summary",
    icon: "spark",
    name: { ko: "RAG 지식 카드", en: "RAG Knowledge Card" },
    body: {
      ko: "## 요약\n\n## 핵심 개념\n- **개념 1**: \n\n## 자주 묻는 질문 (Q&A)\n- **Q.** \n  - **A.** \n\n## 메타데이터\n- 작성일: {{date}}\n",
      en: "## Summary\n\n## Key Concepts\n- **Concept 1**: \n\n## Q&A\n- **Q.** \n  - **A.** \n\n## Metadata\n- Date: {{date}}\n",
    },
  },
];

export function formatDailyTitle(format = "YYYY-MM-DD", prefix = "", date = new Date()): string {
  const yyyy = String(date.getFullYear());
  const mm = String(date.getMonth() + 1).padStart(2, "0");
  const dd = String(date.getDate()).padStart(2, "0");
  const base = (format || "YYYY-MM-DD")
    .replace(/YYYY/g, yyyy)
    .replace(/MM/g, mm)
    .replace(/DD/g, dd);
  return prefix ? `${prefix}${base}` : base;
}

export function renderTemplateString(
  template: string,
  vars: { title?: string; date?: Date } = {},
): string {
  const now = vars.date ?? new Date();
  const dateStr = formatDailyTitle("YYYY-MM-DD", "", now);
  const timeStr = `${String(now.getHours()).padStart(2, "0")}:${String(now.getMinutes()).padStart(2, "0")}`;
  return template
    .replace(/\{\{date\}\}/g, dateStr)
    .replace(/\{\{time\}\}/g, timeStr)
    .replace(/\{\{title\}\}/g, vars.title || "");
}

export function countMarkdownStats(markdown: string, wpm = 220) {
  const stripped = markdown
    .replace(/^---[\s\S]*?---\r?\n?/, "")
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/[#>*_`~\[\]()]/g, " ")
    .trim();
  const words = stripped ? stripped.split(/\s+/).filter(Boolean).length : 0;
  const chars = markdown.length;
  const readingMinutes = Math.max(1, Math.ceil(words / Math.max(80, wpm || 220)));
  return { words, chars, readingMinutes };
}

export interface TagCount {
  tag: string;
  count: number;
  noteIds: string[];
}

export function collectWorkspaceTags(
  notes: NoteSummary[],
  activeNoteId?: string | null,
  activeRaw?: string,
  activeAnnotationTags?: string[],
): TagCount[] {
  const map = new Map<string, Set<string>>();
  const add = (tag: string, noteId: string) => {
    const clean = tag.replace(/^#/, "").trim();
    if (!clean) return;
    if (!map.has(clean)) map.set(clean, new Set());
    map.get(clean)!.add(noteId);
  };
  for (const n of notes) {
    if (n.notebook && n.notebook !== "문서" && n.notebook !== "Pages") {
      add(n.notebook, n.id);
    }
    const titleTags = n.title.match(/#([A-Za-z0-9_\-가-힣]+)/g);
    if (titleTags) {
      for (const hit of titleTags) add(hit, n.id);
    }
  }
  if (activeNoteId && activeAnnotationTags) {
    for (const tag of activeAnnotationTags) add(tag, activeNoteId);
  }
  if (activeNoteId && activeRaw) {
    const bodyWithoutCode = activeRaw.replace(/```[\s\S]*?```/g, "");
    const matches = bodyWithoutCode.match(/(?:^|\s)#([A-Za-z0-9_\-가-힣]{2,40})/g);
    if (matches) {
      for (const m of matches) add(m.trim(), activeNoteId);
    }
  }
  return [...map.entries()]
    .map(([tag, ids]) => ({ tag, count: ids.size, noteIds: [...ids] }))
    .sort((a, b) => b.count - a.count || a.tag.localeCompare(b.tag));
}

export function buildStructuredRagPrompt(
  kind: "summarize" | "qa" | "wiki-refactor",
  lang: "ko" | "en",
  note: EditorDocument,
  body: string,
  backlinks: Backlink[],
): string {
  const title = note.title || (lang === "ko" ? "제목 없음" : "Untitled");
  const backlinksBlock = backlinks.length
    ? `\n\n## ${lang === "ko" ? "연결된 백링크 문서" : "Connected Backlinks"}\n` +
      backlinks
        .slice(0, 10)
        .map((b) => `- [[id:${b.id}|${b.title}]]: ${b.context || ""}`)
        .join("\n")
    : "";
  const context = `# ${title}\n> Source ID: ${note.id || "draft"} · Rev: v${note.rev}\n\n${body}${backlinksBlock}`;

  if (kind === "summarize") {
    return lang === "ko"
      ? `다음 위키 문서를 근거로 핵심 요약(3줄), 주요 개념, 후속 질문 3가지를 정리해 주세요. 문서에 없는 내용은 추측하지 마세요.\n\n---\n${context}`
      : `Based strictly on the following wiki note, provide a 3-bullet summary, key concepts, and 3 follow-up questions. Do not hallucinate outside the source.\n\n---\n${context}`;
  }
  if (kind === "qa") {
    return lang === "ko"
      ? `아래 Graphstead 지식 베이스 컨텍스트만 근거로 답변하고, 출처(Source ID/섹션)를 인용해 주세요.\n\n[질문을 여기에 입력하세요]\n\n---\n${context}`
      : `Answer strictly using the Graphstead knowledge context below and cite the Source ID/section.\n\n[Enter your question here]\n\n---\n${context}`;
  }
  return lang === "ko"
    ? `다음 문서를 Obsidian/Notion 스타일의 구조화된 LLM Wiki 페이지로 다듬고, 추가로 연결하면 좋은 [[위키링크]] 주제를 제안해 주세요.\n\n---\n${context}`
    : `Refactor the following note into a clean structured LLM Wiki page and suggest helpful [[wikilink]] topics to connect.\n\n---\n${context}`;
}
