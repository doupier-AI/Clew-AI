import { randomUUID } from "node:crypto";
import { KNOWLEDGE_ORIGIN_TASK_VERSION, researchBodyVersionId, type KnowledgeDetail, type KnowledgeSnapshot, type KnowledgeUnit, type MemoryModel, type MemoryRecognitionTask, type ResearchTaskRecord, type ResearchSessionRecord } from "@clew/capture-contracts";
import { LEARNING_MEMORY_PROMPT_VERSION, parseLearningKnowledge, parseLearningSelection } from "@clew/model-gateway";
import type { ClewStore } from "./store.js";
import { snapshot } from "./memory-store.js";
import { isBackgroundQuotaSkippedError } from "./answer-errors.js";
import { ResearchConflictError, ResearchNotFoundError, ResearchValidationError } from "./research.js";

export interface LearningMemoryProvider {
  model(): MemoryModel | undefined;
  select?(input: { question: string; localContext?: string; knowledge: KnowledgeSnapshot[] }, requestId: string): Promise<string>;
  recognize(input: { previousAssistant: string; currentUser: string }, task: MemoryRecognitionTask): Promise<string>;
}

export interface LearningMemoryOptions {
  maxSelectBatchSize?: number;
  maxSelectBatchChars?: number;
  maxSelectCandidates?: number;
}

const DEFAULT_MAX_SELECT_BATCH_SIZE = 60;
const DEFAULT_MAX_SELECT_BATCH_CHARS = 24_000;
const DEFAULT_MAX_SELECT_CANDIDATES = 240;
const MAX_LOCAL_CONTEXT_CHARS = 4_000;
const MAX_MEMORY_SEARCH_LIMIT = 50;

const STOP_WORDS = new Set((
  "什么 怎么 如何 为什么 一个 一种 可以 就是 这个 那个 这些 那些 需要 已经 还有 因为 所以 但是 如果 以及 我们 你们 他们 自己 进行 对于 根据 通过 使用 解释 理解 问题 知识 内容 比如 例如 其中 比较 是否 还是 可能 这样 那样 现在 这里 那里 不是 没有 不能 能够 应该 不该 应当 不应 必须 不必 只需 只要 一些 一项 这种 然后 之后 之前 更多 所有 任何 发生 得到 仍然 " +
  "的 了 着 过 地 得 和 与 及 或 而 但 却 虽 若 如 则 因 故 是 有 在 为 于 对 把 被 让 由 从 向 到 给 用 以 按 比 我 你 他 她 它 这 那 哪 谁 何 其 此 之 所 者 也 都 就 才 又 再 还 已 将 会 能 可 要 该 想 看 说 做 去 来 请 很 太 更 最 只 不 没 无 非 吗 呢 吧 啊 呀 哦 嗯 嘛 啦 哇 时 年 月 日 个 种 条 件 次 第 一 二 两 三 多 少 大 小 高 低 长 短 新 旧 好 坏 真 假 率 " +
  "性 化 型 度 式 类 级 项 目 处 方 侧 分 总 各 每 某 本 该 原 现 今 后 前 内 外 上 下 左 右 中 间 " +
  "the a an of to and or is are in on how what why for with it this that from"
).split(" "));
const SINGLE_CJK_CHAR_RE = /^\p{Script=Han}$/u;
const EXPLICIT_UNDERSTANDING_RE = /(?:明白|懂了|清楚|理解|了解|掌握|原来如此|恍然大悟|豁然开朗|记住了|会了|got\s*it|i\s*get\s*it|understood|understand|makes\s*sense|i\s*see|clear\s*now)/i;
const TRIVIAL_INTERJECTION_RE = /^(?:嗯+|哦+|啊+|哈+|呵+|呃+|好+|行+|对+|是+|行吧|好吧|好的|收到|谢谢|多谢|感谢|你好|您好|嗨|哈喽|再见|拜拜|ok|okay|k|yes|no|yeah|yep|nope|thanks|thank\s*you|thx|ty|hi|hello|hey|bye|lol|haha+|cool|nice|sure|hmm+|uh+|ah+)$/i;
const FOLLOW_UP_REFERENCE_RE = /(?:这(?:个|些|种|样|里|点|段|部分|一步|句话|边)|那(?:个|些|种|样|里|点|段|部分|一步|句话)|它们?|上述|上文|上面|前文|前面|前者|后者|刚才|刚刚|继续|接着|进一步|展开(?:讲|说)|举个例子)|\b(?:this|that|these|those|it|they|them|former|latter|above|earlier|previous|continue|elaborate|go\s+on)\b/i;

export function isMeaninglessMemoryInput(content: string): boolean {
  const trimmed = content.trim();
  if (!trimmed) return true;
  if (EXPLICIT_UNDERSTANDING_RE.test(trimmed)) return false;
  const core = trimmed.replace(/[\p{P}\p{S}\s]+/gu, "");
  if (!core) return true;
  if (TRIVIAL_INTERJECTION_RE.test(core)) return true;
  return [...core].length <= 1;
}

export function memoryKeywords(text: string): string[] {
  const segments = new Intl.Segmenter("zh", { granularity: "word" }).segment(text.toLocaleLowerCase());
  return [...new Set([...segments].filter(s => s.isWordLike && (s.segment.length > 1 || SINGLE_CJK_CHAR_RE.test(s.segment)) && !STOP_WORDS.has(s.segment)).map(s => s.segment))];
}
export function matchKnowledge(units: KnowledgeUnit[], query: string): KnowledgeUnit[] {
  const keywords = memoryKeywords(query);
  return units.map(unit => ({ unit, score: keywords.filter(word => `${unit.title} ${unit.summary}`.toLocaleLowerCase().includes(word)).length }))
    .filter(item => item.score > 0).sort((a, b) => b.score - a.score).map(item => item.unit);
}

export class LearningMemoryService {
  private readonly running = new Map<string, Promise<void>>();
  private readonly scheduledTimers = new Set<ReturnType<typeof setTimeout>>();
  private closed = false;
  isIdle(): boolean { return this.running.size === 0 && this.scheduledTimers.size === 0; }
  async shutdown(): Promise<void> {
    this.closed = true;
    for (const timer of this.scheduledTimers) clearTimeout(timer);
    this.scheduledTimers.clear();
    await Promise.allSettled(this.running.values());
  }
  constructor(
    private readonly store: ClewStore,
    private readonly provider: LearningMemoryProvider,
    private readonly autoRun = true,
    private readonly onConversationCreated?: (task: ResearchTaskRecord) => Promise<void>,
    recoverOnConstruct = true,
    private readonly options: LearningMemoryOptions = {},
  ) {
    if (recoverOnConstruct) this.resumeTasks();
  }
  resumeTasks(): void {
    if (!this.closed && this.autoRun) for (const task of this.store.memory?.tasks() ?? []) if (task.status === "queued") this.schedule(task.id);
  }
  enqueue(chat: ResearchTaskRecord): void {
    const repository = this.store.memory;
    if (!repository) return;
    const nodeId = chat.nodeId ?? chat.sessionId;
    const messages = this.store.listResearchMessageBodiesByNode(nodeId);
    const index = messages.findIndex(message => message.id === chat.inputMessageId);
    const user = messages[index];
    // Never enqueue memory extraction for Fork read-only inherited prefix messages or trivial noise.
    if (!user || user.isInheritedPrefix || isMeaninglessMemoryInput(user.content)) return;
    const assistant = messages.slice(0, index).reverse().find(message => message.role === "assistant" && Boolean(message.content));
    if (!assistant) return;
    const now = new Date().toISOString();
    const task = repository.enqueue({ id: randomUUID(), source: {
      sessionId: chat.sessionId, nodeId, assistantMessageId: assistant.id, assistantVersion: researchBodyVersionId(assistant.id, assistant.content),
      assistantUpdatedAt: assistant.updatedAt, userMessageId: user.id, userVersion: researchBodyVersionId(user.id, user.content), userUpdatedAt: user.updatedAt,
    }, model: this.provider.model(), promptVersion: LEARNING_MEMORY_PROMPT_VERSION, status: "queued", createdAt: now, updatedAt: now });
    if (this.autoRun && task.status === "queued") this.schedule(task.id);
  }
  private schedule(id: string): void {
    const timer = setTimeout(() => {
      this.scheduledTimers.delete(timer);
      void this.process(id).catch(() => undefined);
    }, 0);
    this.scheduledTimers.add(timer);
  }
  async process(id: string): Promise<void> {
    if (this.closed) return;
    if (this.running.has(id)) return this.running.get(id);
    const execution = this.run(id);
    this.running.set(id, execution);
    try { await execution; } finally { this.running.delete(id); }
  }
  private async run(id: string): Promise<void> {
    const repository = this.store.memory!;
    const task = repository.claim(id);
    if (!task) return;
    const started = Date.now();
    const finish = (status: MemoryRecognitionTask["status"], error?: MemoryRecognitionTask["error"]) => repository.saveTask({
      ...task, status, ...(error ? { error } : {}), elapsedMs: Date.now() - started, updatedAt: new Date().toISOString(),
    });
    if (repository.sourceStatus(task.source) !== "available" || task.promptVersion !== LEARNING_MEMORY_PROMPT_VERSION) { finish("invalidated"); return; }
    if (!task.model) { finish("failed", "model_unavailable"); return; }
    try {
      const previousAssistant = this.store.getResearchMessage(task.source.assistantMessageId)!.content;
      const currentUser = this.store.getResearchMessage(task.source.userMessageId)!.content;
      const output = await this.provider.recognize({ previousAssistant, currentUser }, task);
      let units: ReturnType<typeof parseLearningKnowledge>;
      try { units = parseLearningKnowledge(output); } catch { finish(repository.sourceStatus(task.source) === "available" ? "failed" : "invalidated", "invalid_output"); return; }
      repository.finish(id, units, Date.now() - started);
    } catch (error) {
      if (isBackgroundQuotaSkippedError(error)) {
        finish(repository.sourceStatus(task.source) === "available" ? "completed" : "invalidated");
      } else if (repository.sourceStatus(task.source) !== "available") {
        finish("invalidated");
      } else {
        finish("failed", error instanceof Error && error.message === "invalid_output" ? "invalid_output" : "model_failed");
      }
    }
  }
  retry(id: string): MemoryRecognitionTask {
    const task = this.store.memory?.task(id);
    if (!task) throw new ResearchNotFoundError("Memory task not found");
    this.readableNode(task.source.nodeId);
    if (task.status === "failed") {
      this.store.memory!.saveTask({ ...task, status: "queued", error: undefined });
      if (this.autoRun) this.schedule(id);
    }
    return this.store.memory!.task(id)!;
  }
  list(query = ""): KnowledgeUnit[] {
    const units = this.store.memory?.list() ?? [];
    const words = query.trim().toLocaleLowerCase().split(/\s+/).filter(Boolean);
    return words.length ? units.filter(unit => words.every(word => `${unit.title} ${unit.summary}`.toLocaleLowerCase().includes(word))) : units;
  }

  /**
   * 轻量脑云一级语义簇标题目录（~100 tokens 上限），用于节点首次提问初始化时一次性冻结到静态前导区。
   * 零 LLM 调用，优先读取脑云聚类缓存的语义簇标题，未聚类时回退到最近活跃知识标题。
   */
  clusterDirectory(maxItems = 16): string[] {
    const units = this.store.memory?.list() ?? [];
    if (!units.length) return [];
    const activeIds = new Set(units.map((u) => u.id));
    const saved = this.store.getSetting("memory_cloud_mvp");
    if (saved) {
      try {
        const parsed = JSON.parse(saved) as { layout?: { groups?: Array<{ title?: string; knowledgeIds?: string[] }> } };
        const titles = (parsed.layout?.groups ?? [])
          .filter((group) => typeof group.title === "string" && group.title.trim()
            && Array.isArray(group.knowledgeIds) && group.knowledgeIds.some((id) => activeIds.has(id)))
          .map((group) => group.title!.trim());
        const unique = [...new Set(titles)].slice(0, maxItems);
        if (unique.length) return unique;
      } catch { /* fall back to unit titles */ }
    }
    return [...new Set(units.map((unit) => unit.title.trim()).filter(Boolean))].slice(0, maxItems);
  }

  /**
   * 供原生只读工具 `search_my_knowledge` 使用的本地毫秒检索（纯 SQLite / 内存过滤，零 LLM 调用）。
   */
  search(query: string, cluster?: string, limit = 5): KnowledgeUnit[] {
    const safeLimit = Math.max(1, Math.min(MAX_MEMORY_SEARCH_LIMIT, Math.floor(limit)));
    const units = this.store.memory?.list() ?? [];
    if (!units.length) return [];

    let pool = units;
    const clusterQuery = cluster?.trim().toLocaleLowerCase();
    if (clusterQuery) {
      const saved = this.store.getSetting("memory_cloud_mvp");
      if (saved) {
        try {
          const parsed = JSON.parse(saved) as { layout?: { groups?: Array<{ title?: string; knowledgeIds?: string[] }> } };
          const matchedIds = new Set<string>();
          for (const group of parsed.layout?.groups ?? []) {
            if (typeof group.title === "string" && group.title.toLocaleLowerCase().includes(clusterQuery)) {
              for (const id of group.knowledgeIds ?? []) matchedIds.add(id);
            }
          }
          if (matchedIds.size > 0) {
            const scoped = units.filter((u) => matchedIds.has(u.id));
            if (scoped.length > 0) pool = scoped;
          }
        } catch { /* ignore invalid cache */ }
      }
    }

    const trimmed = query.trim();
    if (!trimmed) return pool.slice(0, safeLimit);

    // 1) Direct substring / keyword scoring via Intl.Segmenter
    const loweredQuery = trimmed.toLocaleLowerCase();
    const keywords = memoryKeywords(trimmed);
    const scored = pool.map((unit) => {
      const titleLower = unit.title.toLocaleLowerCase();
      const summaryLower = unit.summary.toLocaleLowerCase();
      const combined = `${titleLower} ${summaryLower}`;
      let score = 0;
      if (titleLower.includes(loweredQuery)) score += 6;
      else if (summaryLower.includes(loweredQuery)) score += 4;
      for (const word of keywords) {
        if (titleLower.includes(word)) score += 3;
        else if (combined.includes(word)) score += 1;
      }
      return { unit, score };
    }).filter((entry) => entry.score > 0);

    scored.sort((a, b) => b.score - a.score || b.unit.createdAt.localeCompare(a.unit.createdAt));
    return scored.slice(0, safeLimit).map((entry) => entry.unit);
  }
  detail(id: string): KnowledgeDetail {
    const knowledge = this.store.memory?.get(id);
    if (!knowledge || knowledge.status !== "active") throw new ResearchNotFoundError("Knowledge not found");
    return { knowledge, sourceStatus: this.store.memory!.sourceStatus(knowledge.source) };
  }
  forget(id: string): void { this.store.memory?.forget(id); }
  private readableNode(nodeId: string) {
    const node = this.store.getResearchNode(nodeId);
    const session = node && this.store.getResearchSession(node.sessionId);
    if (!node || !session || session.trashedAt) throw new ResearchNotFoundError("Research node not found");
    return node;
  }
  view(nodeId: string) {
    const node = this.readableNode(nodeId);
    const origin = this.store.memory?.origin(node.sessionId);
    return { tasks: this.store.memory?.tasks(nodeId) ?? [], ...(origin ? { origin: snapshot(origin) } : {}) };
  }
  notifications(nodeId: string, discard: boolean, openedAt?: string) { this.readableNode(nodeId); return this.store.memory?.notifications(nodeId, discard, openedAt) ?? []; }
  async select(nodeId: string, question: string, beforeMessageId?: string, pendingNode?: import("@clew/capture-contracts").ResearchNodeRecord): Promise<KnowledgeSnapshot[]> {
    try {
      const repository = this.store.memory;
      if (!repository) return [];
      const node = this.store.getResearchNode(nodeId) ?? pendingNode;
      const origin = node && repository.origin(node.sessionId);
      let localContext: string | undefined;
      // Resolve local references only; an unrelated new question must not inherit the last topic.
      if (FOLLOW_UP_REFERENCE_RE.test(question)) {
        const messages = this.store.listResearchMessageBodiesByNode(nodeId);
        const before = beforeMessageId ? messages.findIndex(message => message.id === beforeMessageId) : messages.length;
        const previousContent = messages.slice(0, before).reverse().find(message => message.role === "assistant" && message.content)?.content;
        if (previousContent) {
          localContext = previousContent.length > MAX_LOCAL_CONTEXT_CHARS ? previousContent.slice(0, MAX_LOCAL_CONTEXT_CHARS) : previousContent;
        }
      }
      const rawCandidates = repository.list().filter(unit => unit.id !== origin?.id);
      const maxCandidates = Math.max(1, this.options.maxSelectCandidates ?? DEFAULT_MAX_SELECT_CANDIDATES);
      const candidates = rawCandidates.length <= maxCandidates
        ? rawCandidates
        : (() => {
            const lexical = matchKnowledge(rawCandidates, `${question} ${localContext ?? ""}`);
            const lexicalIds = new Set(lexical.map(unit => unit.id));
            return [...lexical, ...rawCandidates.filter(unit => !lexicalIds.has(unit.id))].slice(0, maxCandidates);
          })();
      let selected: KnowledgeUnit[] = [];
      if (candidates.length && this.provider.select) {
        const batchSize = Math.max(1, this.options.maxSelectBatchSize ?? DEFAULT_MAX_SELECT_BATCH_SIZE);
        const batchCharLimit = Math.max(256, this.options.maxSelectBatchChars ?? DEFAULT_MAX_SELECT_BATCH_CHARS);
        const batches: KnowledgeUnit[][] = [];
        let currentBatch: KnowledgeUnit[] = [];
        let currentChars = 0;
        for (const unit of candidates) {
          const itemChars = unit.id.length + unit.title.length + unit.summary.length + 32;
          if (currentBatch.length > 0 && (currentBatch.length >= batchSize || currentChars + itemChars > batchCharLimit)) {
            batches.push(currentBatch);
            currentBatch = [];
            currentChars = 0;
          }
          currentBatch.push(unit);
          currentChars += itemChars;
        }
        if (currentBatch.length > 0) batches.push(currentBatch);

        const matchedIds = new Set<string>();
        for (const batch of batches) {
          try {
            const raw = await this.provider.select({ question, localContext, knowledge: batch.map(snapshot) }, randomUUID());
            for (const id of parseLearningSelection(raw, new Set(batch.map(unit => unit.id)))) {
              matchedIds.add(id);
            }
          } catch { /* Selection is optional background; the explicit origin remains usable. */ }
        }
        selected = candidates.filter(unit => matchedIds.has(unit.id));
      } else if (!this.provider.select) {
        selected = matchKnowledge(candidates, `${question} ${localContext ?? ""}`);
      }
      return this.active([...(origin ? [snapshot(origin)] : []), ...selected.map(snapshot)]);
    } catch { return []; }
  }
  active(snapshots: KnowledgeSnapshot[]): KnowledgeSnapshot[] {
    try { return snapshots.filter(unit => this.store.memory?.get(unit.id)?.status === "active"); } catch { return []; }
  }
  async createConversation(id: string, requestKey: string): Promise<ResearchSessionRecord> {
    if (!requestKey.trim() || requestKey.length > 200) throw new ResearchValidationError("Idempotency-Key is required");
    const key = `memory:${requestKey}`;
    const existing = this.store.memory?.conversationByRequest(key);
    if (existing) {
      if (existing.knowledgeId !== id) throw new ResearchConflictError("Idempotency key belongs to another knowledge unit");
      const session = this.store.getResearchSession(existing.sessionId);
      if (!session || session.trashedAt) throw new ResearchNotFoundError("Conversation is unavailable");
      await this.prepareConversation(session);
      return session;
    }
    const unit = this.detail(id).knowledge;
    const now = new Date().toISOString();
    const session = await this.store.createResearchSession({ id: randomUUID(), title: unit.title, status: "active", isFavorite: false, createdAt: now, updatedAt: now }, key, unit.id);
    await this.prepareConversation(session);
    return session;
  }
  private async prepareConversation(session: ResearchSessionRecord): Promise<void> {
    const task = this.store.listResearchTasksByNode(session.id).find(task => task.promptVersion === KNOWLEDGE_ORIGIN_TASK_VERSION);
    if (task && session.status === "active") await this.onConversationCreated?.(task).catch(() => undefined);
  }
}
