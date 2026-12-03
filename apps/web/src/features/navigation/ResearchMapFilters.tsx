import { useState } from "react";
import type { ProjectRecord, ResearchGraphLifecycle } from "@clew/capture-contracts";
import { Button, Icon, Input, Switch } from "../../components/ui";
import {
  DEFAULT_RESEARCH_MAP_FILTER_STATE,
  isDefaultResearchMapFilterState,
  researchMapFilterSummary,
  type ResearchMapFilterState,
  type ResearchMapProjectScope,
} from "./research-map-filters";

export interface ResearchMapFiltersProps {
  readonly projects: readonly ProjectRecord[];
  readonly value: ResearchMapFilterState;
  readonly onChange: (next: ResearchMapFilterState) => void;
  readonly validationMessage?: string;
}

const LIFECYCLES: readonly ResearchGraphLifecycle[] = ["active", "archived"];
const LIFECYCLE_LABELS: Readonly<Record<ResearchGraphLifecycle, string>> = {
  active: "活跃",
  archived: "已归档",
};

function nextProjectScope(
  current: ResearchMapProjectScope,
  selection: { readonly kind: "project"; readonly projectId: string } | { readonly kind: "uncategorized" },
): ResearchMapProjectScope {
  const selectedIds = current.kind === "selected" ? new Set(current.projectIds) : new Set<string>();
  let includeUncategorized = current.kind === "selected" && current.includeUncategorized;

  if (selection.kind === "project") {
    if (selectedIds.has(selection.projectId)) selectedIds.delete(selection.projectId);
    else selectedIds.add(selection.projectId);
  } else {
    includeUncategorized = !includeUncategorized;
  }

  const projectIds = [...selectedIds].sort();
  return projectIds.length || includeUncategorized
    ? { kind: "selected", projectIds, includeUncategorized }
    : { kind: "all" };
}

function withDate(value: ResearchMapFilterState, field: "fromDate" | "throughDate", date: string): ResearchMapFilterState {
  const next = { ...value, [field]: date || undefined };
  if (!date) delete next[field];
  return next;
}

/**
 * 地图范围的纯展示与交互控件。调用方拥有筛选状态、校验与请求时机；这里不读取数据也不发请求。
 */
export function ResearchMapFilters({ projects, value, onChange, validationMessage }: ResearchMapFiltersProps) {
  const [projectsOpen, setProjectsOpen] = useState(true);
  const summary = researchMapFilterSummary(value);
  const projectScope = value.projectScope;
  const isDefault = isDefaultResearchMapFilterState(value);

  function changeProject(selection: { readonly kind: "project"; readonly projectId: string } | { readonly kind: "uncategorized" }) {
    onChange({ ...value, projectScope: nextProjectScope(projectScope, selection) });
  }

  function changeLifecycle(lifecycle: ResearchGraphLifecycle) {
    const selected = value.lifecycles.includes(lifecycle);
    if (selected && value.lifecycles.length === 1) return;
    const lifecycles = selected
      ? LIFECYCLES.filter((candidate) => candidate !== lifecycle && value.lifecycles.includes(candidate))
      : LIFECYCLES.filter((candidate) => candidate === lifecycle || value.lifecycles.includes(candidate));
    onChange({ ...value, lifecycles });
  }

  return (
    <section className="research-map-filters" aria-labelledby="research-map-filters-title">
      <div className="research-map-filters__heading">
        <h2 id="research-map-filters-title">筛选地图</h2>
        <Button
          variant="ghost"
          size="sm"
          className="research-map-filters__clear"
          disabled={isDefault}
          onClick={() => onChange(DEFAULT_RESEARCH_MAP_FILTER_STATE)}
        >
          清除筛选
        </Button>
      </div>

      <div className="research-map-filters__section">
        <button
          type="button"
          className="research-map-filters__accordion-trigger"
          aria-expanded={projectsOpen}
          aria-controls="research-map-project-options"
          onClick={() => setProjectsOpen((open) => !open)}
        >
          <span className={`research-map-filters__accordion-caret${projectsOpen ? "" : " is-closed"}`} aria-hidden="true">
            <Icon name="chevron-down" size={14} />
          </span>
          <span className="research-map-filters__accordion-label">项目：{summary.project}</span>
        </button>

        {projectsOpen ? (
          <div
            id="research-map-project-options"
            className="research-map-filters__project-options"
            role="group"
            aria-label="项目范围"
          >
            <button
              type="button"
              role="radio"
              aria-checked={projectScope.kind === "all"}
              className={`research-map-filters__pill${projectScope.kind === "all" ? " is-selected" : ""}`}
              onClick={() => onChange({ ...value, projectScope: { kind: "all" } })}
            >
              <span className="research-map-filters__pill-indicator" aria-hidden="true" />
              <span className="research-map-filters__pill-text">全部项目（含未分类）</span>
            </button>
            {projects.map((project) => {
              const checked = projectScope.kind === "selected" && projectScope.projectIds.includes(project.id);
              return (
                <button
                  key={project.id}
                  type="button"
                  role="checkbox"
                  aria-checked={checked}
                  className={`research-map-filters__pill${checked ? " is-selected" : ""}`}
                  onClick={() => changeProject({ kind: "project", projectId: project.id })}
                >
                  <span
                    className={`research-map-filters__project-dot research-map-filters__project-dot--${project.colorRole ?? "amber"}`}
                    aria-hidden="true"
                  />
                  <span className="research-map-filters__pill-text">{project.name}</span>
                </button>
              );
            })}
            <button
              type="button"
              role="checkbox"
              aria-checked={projectScope.kind === "selected" && projectScope.includeUncategorized}
              className={`research-map-filters__pill${projectScope.kind === "selected" && projectScope.includeUncategorized ? " is-selected" : ""}`}
              onClick={() => changeProject({ kind: "uncategorized" })}
            >
              <span className="research-map-filters__project-dot research-map-filters__project-dot--uncategorized" aria-hidden="true" />
              <span className="research-map-filters__pill-text">未分类</span>
            </button>
          </div>
        ) : null}
      </div>

      <div className="research-map-filters__dates" role="group" aria-labelledby="research-map-dates-label">
        <span id="research-map-dates-label" className="research-map-filters__section-label">创建日期</span>
        <div className="research-map-filters__date-field">
          <label htmlFor="research-map-date-from">开始日期</label>
          <Input
            id="research-map-date-from"
            size="sm"
            type="date"
            className="research-map-filters__date-input"
            value={value.fromDate ?? ""}
            onChange={(event) => onChange(withDate(value, "fromDate", event.target.value))}
          />
        </div>
        <div className="research-map-filters__date-field">
          <label htmlFor="research-map-date-through">结束日期</label>
          <Input
            id="research-map-date-through"
            size="sm"
            type="date"
            className="research-map-filters__date-input"
            value={value.throughDate ?? ""}
            onChange={(event) => onChange(withDate(value, "throughDate", event.target.value))}
          />
        </div>
      </div>

      <div className="research-map-filters__lifecycles" role="group" aria-labelledby="research-map-lifecycle-label">
        <div className="research-map-filters__section-head">
          <span id="research-map-lifecycle-label" className="research-map-filters__section-label">生命周期</span>
          <span className="research-map-filters__hint">至少保留一项</span>
        </div>
        <div className="research-map-filters__switches">
          {LIFECYCLES.map((lifecycle) => {
            const checked = value.lifecycles.includes(lifecycle);
            const cannotClear = checked && value.lifecycles.length === 1;
            const switchId = `research-map-lifecycle-${lifecycle}`;
            return (
              <div className="research-map-filters__switch-row" key={lifecycle}>
                <label htmlFor={switchId}>{LIFECYCLE_LABELS[lifecycle]}</label>
                <Switch
                  id={switchId}
                  checked={checked}
                  disabled={cannotClear}
                  ariaLabel={LIFECYCLE_LABELS[lifecycle]}
                  onChange={() => changeLifecycle(lifecycle)}
                />
              </div>
            );
          })}
        </div>
      </div>

      <p className="research-map-filters__summary" aria-label="当前筛选摘要">
        时间：{summary.time}；生命周期：{summary.lifecycle}
      </p>
      {validationMessage ? <p className="research-map-filters__validation" role="alert">{validationMessage}</p> : null}
    </section>
  );
}
