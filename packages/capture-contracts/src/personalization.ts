export const PERSONALIZATION_EDUCATION_LEVELS = [
  "小学",
  "初中",
  "高中",
  "大学本科",
  "硕士",
  "博士",
  "职场或自学者",
] as const;

export type PersonalizationEducationLevel = (typeof PERSONALIZATION_EDUCATION_LEVELS)[number];

export const PERSONALIZATION_DOMAINS = [
  "计算机",
  "人工智能",
  "软件开发",
  "产品与设计",
  "数学",
  "物理",
  "化学",
  "生命科学",
  "神经科学",
  "医学",
  "工程学",
  "心理学",
  "经济学",
  "商业与管理",
  "金融与投资",
  "法学",
  "哲学",
  "历史学",
  "语言学",
  "教育学",
  "文学与艺术",
  "其它",
] as const;

export type PersonalizationDomain = (typeof PERSONALIZATION_DOMAINS)[number];

export const PERSONALIZATION_CUSTOM_DOMAIN_MAX_LENGTH = 60;
export const PERSONALIZATION_OTHER_BACKGROUND_MAX_LENGTH = 200;

export const COGNITIVE_LEVELS = ["novice", "basic", "intermediate", "advanced"] as const;
export type CognitiveLevel = (typeof COGNITIVE_LEVELS)[number];

export const COGNITIVE_LEVEL_LABELS: Record<CognitiveLevel, string> = {
  novice: "入门",
  basic: "基础",
  intermediate: "进阶",
  advanced: "专业",
};

export interface CognitiveSubdomainDef {
  readonly id: string;
  readonly label: string;
}

export interface CognitiveDomainCategoryDef {
  readonly id: string;
  readonly label: string;
  readonly group: string;
  readonly children: readonly CognitiveSubdomainDef[];
}

export const COGNITIVE_DOMAIN_TREE = [
  {
    id: "math",
    label: "数学",
    group: "自然科学",
    children: [
      { id: "math.calculus", label: "微积分与数学分析" },
      { id: "math.linear_algebra", label: "线性代数" },
      { id: "math.probability_statistics", label: "概率论与数理统计" },
      { id: "math.discrete", label: "离散数学与组合" },
      { id: "math.optimization", label: "最优化与运筹学" },
      { id: "math.differential_equations", label: "微分方程与动力系统" },
      { id: "math.abstract_algebra", label: "抽象代数与数论" },
      { id: "math.geometry_topology", label: "几何与拓扑" },
      { id: "math.numerical", label: "数值计算" },
    ],
  },
  {
    id: "physical_science",
    label: "物理与化学",
    group: "自然科学",
    children: [
      { id: "physical_science.mechanics_thermo", label: "经典力学与热力学" },
      { id: "physical_science.electromagnetism_optics", label: "电磁学与光学" },
      { id: "physical_science.quantum_relativity", label: "量子力学与相对论" },
      { id: "physical_science.statistical_condensed", label: "统计物理与凝聚态" },
      { id: "physical_science.inorganic_organic", label: "无机与有机化学" },
      { id: "physical_science.physical_analytical", label: "物理化学与分析化学" },
      { id: "physical_science.materials", label: "材料科学" },
      { id: "physical_science.astro_earth", label: "天文与地球科学" },
    ],
  },
  {
    id: "life_medicine",
    label: "生命科学与医学",
    group: "自然科学",
    children: [
      { id: "life_medicine.molecular_cell", label: "分子与细胞生物学" },
      { id: "life_medicine.genetics_evolution", label: "遗传学与进化论" },
      { id: "life_medicine.neuroscience", label: "神经科学与脑科学" },
      { id: "life_medicine.ecology_environment", label: "生态与环境科学" },
      { id: "life_medicine.bioinformatics", label: "生物信息与计算生物" },
      { id: "life_medicine.basic_medicine", label: "基础医学与药理" },
      { id: "life_medicine.clinical_public_health", label: "临床医学与公共卫生" },
      { id: "life_medicine.nutrition_physiology", label: "营养与运动生理" },
    ],
  },
  {
    id: "computer_science",
    label: "计算机与软件工程",
    group: "技术与工程",
    children: [
      { id: "computer_science.dsa", label: "数据结构与算法" },
      { id: "computer_science.os_arch", label: "操作系统与计算机组成" },
      { id: "computer_science.networking", label: "计算机网络与协议" },
      { id: "computer_science.database", label: "数据库与存储系统" },
      { id: "computer_science.distributed_cloud", label: "分布式系统与云原生" },
      { id: "computer_science.frontend", label: "前端与交互工程" },
      { id: "computer_science.backend", label: "后端架构与微服务" },
      { id: "computer_science.compilers_pl", label: "编译原理与编程语言" },
      { id: "computer_science.security_crypto", label: "信息安全与密码学" },
      { id: "computer_science.se_devops", label: "软件工程与测试运维" },
    ],
  },
  {
    id: "ai_data",
    label: "人工智能与数据科学",
    group: "技术与工程",
    children: [
      { id: "ai_data.ml_basics", label: "机器学习基础" },
      { id: "ai_data.deep_learning", label: "深度学习与神经网络" },
      { id: "ai_data.llm_prompt", label: "大语言模型与提示工程" },
      { id: "ai_data.agent_rag", label: "Agent 与 RAG 应用架构" },
      { id: "ai_data.nlp", label: "自然语言处理" },
      { id: "ai_data.cv", label: "计算机视觉" },
      { id: "ai_data.rl", label: "强化学习与决策" },
      { id: "ai_data.data_analysis", label: "数据分析与可视化" },
      { id: "ai_data.causal_experiment", label: "因果推断与实验设计" },
    ],
  },
  {
    id: "product_design_engineering",
    label: "产品、设计与工程技术",
    group: "技术与工程",
    children: [
      { id: "product_design_engineering.product_planning", label: "产品规划与需求分析" },
      { id: "product_design_engineering.ai_product_eval", label: "AI 产品与评估体系" },
      { id: "product_design_engineering.growth_ops", label: "增长策略与用户运营" },
      { id: "product_design_engineering.ux_ia", label: "交互设计与信息架构" },
      { id: "product_design_engineering.visual_brand", label: "视觉与品牌设计" },
      { id: "product_design_engineering.user_research", label: "用户研究与可用性测试" },
      { id: "product_design_engineering.electronics_embedded", label: "电子硬件与嵌入式系统" },
      { id: "product_design_engineering.mechanical_control", label: "机械、控制与工业工程" },
    ],
  },
  {
    id: "economics_business",
    label: "经济、金融与商业管理",
    group: "商业与人文",
    children: [
      { id: "economics_business.micro_macro", label: "微观与宏观经济学" },
      { id: "economics_business.financial_markets", label: "金融市场与资产定价" },
      { id: "economics_business.corporate_finance", label: "公司理财与财务会计" },
      { id: "economics_business.investing_risk", label: "投资分析与风险管理" },
      { id: "economics_business.business_strategy", label: "商业模式与竞争战略" },
      { id: "economics_business.marketing", label: "市场营销与品牌增长" },
      { id: "economics_business.org_management", label: "组织行为与团队管理" },
      { id: "economics_business.supply_chain", label: "供应链与运营管理" },
      { id: "economics_business.entrepreneurship_pm", label: "创业与项目管理" },
    ],
  },
  {
    id: "humanities_social",
    label: "人文、社科与法学",
    group: "商业与人文",
    children: [
      { id: "humanities_social.psychology", label: "认知心理学与行为科学" },
      { id: "humanities_social.sociology", label: "社会学与人类学" },
      { id: "humanities_social.philosophy_logic", label: "哲学与逻辑思辨" },
      { id: "humanities_social.politics_ir", label: "政治学与国际关系" },
      { id: "humanities_social.history", label: "中国史与世界史" },
      { id: "humanities_social.law_compliance", label: "法学与合规治理" },
      { id: "humanities_social.linguistics_writing", label: "语言学与修辞写作" },
      { id: "humanities_social.education_learning", label: "教育学与学习科学" },
      { id: "humanities_social.literature_arts", label: "文学、艺术与媒介研究" },
    ],
  },
] as const satisfies readonly CognitiveDomainCategoryDef[];

export type CognitiveCategoryId = (typeof COGNITIVE_DOMAIN_TREE)[number]["id"];
export type CognitiveSubdomainId = (typeof COGNITIVE_DOMAIN_TREE)[number]["children"][number]["id"];
export type CognitiveDomainId = CognitiveCategoryId | CognitiveSubdomainId;
export type CognitiveDomainLevels = Partial<Record<CognitiveDomainId, CognitiveLevel>>;

export const PERSONALIZATION_STYLES = ["default", "friendly", "professional"] as const;
export const PERSONALIZATION_DETAILS = ["default", "concise", "detailed"] as const;

export interface PersonalizationPreferences {
  educationLevel: PersonalizationEducationLevel | null;
  domains: PersonalizationDomain[];
  customDomain: string;
  otherBackground: string;
  domainLevels: CognitiveDomainLevels;
  style: (typeof PERSONALIZATION_STYLES)[number];
  detail: (typeof PERSONALIZATION_DETAILS)[number];
}

export interface PersonalizationSettings {
  preferences: PersonalizationPreferences;
  onboardingCompleted: boolean;
}

export const DEFAULT_PERSONALIZATION: PersonalizationPreferences = {
  educationLevel: null,
  domains: [],
  customDomain: "",
  otherBackground: "",
  domainLevels: {},
  style: "default",
  detail: "default",
};

export function createDefaultPersonalization(): PersonalizationPreferences {
  return {
    educationLevel: null,
    domains: [],
    customDomain: "",
    otherBackground: "",
    domainLevels: {},
    style: "default",
    detail: "default",
  };
}

const ORDERED_COGNITIVE_IDS: readonly CognitiveDomainId[] = COGNITIVE_DOMAIN_TREE.flatMap(
  (category) => [category.id, ...category.children.map((child) => child.id)],
);

export const COGNITIVE_DOMAIN_ID_SET: ReadonlySet<string> = new Set<string>(ORDERED_COGNITIVE_IDS);

export function findCognitiveDomainNode(
  id: string,
):
  | { kind: "category"; category: CognitiveDomainCategoryDef }
  | { kind: "subdomain"; category: CognitiveDomainCategoryDef; subdomain: CognitiveSubdomainDef }
  | undefined {
  for (const category of COGNITIVE_DOMAIN_TREE) {
    if (category.id === id) return { kind: "category", category };
    const subdomain = category.children.find((child) => child.id === id);
    if (subdomain) return { kind: "subdomain", category, subdomain };
  }
  return undefined;
}

export function resolveEffectiveCognitiveLevel(
  domainLevels: CognitiveDomainLevels,
  subdomainId: CognitiveSubdomainId,
  categoryId: CognitiveCategoryId,
): { level: CognitiveLevel | undefined; inherited: boolean } {
  const direct = domainLevels[subdomainId];
  if (direct) return { level: direct, inherited: false };
  const parent = domainLevels[categoryId];
  if (parent) return { level: parent, inherited: true };
  return { level: undefined, inherited: false };
}

export function countCategorySubdomainOverrides(
  domainLevels: CognitiveDomainLevels,
  category: CognitiveDomainCategoryDef,
): number {
  let count = 0;
  for (const child of category.children) {
    if (domainLevels[child.id as CognitiveDomainId]) count += 1;
  }
  return count;
}

export function resolvePersonalizationDomains(
  preferences: Pick<PersonalizationPreferences, "domains" | "customDomain">,
): string[] {
  const result: string[] = [];
  for (const domain of preferences.domains) {
    if (domain === "其它") {
      const custom = preferences.customDomain.trim();
      if (custom && !result.includes(custom)) result.push(custom);
    } else if (!result.includes(domain)) {
      result.push(domain);
    }
  }
  return result;
}

/**
 * Canonical, zero-bloat cognitive domain lines for prompt/preamble injection.
 * Emits only explicitly configured categories/subdomains (pruning child entries identical to parent).
 */
export function formatCognitiveDomainLevelLines(domainLevels: CognitiveDomainLevels | undefined): string[] {
  if (!domainLevels) return [];
  const lines: string[] = [];
  for (const category of COGNITIVE_DOMAIN_TREE) {
    const parentLevel = domainLevels[category.id];
    const overrides = category.children
      .map((child) => ({ child, level: domainLevels[child.id] }))
      .filter((entry): entry is { child: (typeof category.children)[number]; level: CognitiveLevel } =>
        Boolean(entry.level && entry.level !== parentLevel),
      );
    if (!parentLevel && !overrides.length) continue;
    if (parentLevel && !overrides.length) {
      lines.push(`${category.label}：${COGNITIVE_LEVEL_LABELS[parentLevel]}`);
    } else if (parentLevel && overrides.length) {
      const detailText = overrides
        .map(({ child, level }) => `${child.label} ${COGNITIVE_LEVEL_LABELS[level]}`)
        .join("；");
      lines.push(`${category.label}：${COGNITIVE_LEVEL_LABELS[parentLevel]}（细分：${detailText}）`);
    } else {
      const detailText = overrides
        .map(({ child, level }) => `${child.label}：${COGNITIVE_LEVEL_LABELS[level]}`)
        .join("；");
      lines.push(`${category.label}（${detailText}）`);
    }
  }
  return lines;
}

export function arePersonalizationPreferencesEqual(
  left: PersonalizationPreferences | undefined,
  right: PersonalizationPreferences | undefined,
): boolean {
  if (left === right) return true;
  if (!left || !right) return false;
  if (
    left.educationLevel !== right.educationLevel
    || left.customDomain !== right.customDomain
    || left.otherBackground !== right.otherBackground
    || left.style !== right.style
    || left.detail !== right.detail
    || left.domains.length !== right.domains.length
  ) {
    return false;
  }
  for (let i = 0; i < left.domains.length; i += 1) {
    if (left.domains[i] !== right.domains[i]) return false;
  }
  const leftKeys = Object.keys(left.domainLevels).filter((k) => left.domainLevels[k as CognitiveDomainId] !== undefined);
  const rightKeys = Object.keys(right.domainLevels).filter((k) => right.domainLevels[k as CognitiveDomainId] !== undefined);
  if (leftKeys.length !== rightKeys.length) return false;
  for (const key of leftKeys) {
    if (left.domainLevels[key as CognitiveDomainId] !== right.domainLevels[key as CognitiveDomainId]) return false;
  }
  return true;
}

/**
 * Strict validator for persisted & API personalization payloads.
 * Rejects legacy role-only payloads, unknown domain IDs, invalid levels, and over-limit free text.
 */
export function parsePersonalizationPreferences(value: unknown): PersonalizationPreferences | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const input = value as Record<string, unknown>;

  if (
    input.educationLevel !== null
    && !PERSONALIZATION_EDUCATION_LEVELS.some((level) => level === input.educationLevel)
  ) {
    return undefined;
  }

  if (!Array.isArray(input.domains)) return undefined;
  const domains: PersonalizationDomain[] = [];
  for (const item of input.domains) {
    if (typeof item !== "string" || !PERSONALIZATION_DOMAINS.some((domain) => domain === item)) {
      return undefined;
    }
    const valid = item as PersonalizationDomain;
    if (!domains.includes(valid)) domains.push(valid);
  }

  if (typeof input.customDomain !== "string") return undefined;
  const trimmedCustomDomain = domains.includes("其它") ? input.customDomain.trim() : "";
  if (trimmedCustomDomain.length > PERSONALIZATION_CUSTOM_DOMAIN_MAX_LENGTH) return undefined;

  if (typeof input.otherBackground !== "string") return undefined;
  const trimmedOtherBackground = input.otherBackground.trim();
  if (trimmedOtherBackground.length > PERSONALIZATION_OTHER_BACKGROUND_MAX_LENGTH) return undefined;

  if (!input.domainLevels || typeof input.domainLevels !== "object" || Array.isArray(input.domainLevels)) {
    return undefined;
  }
  const rawLevels = input.domainLevels as Record<string, unknown>;
  for (const [key, level] of Object.entries(rawLevels)) {
    if (level === undefined) continue;
    if (!COGNITIVE_DOMAIN_ID_SET.has(key)) return undefined;
    if (typeof level !== "string" || !COGNITIVE_LEVELS.some((valid) => valid === level)) return undefined;
  }
  const domainLevels: CognitiveDomainLevels = {};
  for (const id of ORDERED_COGNITIVE_IDS) {
    const level = rawLevels[id];
    if (typeof level === "string") {
      domainLevels[id] = level as CognitiveLevel;
    }
  }

  if (
    !PERSONALIZATION_STYLES.some((style) => style === input.style)
    || !PERSONALIZATION_DETAILS.some((detail) => detail === input.detail)
  ) {
    return undefined;
  }

  return {
    educationLevel: input.educationLevel as PersonalizationEducationLevel | null,
    domains,
    customDomain: trimmedCustomDomain,
    otherBackground: trimmedOtherBackground,
    domainLevels,
    style: input.style as PersonalizationPreferences["style"],
    detail: input.detail as PersonalizationPreferences["detail"],
  };
}
