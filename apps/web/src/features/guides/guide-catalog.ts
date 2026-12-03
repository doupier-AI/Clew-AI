import { FEATURE_GUIDE_IDS, type FeatureGuideId } from "@clew/capture-contracts";

export interface FeatureGuideMeta {
  id: FeatureGuideId;
  title: string;
  tagline: string;
  /** 媒体不可用或生产未配基址时的纯排版降级要点（2–3 条） */
  highlights: readonly string[];
  defaultPrimaryLabel: string;
  /** 暗场全屏空间（/knowledge、/map）弹窗挂载 .surface-dark */
  darkSurface: boolean;
}

export interface FeatureGuideMediaSources {
  webmUrl: string;
  mp4Url: string;
  posterUrl: string;
}

export interface ResolveFeatureGuideMediaOptions {
  /** 测试或显式覆写开发态回退策略；默认读取 import.meta.env.DEV */
  isDev?: boolean;
}

const GUIDE_META_BY_ID: Readonly<Record<FeatureGuideId, FeatureGuideMeta>> = {
  brain_cloud: {
    id: "brain_cloud",
    title: "三维脑云",
    tagline: "对话中经你消化沉淀下来的理解，会自动聚合成可探索的三维知识星图。",
    highlights: [
      "拖动旋转、滚轮缩放，按主题聚焦或搜索任意已沉淀的知识点。",
      "点击光点查看知识详情，随时回到原对话脉络或基于它发起新讨论。",
      "点击右下角脑云球或按 Esc，在工作区与脑云空间间平滑切换。",
    ],
    defaultPrimaryLabel: "知道了",
    darkSurface: true,
  },
  weak_marks: {
    id: "weak_marks",
    title: "弱标记与划词深挖",
    tagline: "点击回答中的浅下划线或划选任意片段，在当前页即时展开流式解释。",
    highlights: [
      "先看紧凑精讲，需要时一键「深度展开」查看完整推导与思考过程。",
      "遇到值得持续追问的概念，点击右下角「生成子节点」转为独立探索卡片。",
      "可随时在「设置 → 弱标记」调整自动标注类型与默认展开模式。",
    ],
    defaultPrimaryLabel: "知道了",
    darkSurface: false,
  },
  parallel_fork: {
    id: "parallel_fork",
    title: "从此处平行分支",
    tagline: "从任意回答处创建平行分支，继承此前完整上下文，互不干扰地对比新思路。",
    highlights: [
      "分支卡顶部折叠展示继承自父节点的只读前文，按需展开或手动同步最新前文。",
      "右侧树导轨清晰呈现主线与多条平行分支，一键在不同探索方向间往返切换。",
      "在分支中继续追问或下钻子节点，不会改写原主线讨论记录。",
    ],
    defaultPrimaryLabel: "知道了",
    darkSurface: false,
  },
  document_reading: {
    id: "document_reading",
    title: "精读文档",
    tagline: "导入 PDF、DOCX、Markdown 或纯文本，在双栏阅读与问答中把长材料读透。",
    highlights: [
      "导入 PDF 时支持逐页缩略图预览与页码范围挑选，按需只读关键章节。",
      "支持一键中文翻译，并在译文、双语对照与原文视图间随时切换。",
      "在正文划词即可发起解释、带定位引用提问或保存标记笔记，并精准回跳原文。",
    ],
    defaultPrimaryLabel: "知道了",
    darkSurface: false,
  },
  research_map: {
    id: "research_map",
    title: "全局研究图谱",
    tagline: "在一张全屏关系图里鸟瞰所有会话、下钻子节点与平行分支的演化脉络。",
    highlights: [
      "支持按项目、时间与关系类型筛选，也能全站关键词检索并定位到具体节点。",
      "单击节点专注邻域关系，双击直达对应卡片，按 Esc 逐层退回上一页。",
      "右上角可实时调节力导向布局与视觉呈现，图谱位置会自动记忆。",
    ],
    defaultPrimaryLabel: "知道了",
    darkSurface: true,
  },
  interactive_viz: {
    id: "interactive_viz",
    title: "交互式可视化解释",
    tagline: "当复杂概念适合用图景理解时，Clew 可在回答内生成可交互图解与动画演示。",
    highlights: [
      "在回答中直接调节参数、切换步骤或放大全屏查看，边操作边理解核心机制。",
      "开启后将按需在适合的回答中生成可视化模块，不影响纯文本快速阅读。",
      "可在「设置 → 偏好」随时开启或关闭，也可在功能介绍页随时回看演示。",
    ],
    defaultPrimaryLabel: "知道了",
    darkSurface: false,
  },
};

export const FEATURE_GUIDE_CATALOG: readonly FeatureGuideMeta[] = FEATURE_GUIDE_IDS.map(
  (id) => GUIDE_META_BY_ID[id],
);

export function getFeatureGuideMeta(id: FeatureGuideId): FeatureGuideMeta {
  return GUIDE_META_BY_ID[id];
}

/**
 * 解析引导媒体地址：
 * - 优先使用 `/v1/site` 下发的远端媒体基址；
 * - 仅开发环境（`import.meta.env.DEV`）未配远端基址时回退 `"/onboarding-media"`（由 Vite dev-only 中间件托管）；
 * - 生产构建未配远端基址时必须返回 `undefined`，播放器直接渲染纯排版功能说明卡，零视频/图片网络请求。
 */
export function resolveFeatureGuideMedia(
  id: FeatureGuideId,
  baseUrl?: string,
  options?: ResolveFeatureGuideMediaOptions,
): FeatureGuideMediaSources | undefined {
  const defaultIsDev =
    import.meta.env.DEV === true || (import.meta.env.DEV as unknown) === "true";
  const isDev = options?.isDev ?? defaultIsDev;
  const normalizedBase = typeof baseUrl === "string" ? baseUrl.trim().replace(/\/+$/, "") : "";
  const base = normalizedBase || (isDev ? "/onboarding-media" : "");
  if (!base) return undefined;
  return {
    webmUrl: `${base}/${id}.v1.webm`,
    mp4Url: `${base}/${id}.v1.mp4`,
    posterUrl: `${base}/${id}.v1-poster.webp`,
  };
}
