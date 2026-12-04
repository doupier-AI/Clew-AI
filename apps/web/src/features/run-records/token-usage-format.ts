import type {
  AnswerUsageReceipt,
  TokenUsageAmountStatus,
  TokenUsageCallItem,
  TokenUsageCallStatus,
  TokenUsageCategory,
  TokenUsageFundingSource,
  TokenUsagePeriodSummary,
  WebSearchExecutionRoute,
} from "@clew/capture-contracts";

export interface TokenCategoryMeta {
  id: TokenUsageCategory;
  label: string;
  shade: string;
  accentShade: string;
}

/** 6 graphite steps by default; 6 orange steps only on today or the hovered/selected day. */
export const TOKEN_CATEGORY_META: readonly TokenCategoryMeta[] = [
  { id: "chat", label: "聊天回答", shade: "#23282a", accentShade: "#e7793b" },
  { id: "explanation", label: "词条解释", shade: "#454b4e", accentShade: "#ec8f5a" },
  { id: "weak_marker", label: "弱标记", shade: "#686f73", accentShade: "#f1a67b" },
  { id: "translation", label: "文档翻译", shade: "#8c9397", accentShade: "#f5bd9c" },
  { id: "knowledge", label: "知识沉淀", shade: "#b2b8bc", accentShade: "#f9d3bd" },
  { id: "other", label: "其他/历史", shade: "#d4d9dc", accentShade: "#fce6d9" },
] as const;

const CATEGORY_MAP = new Map(TOKEN_CATEGORY_META.map((item) => [item.id, item]));

export function categoryLabel(category: TokenUsageCategory): string {
  return CATEGORY_MAP.get(category)?.label ?? "其他/历史";
}

export function formatExactTokens(value: number): string {
  return new Intl.NumberFormat("zh-Hans").format(Math.max(0, Math.round(value)));
}

export function formatCompactTokens(value: number): string {
  const n = Math.max(0, Math.round(value));
  if (n < 1_000) return String(n);
  if (n < 1_000_000) {
    const k = n / 1_000;
    const text = n >= 100_000 ? k.toFixed(0) : k.toFixed(1).replace(/\.0$/, "");
    return `${text}k`;
  }
  const m = (n / 1_000_000).toFixed(2).replace(/\.00$/, "").replace(/(\.\d)0$/, "$1");
  return `${m}M`;
}

export function formatCny(value: number): string {
  const safe = Number.isFinite(value) && value >= 0 ? value : 0;
  if (safe === 0) return "¥0.00";
  if (safe < 0.01) return `¥${safe.toFixed(4)}`;
  if (safe < 1) return `¥${safe.toFixed(3).replace(/(\.\d\d)0$/, "$1")}`;
  return `¥${safe.toFixed(2)}`;
}

export function formatUsd(value: number): string {
  const safe = Number.isFinite(value) && value >= 0 ? value : 0;
  if (safe === 0) return "$0.00";
  if (safe < 0.01) return `~$${safe.toFixed(4)}`;
  return `~$${safe.toFixed(2)}`;
}

export function formatAmountByStatus(input: {
  amountStatus: TokenUsageAmountStatus;
  amountCny?: number;
  amountUsd?: number;
}): string {
  if (input.amountStatus === "subscription") return "订阅内";
  if (input.amountStatus === "settled" && input.amountCny !== undefined) return formatCny(input.amountCny);
  if (input.amountStatus === "estimated" && input.amountUsd !== undefined) return formatUsd(input.amountUsd);
  return "金额未知";
}

export function formatReceiptSummaryAmount(receipt: AnswerUsageReceipt): string {
  const base = formatAmountByStatus(receipt);
  if (receipt.amountStatus === "settled" && receipt.hasUnknownAmount) {
    return `${base} · 含未知`;
  }
  if (receipt.amountStatus === "estimated" && receipt.hasUnknownAmount) {
    return `${base} · 含未知`;
  }
  return base;
}

export function formatPeriodPrimaryAmount(period: TokenUsagePeriodSummary, mode: "website" | "local"): string {
  if (period.callCount === 0) return mode === "website" ? "¥0.00" : "$0.00";
  if (period.settledCallCount > 0 && period.estimatedCallCount > 0) {
    return `${formatCny(period.settledCny)} + ${formatUsd(period.estimatedUsd)}`;
  }
  if (period.settledCallCount > 0) return formatCny(period.settledCny);
  if (period.estimatedCallCount > 0) return formatUsd(period.estimatedUsd);
  if (period.subscriptionCallCount > 0 && period.unknownAmountCallCount === 0) return "订阅内";
  return "金额未知";
}

export function formatPeriodAmountFootnote(period: TokenUsagePeriodSummary): string | undefined {
  const notes: string[] = [];
  if (period.unknownAmountCallCount > 0) notes.push(`含 ${period.unknownAmountCallCount} 次金额未知`);
  if (period.subscriptionCallCount > 0) notes.push(`含 ${period.subscriptionCallCount} 次订阅内`);
  return notes.length ? notes.join(" · ") : undefined;
}

const SUB_PURPOSE_LABELS: Record<string, string> = {
  direct_chat: "主回答",
  research_chat: "研究回答",
  research_body: "回答生成",
  material_research_final: "材料研究回答",
  material_research_planning: "材料规划",
  research_grounding: "引用落地",
  research_body_outline: "历史章节大纲",
  research_body_section: "历史章节展开",
  research_slice_annotation: "历史切片标注",
  answer_planning: "回答规划",
  citation_attribution: "引用归属",
  web_search_query: "搜索词改写",
  "deepseek-search": "网页搜索",
  "deepseek-fetch": "网页抓取",
  external_search: "外部搜索",
  node_context_title: "轮次标题",
  node_context_node_title: "节点命名",
  node_context_select: "上下文筛选",
  node_context_review: "上下文核对",
  session_titling: "会话标题",
  node_naming: "节点命名",
  occupation_context_selection: "背景筛选",
  term_preview: "词条解释",
  document_explanation: "文档解释",
  selection_explanation: "划词解释",
  term_marker_extraction: "弱标记识别",
  term_entity_verification: "概念核验",
  document_translation: "文档翻译",
  learning_memory: "记忆沉淀",
  learning_memory_selection: "记忆召回",
  knowledge_cloud_grouping: "知识聚类",
  document_parsing: "文档解析",
  capability_probe: "能力探测",
  diagnostic: "连接诊断",
};

export function formatSubPurpose(purpose: string, _category?: TokenUsageCategory): string {
  if (SUB_PURPOSE_LABELS[purpose]) return SUB_PURPOSE_LABELS[purpose];
  if (purpose.startsWith("node_context_")) return "上下文准备";
  if (purpose.startsWith("chapter_")) return "历史章节";
  return "其他调用";
}

export function formatCallStatus(status: TokenUsageCallStatus): string {
  return ({
    completed: "已完成",
    budget_stopped: "额度封顶停止",
    aborted_estimated: "已取消（按估结算）",
    started: "进行中",
    failed: "失败",
    rejected: "供应商拒绝",
    local_rejected: "本地拦截",
    unknown: "状态未知",
  } as const)[status];
}

export function formatFundingSource(source: TokenUsageFundingSource): string {
  return ({
    platform: "平台额度",
    personal: "个人 Key",
    subscription: "订阅通道",
    local: "本地直连",
    infrastructure: "基础设施",
  } as const)[source];
}

export function formatWebSearchRoute(route: WebSearchExecutionRoute | undefined): string {
  if (!route) return "—";
  return ({
    disabled: "未联网",
    provider_native: "供应商原生",
    tavily_context: "Tavily",
    external_context: "外部搜索",
  } as const)[route];
}

export function formatStageLabel(stage: string): string {
  return ({
    retrieving_knowledge: "检索知识库",
    requesting_model: "请求模型",
    calling_tool: "调用工具",
    searching_web: "搜索网页",
    preparing_web_context: "准备外部资料",
    generating_answer: "生成正文",
    validating_citations: "校验引用",
  } as Record<string, string>)[stage] ?? stage;
}

export function formatShortDate(dateKey: string): string {
  const parts = dateKey.split("-");
  if (parts.length !== 3) return dateKey;
  return `${Number(parts[1])}/${Number(parts[2])}`;
}

export function formatLedgerTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "—";
  return new Intl.DateTimeFormat("zh-Hans", {
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).format(date);
}

export function nodeHref(node: NonNullable<TokenUsageCallItem["node"]>): string {
  if (node.documentId && node.nodeId === node.sessionId) {
    return `/nodes/${encodeURIComponent(node.nodeId)}/documents/${encodeURIComponent(node.documentId)}`;
  }
  return `/nodes/${encodeURIComponent(node.nodeId)}`;
}
