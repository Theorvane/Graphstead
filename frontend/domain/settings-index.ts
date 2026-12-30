/** Pure permission-gated bilingual settings search index. */

export type SettingsTab =
  | "general"
  | "workspace"
  | "members"
  | "agent"
  | "embedding"
  | "voice"
  | "organization"
  | "mcp"
  | "admin";

export interface SettingsCapabilities {
  signedIn: boolean;
  member: boolean;
  edit: boolean;
  owner: boolean;
  global: boolean;
  legacy: boolean;
  manualWritable: boolean;
}

export type SettingGate = (cap: SettingsCapabilities) => boolean;

export const SETTINGS_INDEX = [
  {
    id: "general.language",
    tab: "general" as SettingsTab,
    nestedTab: undefined as "members" | "groups" | undefined,
    aliases: ["언어", "language", "한국어", "english", "locale"],
    gate: (c: SettingsCapabilities) => c.signedIn,
  },
  {
    id: "general.theme",
    tab: "general" as SettingsTab,
    nestedTab: undefined,
    aliases: ["테마", "외관", "다크", "라이트", "theme", "appearance", "dark", "light"],
    gate: (c: SettingsCapabilities) => c.signedIn,
  },
  {
    id: "general.designSystem",
    tab: "general" as SettingsTab,
    nestedTab: undefined,
    aliases: [
      "디자인 시스템",
      "디자인시스템",
      "디자인",
      "design system",
      "design",
      "테마",
      "외관",
      "theme",
      "appearance",
    ],
    gate: (c: SettingsCapabilities) => c.signedIn,
  },
  {
    id: "general.awareness",
    tab: "general" as SettingsTab,
    nestedTab: undefined,
    aliases: [
      "프레즌스",
      "커서",
      "표시 이름",
      "공동 편집",
      "동기화",
      "presence",
      "awareness",
      "cursor",
      "display name",
      "collaboration",
      "opt out",
      "opt-out",
    ],
    gate: (c: SettingsCapabilities) => c.signedIn,
  },
  {
    id: "workspace.name",
    tab: "workspace" as SettingsTab,
    nestedTab: undefined,
    aliases: ["이름", "워크스페이스 이름", "name", "rename", "title"],
    gate: (c: SettingsCapabilities) => c.owner,
  },
  {
    id: "workspace.id",
    tab: "workspace" as SettingsTab,
    nestedTab: undefined,
    aliases: ["식별자", "아이디", "id", "copy id", "uuid"],
    gate: (c: SettingsCapabilities) => c.member,
  },
  {
    id: "workspace.switch",
    tab: "workspace" as SettingsTab,
    nestedTab: undefined,
    aliases: ["전환", "바꾸기", "switch", "workspace"],
    gate: (c: SettingsCapabilities) => c.member,
  },
  {
    id: "workspace.create",
    tab: "workspace" as SettingsTab,
    nestedTab: undefined,
    aliases: ["생성", "새 워크스페이스", "create", "new"],
    gate: (c: SettingsCapabilities) => c.signedIn,
  },
  {
    id: "workspace.import",
    tab: "workspace" as SettingsTab,
    nestedTab: undefined,
    aliases: ["가져오기", "업로드", "import", "markdown", "zip"],
    gate: (c: SettingsCapabilities) => c.edit,
  },
  {
    id: "workspace.export",
    tab: "workspace" as SettingsTab,
    nestedTab: undefined,
    aliases: ["내보내기", "백업", "export", "zip", "download"],
    gate: (c: SettingsCapabilities) => c.member,
  },
  {
    id: "workspace.sidebar",
    tab: "workspace" as SettingsTab,
    nestedTab: undefined,
    aliases: ["사이드바", "즐겨찾기", "순서", "sidebar", "favorites", "sections"],
    gate: (c: SettingsCapabilities) => c.member,
  },
  {
    id: "workspace.recent",
    tab: "workspace" as SettingsTab,
    nestedTab: undefined,
    aliases: ["최근", "최근 기록", "recent", "history", "clear"],
    gate: (c: SettingsCapabilities) => c.member,
  },
  {
    id: "workspace.landing",
    tab: "workspace" as SettingsTab,
    nestedTab: undefined,
    aliases: ["시작", "시작 페이지", "홈", "landing", "home", "start"],
    gate: (c: SettingsCapabilities) => c.member,
  },
  {
    id: "members.invite",
    tab: "members" as SettingsTab,
    nestedTab: "members",
    aliases: ["초대", "링크", "invite", "link", "share"],
    gate: (c: SettingsCapabilities) => c.owner,
  },
  {
    id: "members.roles",
    tab: "members" as SettingsTab,
    nestedTab: "members",
    aliases: ["사람", "멤버", "권한", "역할", "role", "permissions", "members", "people"],
    gate: (c: SettingsCapabilities) => c.owner,
  },
  {
    id: "members.groups",
    tab: "members" as SettingsTab,
    nestedTab: "groups",
    aliases: ["그룹", "팀", "group", "groups", "team"],
    gate: (c: SettingsCapabilities) => c.owner,
  },
  {
    id: "agent.provider",
    tab: "agent" as SettingsTab,
    nestedTab: undefined,
    aliases: [
      "공급자",
      "제공자",
      "호환 제공자",
      "프로바이더",
      "연결",
      "api key",
      "ai",
      "llm",
      "provider",
      "codex",
      "ollama",
      "openai",
      "gemini",
    ],
    gate: (c: SettingsCapabilities) => c.member,
  },
  {
    id: "embedding.config",
    tab: "embedding" as SettingsTab,
    nestedTab: undefined,
    aliases: [
      "임베딩",
      "벡터",
      "모델",
      "차원",
      "embedding",
      "vector",
      "minilm",
      "iamrouter",
      "openai-compatible",
      "api key",
      "model",
      "dimension",
    ],
    gate: (c: SettingsCapabilities) => c.owner,
  },
  {
    id: "voice.config",
    tab: "voice" as SettingsTab,
    nestedTab: undefined,
    aliases: [
      "음성",
      "받아쓰기",
      "전사",
      "회의",
      "녹음",
      "회의록",
      "화자",
      "화자 분리",
      "voice",
      "dictation",
      "STT",
      "meeting",
      "meetings",
      "recording",
      "meeting recording",
      "diarization",
      "speaker",
      "audio",
      "deepgram",
    ],
    gate: (c: SettingsCapabilities) => c.owner,
  },
  {
    id: "organization.local",
    tab: "organization" as SettingsTab,
    nestedTab: undefined,
    aliases: ["자동 정리", "로컬", "local", "organization", "auto"],
    gate: (c: SettingsCapabilities) => c.legacy,
  },
  {
    id: "organization.jev",
    tab: "organization" as SettingsTab,
    nestedTab: undefined,
    aliases: ["jev", "연동", "분류", "external"],
    gate: (c: SettingsCapabilities) => c.legacy,
  },
  {
    id: "organization.egress",
    tab: "organization" as SettingsTab,
    nestedTab: undefined,
    aliases: ["외부 전송", "egress", "source", "privacy"],
    gate: (c: SettingsCapabilities) => c.legacy,
  },
  {
    id: "organization.manual",
    tab: "organization" as SettingsTab,
    nestedTab: undefined,
    aliases: ["태그", "카테고리", "수동", "tags", "categories", "manual"],
    gate: (c: SettingsCapabilities) => c.manualWritable,
  },
  {
    id: "organization.reindex",
    tab: "organization" as SettingsTab,
    nestedTab: undefined,
    aliases: ["색인", "재색인", "reindex", "search", "index"],
    gate: (c: SettingsCapabilities) => c.edit,
  },
  {
    id: "mcp.issue",
    tab: "mcp" as SettingsTab,
    nestedTab: undefined,
    aliases: ["토큰", "mcp", "token", "발급", "api"],
    gate: (c: SettingsCapabilities) => c.member,
  },
  {
    id: "mcp.scope",
    tab: "mcp" as SettingsTab,
    nestedTab: undefined,
    aliases: ["범위", "권한", "mcp", "scope", "permissions"],
    gate: (c: SettingsCapabilities) => c.member,
  },
  {
    id: "admin.signup",
    tab: "admin" as SettingsTab,
    nestedTab: undefined,
    aliases: ["회원가입", "가입", "등록", "signup", "registration", "admin"],
    gate: (c: SettingsCapabilities) => c.global,
  },
  {
    id: "admin.users",
    tab: "admin" as SettingsTab,
    nestedTab: undefined,
    aliases: ["사용자", "계정", "비활성", "users", "accounts", "admin"],
    gate: (c: SettingsCapabilities) => c.global,
  },
] as const;

export type SettingEntry = (typeof SETTINGS_INDEX)[number];
export type SettingId = SettingEntry["id"];

function normalize(value: string): string {
  return value.normalize("NFC").trim().toLowerCase();
}

export function allowedSettings(cap: SettingsCapabilities): SettingEntry[] {
  return SETTINGS_INDEX.filter((entry) => entry.gate(cap));
}

export interface SettingSearchLabels {
  label: string;
  tabLabel: string;
  extra?: readonly string[];
}

export function searchSettings(
  query: string,
  cap: SettingsCapabilities,
  labels: Record<SettingId, SettingSearchLabels>,
): SettingEntry[] {
  const allowed = allowedSettings(cap);
  const terms = normalize(query).split(/\s+/).filter(Boolean);
  if (terms.length === 0) return allowed;

  const scored: { entry: SettingEntry; rank: number; order: number }[] = [];
  for (let i = 0; i < allowed.length; i++) {
    const entry = allowed[i];
    const info = labels[entry.id];
    const normLabel = normalize(info.label);
    const haystack = [
      normLabel,
      normalize(info.tabLabel),
      ...entry.aliases.map(normalize),
      ...(info.extra ?? []).map(normalize),
    ];
    const allMatch = terms.every((term) => haystack.some((field) => field.includes(term)));
    if (!allMatch) continue;
    const fullQuery = terms.join(" ");
    const rank = normLabel === fullQuery ? 0 : normLabel.startsWith(fullQuery) ? 1 : 2;
    scored.push({ entry, rank, order: i });
  }
  scored.sort((a, b) => a.rank - b.rank || a.order - b.order);
  return scored.map((s) => s.entry);
}
