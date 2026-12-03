import { useEffect, useId, useMemo, useState } from "react";
import {
  arePersonalizationPreferencesEqual,
  COGNITIVE_DOMAIN_TREE,
  COGNITIVE_LEVEL_LABELS,
  COGNITIVE_LEVELS,
  countCategorySubdomainOverrides,
  PERSONALIZATION_CUSTOM_DOMAIN_MAX_LENGTH,
  PERSONALIZATION_DOMAINS,
  PERSONALIZATION_EDUCATION_LEVELS,
  PERSONALIZATION_OTHER_BACKGROUND_MAX_LENGTH,
  type CognitiveDomainCategoryDef,
  type CognitiveDomainId,
  type CognitiveLevel,
  type PersonalizationDomain,
  type PersonalizationEducationLevel,
} from "@clew/capture-contracts";
import { Icon, PageHeader, SegmentedControl, Select, type SelectOption } from "../../components/ui";
import { usePersonalizationSettings } from "./usePersonalizationSettings";
import { WeakMarkerSettings } from "./WeakMarkerSettings";

const EDUCATION_OPTIONS: SelectOption[] = [
  { value: "", label: "未设置" },
  ...PERSONALIZATION_EDUCATION_LEVELS.map((level) => ({ value: level, label: level })),
];

const STYLE_OPTIONS = [
  { value: "default", label: "默认" },
  { value: "friendly", label: "亲和" },
  { value: "professional", label: "专业" },
] as const;

const DETAIL_OPTIONS = [
  { value: "default", label: "默认" },
  { value: "concise", label: "简洁" },
  { value: "detailed", label: "详细" },
] as const;

interface ConfiguredLevelChip {
  id: CognitiveDomainId;
  label: string;
  fullLabel: string;
  level: CognitiveLevel;
}

function CognitiveLevelMeter({
  label,
  level,
  inheritedLevel,
  isSubdomain,
  disabled,
  onSelect,
}: {
  label: string;
  level?: CognitiveLevel;
  inheritedLevel?: CognitiveLevel;
  isSubdomain: boolean;
  disabled: boolean;
  onSelect: (next: CognitiveLevel | undefined) => void;
}) {
  const activeIndex = level ? COGNITIVE_LEVELS.indexOf(level) : -1;
  const inheritedIndex = !level && inheritedLevel ? COGNITIVE_LEVELS.indexOf(inheritedLevel) : -1;
  const statusText = level
    ? COGNITIVE_LEVEL_LABELS[level]
    : isSubdomain
      ? "跟随上级"
      : "未设置";
  const statusTitle = !level && isSubdomain && inheritedLevel
    ? `跟随上级（${COGNITIVE_LEVEL_LABELS[inheritedLevel]}）`
    : undefined;

  return (
    <div className="cognitive-meter" data-level={level ?? ""}>
      <div className="cognitive-meter__segments" role="group" aria-label={`${label}认知水平`}>
        {COGNITIVE_LEVELS.map((tier, index) => {
          const isActive = level === tier;
          const isFilled = activeIndex >= 0 && index <= activeIndex;
          const isInheritedFill = inheritedIndex >= 0 && index <= inheritedIndex;
          return (
            <button
              key={tier}
              type="button"
              disabled={disabled}
              className={[
                "cognitive-meter__seg",
                isFilled ? "is-filled" : "",
                isInheritedFill ? "is-inherited" : "",
              ].filter(Boolean).join(" ")}
              aria-label={`${label}：${COGNITIVE_LEVEL_LABELS[tier]}`}
              aria-pressed={isActive}
              title={
                isActive
                  ? `${COGNITIVE_LEVEL_LABELS[tier]}（再次点击恢复${isSubdomain ? "跟随上级" : "未设置"}）`
                  : `设为${COGNITIVE_LEVEL_LABELS[tier]}`
              }
              onClick={() => onSelect(isActive ? undefined : tier)}
            >
              <span className="sr-only">{COGNITIVE_LEVEL_LABELS[tier]}</span>
            </button>
          );
        })}
      </div>
      <span
        className={[
          "cognitive-meter__label",
          level ? "is-set" : "",
          !level && inheritedLevel ? "is-inherited" : "",
        ].filter(Boolean).join(" ")}
        title={statusTitle}
      >
        {statusText}
      </span>
    </div>
  );
}

export function PersonalizationPanel({ onDirtyChange }: { onDirtyChange?: (dirty: boolean) => void }) {
  const state = usePersonalizationSettings();
  const customDomainId = useId();
  const otherBackgroundId = useId();
  const searchInputId = useId();

  const [domainQuery, setDomainQuery] = useState("");
  const [expandedCategories, setExpandedCategories] = useState<Record<string, boolean>>({});

  const dirty = useMemo(
    () => !arePersonalizationPreferencesEqual(state.settings?.preferences, state.draft),
    [state.draft, state.settings?.preferences],
  );

  useEffect(() => {
    onDirtyChange?.(dirty);
  }, [dirty, onDirtyChange]);

  useEffect(() => () => {
    onDirtyChange?.(false);
  }, [onDirtyChange]);

  const normalizedQuery = domainQuery.trim().toLocaleLowerCase();

  const filteredGroups = useMemo(() => {
    const groups: Array<{
      group: string;
      categories: Array<{
        category: CognitiveDomainCategoryDef;
        children: CognitiveDomainCategoryDef["children"];
      }>;
    }> = [];
    const groupMap = new Map<string, number>();

    for (const category of COGNITIVE_DOMAIN_TREE) {
      const categoryMatches = !normalizedQuery
        || category.label.toLocaleLowerCase().includes(normalizedQuery)
        || category.group.toLocaleLowerCase().includes(normalizedQuery);
      const matchingChildren = normalizedQuery
        ? categoryMatches
          ? category.children
          : category.children.filter((child) => child.label.toLocaleLowerCase().includes(normalizedQuery))
        : category.children;

      if (!categoryMatches && matchingChildren.length === 0) continue;

      let slot = groupMap.get(category.group);
      if (slot === undefined) {
        slot = groups.length;
        groupMap.set(category.group, slot);
        groups.push({ group: category.group, categories: [] });
      }
      groups[slot]!.categories.push({ category, children: matchingChildren });
    }
    return groups;
  }, [normalizedQuery]);

  const configuredEntries = useMemo<ConfiguredLevelChip[]>(() => {
    const levels = state.draft?.domainLevels;
    if (!levels) return [];
    const entries: ConfiguredLevelChip[] = [];
    for (const category of COGNITIVE_DOMAIN_TREE) {
      const catLevel = levels[category.id];
      if (catLevel) {
        entries.push({
          id: category.id,
          label: category.label,
          fullLabel: category.label,
          level: catLevel,
        });
      }
      for (const child of category.children) {
        const childLevel = levels[child.id];
        if (childLevel) {
          entries.push({
            id: child.id,
            label: child.label,
            fullLabel: `${category.label} / ${child.label}`,
            level: childLevel,
          });
        }
      }
    }
    return entries;
  }, [state.draft?.domainLevels]);

  if (!state.draft) {
    return (
      <div className="settings-stack">
        {state.error ? (
          <div className="settings-card">
            <p className="settings-banner settings-banner--error" role="alert">{state.error}</p>
            <div>
              <button type="button" className="clew-ui-btn clew-ui-btn--secondary" onClick={() => void state.load()}>
                重新读取
              </button>
            </div>
          </div>
        ) : (
          <div className="settings-card" role="status">
            <p className="settings-note">正在读取个性化设置…</p>
          </div>
        )}
      </div>
    );
  }

  const toggleDomain = (domain: PersonalizationDomain) => {
    state.updateDraft((current) => {
      const exists = current.domains.includes(domain);
      const nextDomains = exists
        ? current.domains.filter((item) => item !== domain)
        : [...current.domains, domain];
      return {
        ...current,
        domains: nextDomains,
        customDomain: nextDomains.includes("其它") ? current.customDomain : "",
      };
    });
  };

  const setDomainLevel = (id: CognitiveDomainId, nextLevel: CognitiveLevel | undefined) => {
    state.updateDraft((current) => {
      const nextLevels = { ...current.domainLevels };
      if (nextLevel) {
        nextLevels[id] = nextLevel;
      } else {
        delete nextLevels[id];
      }
      return { ...current, domainLevels: nextLevels };
    });
  };

  const clearAllDomainLevels = () => {
    state.updateDraft((current) => ({ ...current, domainLevels: {} }));
  };

  const toggleCategory = (categoryId: string) => {
    setExpandedCategories((prev) => ({ ...prev, [categoryId]: !prev[categoryId] }));
  };

  const hasOtherDomain = state.draft.domains.includes("其它");
  const otherBgLen = state.draft.otherBackground.length;

  return (
    <form
      className="settings-stack personalization-form"
      onSubmit={(event) => {
        event.preventDefault();
        void state.save();
      }}
    >
      <fieldset className="settings-fieldset-reset settings-stack" disabled={state.saving}>
        <legend className="sr-only">个性化设置</legend>

        <section className="settings-card" aria-label="基础个人背景">
          <div className="settings-card__head">
            <div>
              <h3 className="settings-card__title">个人背景</h3>
              <p className="settings-card__desc">
                选择你的学历/阶段与专业/职业领域，并按需补充其它背景；保存后下一轮提问即生效，你在问题中的明确要求始终优先。
              </p>
            </div>
          </div>

          <div className="settings-rows">
            <div className="settings-row">
              <div className="settings-row__meta">
                <span className="settings-row__label">学历/阶段</span>
                <p className="settings-row__hint">帮助调整基础概念的默认类比与起点。</p>
              </div>
              <div className="settings-row__control">
                <Select
                  value={state.draft.educationLevel ?? ""}
                  options={EDUCATION_OPTIONS}
                  ariaLabel="学历/阶段"
                  placeholder="未设置"
                  disabled={state.saving}
                  onChange={(next) => {
                    state.change({
                      educationLevel: next ? (next as PersonalizationEducationLevel) : null,
                    });
                  }}
                />
              </div>
            </div>

            <div className="settings-row">
              <div className="settings-row__meta">
                <span className="settings-row__label">专业/职业领域</span>
                <p className="settings-row__hint">可多选学科或行业方向；仅在需要举例或直接相关时自然参考。</p>
              </div>
              <div className="settings-row__control">
                <div className="personalization-domain-chips" role="group" aria-label="专业/职业领域">
                  {PERSONALIZATION_DOMAINS.map((domain) => {
                    const selected = state.draft!.domains.includes(domain);
                    return (
                      <button
                        key={domain}
                        type="button"
                        className={`personalization-domain-chip${selected ? " is-selected" : ""}`}
                        aria-pressed={selected}
                        onClick={() => toggleDomain(domain)}
                      >
                        {domain}
                      </button>
                    );
                  })}
                </div>
                {hasOtherDomain ? (
                  <div className="personalization-custom-domain">
                    <label className="admin-field__label" htmlFor={customDomainId}>
                      具体专业或行业领域（可选）
                    </label>
                    <input
                      id={customDomainId}
                      type="text"
                      className="settings-input"
                      maxLength={PERSONALIZATION_CUSTOM_DOMAIN_MAX_LENGTH}
                      value={state.draft.customDomain}
                      placeholder="例如：图书情报、生物制药、法务合规"
                      onChange={(event) => state.change({ customDomain: event.target.value })}
                    />
                  </div>
                ) : null}
              </div>
            </div>

            <div className="settings-row">
              <div className="settings-row__meta">
                <label className="settings-row__label" htmlFor={otherBackgroundId}>
                  其它背景（可选）
                </label>
                <p className="settings-row__hint">
                  补充常用工具、编程语言或学习关注点；仅作为背景资料，上限 {PERSONALIZATION_OTHER_BACKGROUND_MAX_LENGTH} 字。
                </p>
              </div>
              <div className="settings-row__control">
                <textarea
                  id={otherBackgroundId}
                  className="settings-textarea personalization-textarea"
                  rows={3}
                  maxLength={PERSONALIZATION_OTHER_BACKGROUND_MAX_LENGTH}
                  value={state.draft.otherBackground}
                  placeholder="例如：3 年 B 端产品经验，熟悉基础 Python 与 SQL，正在自学大模型与概率统计…"
                  onChange={(event) => state.change({ otherBackground: event.target.value })}
                />
                <div className="personalization-textarea-foot">
                  <span className="settings-row__hint">默认静默适配，不会每轮复述你的设定。</span>
                  <span
                    className="personalization-char-count"
                    data-near-limit={otherBgLen >= PERSONALIZATION_OTHER_BACKGROUND_MAX_LENGTH - 20 ? "true" : undefined}
                  >
                    {otherBgLen} / {PERSONALIZATION_OTHER_BACKGROUND_MAX_LENGTH}
                  </span>
                </div>
              </div>
            </div>
          </div>
        </section>

        <section className="settings-card" aria-label="各领域的认知水平">
          <div className="settings-card__head">
            <div>
              <h3 className="settings-card__title">各领域的认知水平</h3>
              <p className="settings-card__desc">
                告诉 AI 在每个领域可以默认你已经知道什么。它只决定讲解从哪里起步，不影响回答的深度和专业程度；保存后下一轮提问即生效。
              </p>
            </div>
          </div>

          <div className="cognitive-toolbar">
            <div className="settings-search-box cognitive-search">
              <Icon name="search" size={14} className="settings-search-box__icon" />
              <input
                id={searchInputId}
                type="search"
                className="settings-input settings-search-box__input"
                aria-label="搜索领域或细分方向"
                placeholder="搜索大类或细分方向，例如：线性代数、RAG、心理学…"
                value={domainQuery}
                onChange={(event) => setDomainQuery(event.target.value)}
              />
              {domainQuery ? (
                <button
                  type="button"
                  className="cognitive-search__clear"
                  aria-label="清空搜索"
                  onClick={() => setDomainQuery("")}
                >
                  <Icon name="close" size={13} />
                </button>
              ) : null}
            </div>

            <div className="cognitive-summary-bar" aria-label="已设置的领域认知水平">
              <div className="cognitive-summary-bar__head">
                <span className="cognitive-summary-bar__count">
                  {configuredEntries.length > 0
                    ? `已设置 ${configuredEntries.length} 项`
                    : "已设置 0 项 · 未设置领域默认按常规起点讲解"}
                </span>
                {configuredEntries.length > 0 ? (
                  <button
                    type="button"
                    className="cognitive-summary-bar__clear"
                    onClick={clearAllDomainLevels}
                  >
                    清空全部
                  </button>
                ) : null}
              </div>
              {configuredEntries.length > 0 ? (
                <div className="cognitive-summary-bar__chips">
                  {configuredEntries.map((item) => (
                    <span key={item.id} className="cognitive-summary-chip" title={item.fullLabel}>
                      <span className="cognitive-summary-chip__text">
                        {item.label} · {COGNITIVE_LEVEL_LABELS[item.level]}
                      </span>
                      <button
                        type="button"
                        className="cognitive-summary-chip__remove"
                        aria-label={`移除 ${item.label} 认知水平`}
                        onClick={() => setDomainLevel(item.id, undefined)}
                      >
                        <Icon name="close" size={11} />
                      </button>
                    </span>
                  ))}
                </div>
              ) : null}
            </div>
          </div>

          {filteredGroups.length === 0 ? (
            <div className="settings-empty-box">
              <p className="settings-row__hint">未找到与「{domainQuery.trim()}」匹配的领域或细分方向。</p>
            </div>
          ) : (
            <div className="cognitive-tree">
              {filteredGroups.map(({ group, categories }) => (
                <div key={group} className="cognitive-tree__group">
                  <p className="cognitive-tree__group-label">{group}</p>
                  <div className="cognitive-tree__list">
                    {categories.map(({ category, children }) => {
                      const isExpanded = Boolean(normalizedQuery) || Boolean(expandedCategories[category.id]);
                      const parentLevel = state.draft!.domainLevels[category.id as CognitiveDomainId];
                      const overrideCount = countCategorySubdomainOverrides(state.draft!.domainLevels, category);
                      const panelId = `cognitive-cat-${category.id}`;

                      return (
                        <div
                          key={category.id}
                          className="cognitive-tree__category"
                          data-expanded={isExpanded ? "true" : "false"}
                        >
                          <div className="cognitive-tree__cat-row">
                            <button
                              type="button"
                              className="cognitive-tree__cat-toggle"
                              aria-expanded={isExpanded}
                              aria-controls={panelId}
                              onClick={() => toggleCategory(category.id)}
                            >
                              <Icon name="chevron-down" size={14} className="cognitive-tree__chevron" />
                              <span className="cognitive-tree__cat-meta">
                                <span className="cognitive-tree__cat-title">{category.label}</span>
                                {overrideCount > 0 ? (
                                  <span className="cognitive-tree__cat-sub">
                                    {overrideCount} 个细分领域单独设置
                                  </span>
                                ) : null}
                              </span>
                            </button>

                            <CognitiveLevelMeter
                              label={category.label}
                              level={parentLevel}
                              isSubdomain={false}
                              disabled={state.saving}
                              onSelect={(next) => setDomainLevel(category.id as CognitiveDomainId, next)}
                            />
                          </div>

                          {isExpanded ? (
                            <div id={panelId} className="cognitive-tree__children">
                              {children.map((child) => {
                                const childLevel = state.draft!.domainLevels[child.id as CognitiveDomainId];
                                return (
                                  <div key={child.id} className="cognitive-tree__sub-row">
                                    <span className="cognitive-tree__sub-title">{child.label}</span>
                                    <CognitiveLevelMeter
                                      label={child.label}
                                      level={childLevel}
                                      inheritedLevel={parentLevel}
                                      isSubdomain
                                      disabled={state.saving}
                                      onSelect={(next) => setDomainLevel(child.id as CognitiveDomainId, next)}
                                    />
                                  </div>
                                );
                              })}
                            </div>
                          ) : null}
                        </div>
                      );
                    })}
                  </div>
                </div>
              ))}
            </div>
          )}
        </section>

        <section className="settings-card" aria-label="表达偏好">
          <div className="settings-card__head">
            <div>
              <h3 className="settings-card__title">表达偏好</h3>
              <p className="settings-card__desc">保存后下一轮提问即生效；你在问题中的明确要求优先。</p>
            </div>
          </div>

          <div className="settings-rows">
            <div className="settings-row">
              <div className="settings-row__meta">
                <span className="settings-row__label">回答风格</span>
                <p className="settings-row__hint">默认自然表达；亲和更温和；专业更严谨。风格不决定篇幅。</p>
              </div>
              <div className="settings-row__control">
                <SegmentedControl
                  value={state.draft.style}
                  options={STYLE_OPTIONS}
                  ariaLabel="回答风格"
                  disabled={state.saving}
                  onChange={(next) => state.change({ style: next })}
                />
              </div>
            </div>

            <div className="settings-row">
              <div className="settings-row__meta">
                <span className="settings-row__label">详略程度</span>
                <p className="settings-row__hint">默认提供完整教学展开；简洁显式收短保留核心结论；详细进一步补充推导与延伸。</p>
              </div>
              <div className="settings-row__control">
                <SegmentedControl
                  value={state.draft.detail}
                  options={DETAIL_OPTIONS}
                  ariaLabel="详略程度"
                  disabled={state.saving}
                  onChange={(next) => state.change({ detail: next })}
                />
              </div>
            </div>
          </div>
        </section>
      </fieldset>

      <div className="settings-foot personalization-save-bar">
        <div>
          {state.saved ? (
            <p className="settings-banner settings-banner--ok" role="status">
              已保存，下一轮提问即生效。
            </p>
          ) : null}
          {state.error ? (
            <p className="settings-banner settings-banner--error" role="alert">
              {state.error}
            </p>
          ) : null}
        </div>
        <div className="settings-foot__actions">
          <button
            type="submit"
            disabled={state.saving}
            className={`clew-ui-btn ${dirty ? "clew-ui-btn--primary" : "clew-ui-btn--secondary"}`}
          >
            {state.saving ? "保存中…" : "保存"}
          </button>
        </div>
      </div>
    </form>
  );
}

/** 独立挂载包装器（保留兼容导出供单测或直接渲染使用）。 */
export function PersonalizationSettingsPage() {
  return (
    <section className="settings-standalone personalization-page" aria-label="个性化设置">
      <PageHeader eyebrow="设置" title="个性化" />
      <PersonalizationPanel />
      <WeakMarkerSettings />
    </section>
  );
}
