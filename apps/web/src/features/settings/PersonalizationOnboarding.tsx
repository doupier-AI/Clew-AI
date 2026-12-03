import { useId, useMemo } from "react";
import {
  PERSONALIZATION_CUSTOM_DOMAIN_MAX_LENGTH,
  PERSONALIZATION_DOMAINS,
  PERSONALIZATION_EDUCATION_LEVELS,
  type PersonalizationDomain,
  type PersonalizationEducationLevel,
} from "@clew/capture-contracts";
import onboardingIllustration from "../../assets/onboarding-role-illustration.jpg";
import { useActivePathname } from "../../app/active-route";
import { Dialog, Select, type SelectOption } from "../../components/ui";
import { usePersonalizationSettings } from "./usePersonalizationSettings";

/**
 * 首次轻量个人背景引导居中弹窗：
 * - 首次进入产品即弹出（含脑云与研究图谱，仅在 /settings/* 与 /admin 下隐藏）；
 * - 仅收集轻量基础背景（学历/阶段 + 专业/职业领域），绝不塞入两级领域认知树；
 * - 不可通过 Esc / 点击遮罩 / × 关闭，直到用户选填并点「开始使用」或点击「跳过」；
 * - 读取设置失败时静默不弹，避免出现无法关闭的报错窗。
 */
export function PersonalizationOnboarding() {
  const pathname = useActivePathname();
  const state = usePersonalizationSettings();
  const educationLabelId = useId();
  const educationSelectId = useId();
  const domainLabelId = useId();
  const domainSelectId = useId();
  const customDomainInputId = useId();

  const educationOptions = useMemo<SelectOption[]>(
    () => [
      { value: "", label: "未设置" },
      ...PERSONALIZATION_EDUCATION_LEVELS.map((level) => ({ value: level, label: level })),
    ],
    [],
  );

  const domainOptions = useMemo<SelectOption[]>(
    () => [
      { value: "", label: "未设置" },
      ...PERSONALIZATION_DOMAINS.map((domain) => ({ value: domain, label: domain })),
    ],
    [],
  );

  if (pathname === "/settings" || pathname.startsWith("/settings/") || pathname === "/admin") return null;
  if (state.settings?.onboardingCompleted) return null;
  if (!state.draft) return null;

  const selectedEducation = state.draft.educationLevel ?? "";
  const selectedDomain = state.draft.domains[0] ?? "";
  const canConfirm = Boolean(selectedEducation || selectedDomain) && !state.saving;

  return (
    <Dialog
      open
      dismissible={false}
      size="md"
      ariaLabelledBy="personalization-welcome"
      ariaDescribedBy="personalization-welcome-desc"
      className="onboarding-modal"
    >
      <div className="onboarding-modal__media">
        <img
          src={onboardingIllustration}
          alt=""
          width={960}
          height={640}
          className="onboarding-modal__art"
        />
      </div>

      <div className="onboarding-modal__body">
        <h2 id="personalization-welcome" className="onboarding-modal__title">
          让回答更适合你
        </h2>
        <p id="personalization-welcome-desc" className="onboarding-modal__desc">
          简单选择你的学历/阶段或专业领域，Clew 会在需要时调整举例与讲解起点；之后可在「设置 → 个性化」随时修改或细化各领域认知水平。
        </p>

        <form
          className="onboarding-modal__form"
          onSubmit={(event) => {
            event.preventDefault();
            if (!canConfirm) return;
            void state.save(false);
          }}
        >
          <fieldset className="onboarding-modal__fieldset" disabled={state.saving}>
            <legend className="sr-only">首次基础背景设置</legend>

            <div className="onboarding-modal__field">
              <label id={educationLabelId} htmlFor={educationSelectId} className="onboarding-modal__label">
                学历/阶段（可选）
              </label>
              <Select
                id={educationSelectId}
                ariaLabelledBy={educationLabelId}
                value={selectedEducation}
                options={educationOptions}
                placeholder="选择学历或学习阶段"
                disabled={state.saving}
                onChange={(nextValue) =>
                  state.change({
                    educationLevel: nextValue ? (nextValue as PersonalizationEducationLevel) : null,
                  })
                }
              />
            </div>

            <div className="onboarding-modal__field">
              <label id={domainLabelId} htmlFor={domainSelectId} className="onboarding-modal__label">
                专业/职业领域（可选）
              </label>
              <Select
                id={domainSelectId}
                ariaLabelledBy={domainLabelId}
                value={selectedDomain}
                options={domainOptions}
                placeholder="选择主要专业或职业领域"
                disabled={state.saving}
                onChange={(nextValue) =>
                  state.change({
                    domains: nextValue ? [nextValue as PersonalizationDomain] : [],
                    customDomain: nextValue === "其它" ? state.draft?.customDomain ?? "" : "",
                  })
                }
              />
            </div>

            {selectedDomain === "其它" ? (
              <div className="onboarding-modal__field onboarding-modal__field--other">
                <label htmlFor={customDomainInputId} className="onboarding-modal__label">
                  具体专业或行业领域（可选）
                </label>
                <input
                  id={customDomainInputId}
                  type="text"
                  className="onboarding-modal__underline-input"
                  maxLength={PERSONALIZATION_CUSTOM_DOMAIN_MAX_LENGTH}
                  value={state.draft.customDomain}
                  placeholder="例如：图书情报、生物制药、法务合规…"
                  autoComplete="off"
                  onChange={(event) => state.change({ customDomain: event.target.value })}
                />
              </div>
            ) : null}

            {state.error ? (
              <p className="onboarding-modal__error" role="alert">
                {state.error}
              </p>
            ) : null}

            <div className="onboarding-modal__actions">
              <button
                type="button"
                className="clew-ui-btn clew-ui-btn--ghost"
                disabled={state.saving}
                onClick={() => void state.save(true)}
              >
                跳过
              </button>
              <button
                type="submit"
                className="clew-ui-btn clew-ui-btn--primary"
                disabled={!canConfirm}
              >
                {state.saving ? "保存中…" : "开始使用"}
              </button>
            </div>
          </fieldset>
        </form>
      </div>
    </Dialog>
  );
}
