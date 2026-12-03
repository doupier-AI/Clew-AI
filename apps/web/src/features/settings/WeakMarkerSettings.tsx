import { useCallback, useEffect, useState } from "react";
import {
  DEFAULT_EXPLANATION_MODE,
  type ExplanationMode,
  type WeakMarkerPreferences,
} from "@clew/capture-contracts";
import { useServices } from "../../app/services";
import { SegmentedControl, Switch } from "../../components/ui";

const EXPLANATION_MODE_OPTIONS: ReadonlyArray<{ value: ExplanationMode; label: string }> = [
  { value: "compact", label: "紧凑精讲" },
  { value: "detailed", label: "完整详讲" },
];

function normalizeWeakMarkerDraft(value: WeakMarkerPreferences): Required<WeakMarkerPreferences> {
  return {
    concept: value.concept,
    insight: value.insight,
    explanationMode: value.explanationMode ?? DEFAULT_EXPLANATION_MODE,
  };
}

export function WeakMarkerSettings({ onDirtyChange }: { onDirtyChange?: (dirty: boolean) => void }) {
  const { api } = useServices();
  const [savedValue, setSavedValue] = useState<Required<WeakMarkerPreferences>>();
  const [draft, setDraft] = useState<Required<WeakMarkerPreferences>>();
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState<string>();

  const load = useCallback(async () => {
    setError(undefined);
    try {
      const result = normalizeWeakMarkerDraft(await api.getWeakMarkerSettings());
      setSavedValue(result);
      setDraft(result);
    } catch {
      setError("读取弱标记设置失败，请重试。");
    }
  }, [api]);

  useEffect(() => {
    void load();
  }, [load]);

  const dirty = Boolean(
    savedValue && draft && (
      savedValue.concept !== draft.concept
      || savedValue.insight !== draft.insight
      || savedValue.explanationMode !== draft.explanationMode
    ),
  );

  useEffect(() => {
    onDirtyChange?.(dirty);
  }, [dirty, onDirtyChange]);

  useEffect(() => () => {
    onDirtyChange?.(false);
  }, [onDirtyChange]);

  const save = async () => {
    if (!draft || saving) return;
    setSaving(true);
    setSaved(false);
    setError(undefined);
    try {
      const updated = normalizeWeakMarkerDraft(await api.updateWeakMarkerSettings(draft));
      setSavedValue(updated);
      setDraft(updated);
      setSaved(true);
    } catch {
      setError("保存弱标记设置失败，当前选择已保留，请重试。");
    } finally {
      setSaving(false);
    }
  };

  if (!draft) {
    return (
      <section className="settings-stack" aria-labelledby="weak-marker-heading">
        <div className="settings-card">
          <h3 id="weak-marker-heading" className="settings-card__title">弱标记</h3>
          {error ? (
            <>
              <p className="settings-banner settings-banner--error" role="alert">{error}</p>
              <div>
                <button type="button" className="clew-ui-btn clew-ui-btn--secondary" onClick={() => void load()}>
                  重新读取弱标记设置
                </button>
              </div>
            </>
          ) : (
            <p className="settings-note" role="status">正在读取弱标记设置…</p>
          )}
        </div>
      </section>
    );
  }

  return (
    <section className="settings-stack" aria-labelledby="weak-marker-heading">
      <form
        className="settings-card"
        onSubmit={(event) => {
          event.preventDefault();
          void save();
        }}
      >
        <div className="settings-card__head">
          <div>
            <h3 id="weak-marker-heading" className="settings-card__title">自动标注类型</h3>
            <p className="settings-card__desc">选择回答中自动标记的内容。点击标记可流式查看解释，再决定是否创建子节点。</p>
          </div>
        </div>

        <fieldset className="settings-fieldset-reset" disabled={saving}>
          <legend className="sr-only">弱标记类型</legend>
          <div className="settings-rows">
            {([
              ["concept", "概念", "标记有明确知识边界、可独立理解的概念、理论或方法。"],
              ["insight", "启发", "标记值得继续思考的观点、联系或问题，帮助拓宽思路。"],
            ] as const).map(([key, label, hint]) => (
              <div className="settings-row settings-row--switch" key={key}>
                <div className="settings-row__meta">
                  <span className="settings-row__label">{label}</span>
                  <p id={`weak-marker-${key}-hint`} className="settings-row__hint">{hint}</p>
                </div>
                <div className="settings-row__control settings-row__control--end">
                  <Switch
                    checked={draft[key]}
                    ariaLabel={label}
                    ariaDescribedBy={`weak-marker-${key}-hint`}
                    disabled={saving}
                    onChange={(next) => {
                      setDraft({ ...draft, [key]: next });
                      setSaved(false);
                    }}
                  />
                </div>
              </div>
            ))}

            <div className="settings-row">
              <div className="settings-row__meta">
                <span className="settings-row__label">弹窗解释默认模式</span>
                <p id="weak-marker-explanation-mode-hint" className="settings-row__hint">
                  紧凑精讲（默认）快速给出要点并关闭思考，可在弹窗底部单向深度展开；完整详讲直接完整展开并支持折叠思考过程。
                </p>
              </div>
              <div className="settings-row__control">
                <SegmentedControl
                  value={draft.explanationMode}
                  options={EXPLANATION_MODE_OPTIONS}
                  ariaLabel="弹窗解释默认模式"
                  disabled={saving}
                  onChange={(next) => {
                    setDraft({ ...draft, explanationMode: next });
                    setSaved(false);
                  }}
                />
              </div>
            </div>
          </div>
        </fieldset>

        <p className="settings-note">
          保存后按所选类型显示已有标记，新发起的划词与弱标记弹窗将按默认模式实时生效。已生成的解释和子节点保留；开启后不自动补标旧回答。
        </p>

        <div className="settings-foot">
          <div>
            {saved ? <p className="settings-banner settings-banner--ok" role="status">弱标记设置已保存。</p> : null}
            {error ? <p className="settings-banner settings-banner--error" role="alert">{error}</p> : null}
          </div>
          <div className="settings-foot__actions">
            <button
              type="submit"
              disabled={saving}
              className={`clew-ui-btn ${dirty ? "clew-ui-btn--primary" : "clew-ui-btn--secondary"}`}
            >
              {saving ? "保存弱标记设置中…" : "保存弱标记设置"}
            </button>
          </div>
        </div>
      </form>
    </section>
  );
}
