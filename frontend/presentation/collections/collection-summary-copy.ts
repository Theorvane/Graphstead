/** Localized copy for collection numeric summary controls and the mobile sheet. */
import type { CollectionSummaryOp, CollectionSummarySelection } from "../../contracts/collections";

export interface CollectionSummaryCopy {
  summaries: string;
  summariesTitle: string;
  summariesDescription: string;
  scopeFiltered: string;
  scopeGroup: string;
  scopeExplanation: string;
  groupSummariesTitle: string;
  noNumeric: string;
  close: string;
  selectSummaryFor: (name: string) => string;
  valueLabel: (name: string, op: string, scope: string, value: string) => string;
  empty: string;
  emptyShort: string;
  none: string;
  sum: string;
  average: string;
  populatedCount: string;
  groupEmpty: string;
  groupChecked: string;
  groupUnchecked: string;
}

const EN: CollectionSummaryCopy = {
  summaries: "Summaries",
  summariesTitle: "Summaries",
  summariesDescription:
    "Choose which numeric totals appear in the footer. Totals follow active filters and search across every page of this view.",
  scopeFiltered: "Filtered view (all pages)",
  scopeGroup: "Group",
  scopeExplanation: "Totals include every matching row across all pages, not just this page.",
  groupSummariesTitle: "Group summaries",
  noNumeric: "No numeric properties are available in this view.",
  close: "Close summaries",
  selectSummaryFor: (name) => `${name} summary`,
  valueLabel: (name, op, scope, value) => `${name} ${op} (${scope}): ${value}`,
  empty: "No values",
  emptyShort: "—",
  none: "None",
  sum: "Sum",
  average: "Average",
  populatedCount: "Populated count",
  groupEmpty: "No value",
  groupChecked: "Checked",
  groupUnchecked: "Unchecked",
};

const KO: CollectionSummaryCopy = {
  summaries: "요약",
  summariesTitle: "요약",
  summariesDescription:
    "하단에 표시할 숫자 합계를 선택합니다. 합계는 현재 보기의 필터와 검색 조건에 맞는 모든 페이지를 기준으로 계산됩니다.",
  scopeFiltered: "필터된 보기(전체 페이지)",
  scopeGroup: "그룹",
  scopeExplanation: "이 페이지만이 아니라 모든 페이지에서 조건에 맞는 항목을 모두 합산합니다.",
  groupSummariesTitle: "그룹별 요약",
  noNumeric: "이 보기에 사용할 수 있는 숫자 속성이 없습니다.",
  close: "요약 닫기",
  selectSummaryFor: (name) => `${name} 요약`,
  valueLabel: (name, op, scope, value) => `${name} ${op} (${scope}): ${value}`,
  empty: "값 없음",
  emptyShort: "—",
  none: "없음",
  sum: "합계",
  average: "평균",
  populatedCount: "값 있는 항목 수",
  groupEmpty: "값 없음",
  groupChecked: "체크됨",
  groupUnchecked: "체크 안 됨",
};

export function summaryCopy(lang: "ko" | "en"): CollectionSummaryCopy {
  return lang === "en" ? EN : KO;
}

export function summaryOpLabel(
  copy: CollectionSummaryCopy,
  op: CollectionSummarySelection,
): string {
  if (op === "sum") return copy.sum;
  if (op === "avg") return copy.average;
  if (op === "populated_count") return copy.populatedCount;
  return copy.none;
}

export const SUMMARY_OP_OPTIONS: readonly CollectionSummarySelection[] = [
  "none",
  "sum",
  "avg",
  "populated_count",
];

export function isSummaryOp(value: unknown): value is CollectionSummaryOp {
  return value === "sum" || value === "avg" || value === "populated_count";
}
