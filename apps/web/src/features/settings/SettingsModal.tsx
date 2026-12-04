import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useLocation, useNavigate, useParams, type Location } from "react-router-dom";
import { CLEW_GITHUB_URL, GitHubMarkIcon } from "../../components/SiteFooter";
import { ConfirmDialog, Icon, IconButton, type IconName } from "../../components/ui";
import { useWebsiteAccount } from "../auth/WebsiteSession";
import { PersonalizationPanel } from "./PersonalizationSettingsPage";
import { WeakMarkerSettings } from "./WeakMarkerSettings";
import { VisualizationSettings } from "./VisualizationSettings";
import { FeatureGuidesSettingsPanel } from "../guides";
import {
  ModelsSettingsPanel,
  ProvidersSettingsPanel,
  WebSearchSettingsPanel,
} from "./AiModelSettingsPage";
import { useAiModelSettingsData } from "./useAiModelSettingsData";
import { WebsiteAccountPanel, WebsiteQuotaPanel } from "./WebsiteAccountPage";

export type SettingsSectionId =
  | "personalization"
  | "weak-markers"
  | "visualization"
  | "feature-guides"
  | "models"
  | "providers"
  | "web-search"
  | "account"
  | "quota";

interface NavItem {
  id: SettingsSectionId;
  label: string;
  subtitle: string;
  icon: IconName;
}

interface NavGroup {
  label: string;
  items: NavItem[];
}

export interface SettingsRouteState {
  backgroundLocation?: Location;
  openNavOnMobile?: boolean;
}

function resolveSection(raw: string | undefined, isWebsite: boolean): SettingsSectionId {
  if (raw === "ai-model" || raw === "models") return "models";
  if (raw === "providers") return "providers";
  if (raw === "weak-markers") return "weak-markers";
  if (raw === "visualization") return "visualization";
  if (raw === "feature-guides") return "feature-guides";
  if (raw === "web-search") return "web-search";
  if (raw === "account" && isWebsite) return "account";
  if (raw === "quota" && isWebsite) return "quota";
  return "personalization";
}

function AiSectionContent({
  section,
  onNavigateSection,
}: {
  section: "models" | "providers" | "web-search";
  onNavigateSection: (next: SettingsSectionId) => void;
}) {
  const data = useAiModelSettingsData();
  if (section === "models") {
    return <ModelsSettingsPanel data={data} onGoToProviders={() => onNavigateSection("providers")} />;
  }
  if (section === "providers") {
    return <ProvidersSettingsPanel data={data} onGoToModels={() => onNavigateSection("models")} />;
  }
  return <WebSearchSettingsPanel data={data} />;
}

/**
 * 路由驱动的设置居中弹窗（/settings/:section）：
 * 叠在来源页面之上，关闭或 Esc 返回来源页；左侧 204px 导航区分偏好 / AI（模型、供应商与密钥、联网搜索）/ 账号，
 * 窄屏 <900px 自动切换为全屏「分类列表 → 详情」两级钻取。
 */
export function SettingsModal() {
  const { section: rawSection } = useParams();
  const location = useLocation();
  const navigate = useNavigate();
  const website = useWebsiteAccount();
  const isWebsite = Boolean(website);
  const isAdmin = website?.user.role === "admin";
  const routeState = (location.state as SettingsRouteState | null) ?? null;

  const activeSection = resolveSection(rawSection, isWebsite);
  const [mobileView, setMobileView] = useState<"nav" | "detail">(() =>
    routeState?.openNavOnMobile ? "nav" : "detail",
  );
  const [paneLeaveSeq, setPaneLeaveSeq] = useState(0);
  const [dirty, setDirty] = useState(false);
  const [pendingAction, setPendingAction] = useState<(() => void) | null>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const paneBodyRef = useRef<HTMLDivElement>(null);

  const navGroups = useMemo<NavGroup[]>(() => {
    const groups: NavGroup[] = [
      {
        label: "偏好",
        items: [
          {
            id: "personalization",
            label: "个性化",
            subtitle: "设置个人背景、各领域认知水平，以及回答风格与详略程度。",
            icon: "user",
          },
          {
            id: "weak-markers",
            label: "弱标记",
            subtitle: "控制回答中概念与启发标记的自动显示，以及弹窗解释的默认模式。",
            icon: "sparkles",
          },
          {
            id: "visualization",
            label: "回答内可视化",
            subtitle: "控制回答与完整详讲是否按需生成交互图解（Mermaid 与 2D/3D 演示）。",
            icon: "layers",
          },
          {
            id: "feature-guides",
            label: "功能介绍",
            subtitle: "随时回看核心功能演示，或控制首次进入时是否自动弹出引导。",
            icon: "play",
          },
        ],
      },
      {
        label: "AI",
        items: [
          {
            id: "models",
            label: "模型",
            subtitle: "指定默认对话与辅助模型，并在各供应商下启用可用模型。",
            icon: "cpu",
          },
          {
            id: "providers",
            label: "供应商与密钥",
            subtitle: "按供应商配置 API Key、自定义端点与第三方账号授权。",
            icon: "key",
          },
          {
            id: "web-search",
            label: "联网搜索",
            subtitle: "设置联网搜索服务路由、策略与第三方凭证。",
            icon: "globe",
          },
        ],
      },
    ];
    if (isWebsite) {
      groups.push({
        label: "账号",
        items: [
          {
            id: "account",
            label: "账号与数据",
            subtitle: "绑定邮箱跨设备保存记录，或清理访客与账号数据。",
            icon: "shield",
          },
          {
            id: "quota",
            label: "免费额度",
            subtitle: "查看平台赠送额度的使用进度与可用余额。",
            icon: "receipt",
          },
        ],
      });
    }
    return groups;
  }, [isWebsite]);

  const activeItem = useMemo(() => {
    for (const group of navGroups) {
      const found = group.items.find((item) => item.id === activeSection);
      if (found) return found;
    }
    return navGroups[0]!.items[0]!;
  }, [activeSection, navGroups]);

  const returnPath = useMemo(() => {
    const bg = routeState?.backgroundLocation;
    if (bg && !bg.pathname.startsWith("/settings")) {
      return `${bg.pathname}${bg.search}${bg.hash}`;
    }
    return "/";
  }, [routeState?.backgroundLocation]);

  const performClose = useCallback(() => {
    setDirty(false);
    navigate(returnPath);
  }, [navigate, returnPath]);

  const performSectionSwitch = useCallback(
    (next: SettingsSectionId) => {
      setDirty(false);
      setMobileView("detail");
      if (next !== activeSection) {
        navigate(`/settings/${next}`, {
          replace: true,
          state: routeState?.backgroundLocation
            ? { backgroundLocation: routeState.backgroundLocation }
            : undefined,
        });
      }
    },
    [activeSection, navigate, routeState?.backgroundLocation],
  );

  const performOpenAdmin = useCallback(() => {
    setDirty(false);
    navigate("/admin");
  }, [navigate]);

  const guarded = useCallback(
    (action: () => void) => {
      if (dirty) {
        setPendingAction(() => action);
      } else {
        action();
      }
    },
    [dirty],
  );

  useEffect(() => {
    const prevFocus = document.activeElement as HTMLElement | null;
    panelRef.current?.focus();
    return () => {
      prevFocus?.focus?.();
    };
  }, []);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      if (pendingAction) return;
      const openSubDialog = document.querySelector(".clew-dialog-backdrop, .model-picker-menu, .privacy-notice-scrim");
      if (openSubDialog) return;
      event.preventDefault();
      guarded(performClose);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [guarded, pendingAction, performClose]);

  useEffect(() => {
    setDirty(false);
    if (paneBodyRef.current) paneBodyRef.current.scrollTop = 0;
  }, [activeSection]);

  return (
    <div
      className="settings-modal-scrim"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) {
          guarded(performClose);
        }
      }}
    >
      <div
        ref={panelRef}
        className={`settings-modal ${mobileView === "nav" ? "is-mobile-nav" : "is-mobile-detail"}`}
        role="dialog"
        aria-modal="true"
        aria-label="设置"
        tabIndex={-1}
      >
        <aside className="settings-nav" aria-label="设置分类">
          <div className="settings-nav__head">
            <h1 className="settings-nav__title">设置</h1>
            <div className="settings-nav__mobile-close">
              <IconButton icon="close" aria-label="关闭设置" onClick={() => guarded(performClose)} />
            </div>
          </div>

          <div className="settings-nav__groups">
            {navGroups.map((group) => (
              <div key={group.label} className="settings-nav__group">
                <p className="settings-nav__group-label">{group.label}</p>
                {group.items.map((item) => {
                  const isActive = item.id === activeSection;
                  return (
                    <button
                      key={item.id}
                      type="button"
                      className={`settings-nav__item${isActive ? " is-active" : ""}`}
                      aria-current={isActive ? "page" : undefined}
                      onClick={() => guarded(() => performSectionSwitch(item.id))}
                    >
                      <Icon name={item.icon} size={15} className="settings-nav__item-icon" />
                      <span>{item.label}</span>
                      <Icon name="chevron-down" size={14} className="settings-nav__chevron" />
                    </button>
                  );
                })}
              </div>
            ))}
          </div>

          <div className="settings-nav__foot">
            {isAdmin ? (
              <button
                type="button"
                className="settings-nav__admin-link"
                onClick={() => guarded(performOpenAdmin)}
              >
                <span className="settings-nav__admin-left">
                  <Icon name="shield" size={14} />
                  <span>网站管理</span>
                </span>
                <Icon name="external-link" size={13} />
              </button>
            ) : null}
            <a
              className="settings-nav__ext-link"
              href={CLEW_GITHUB_URL}
              target="_blank"
              rel="noopener noreferrer"
            >
              <span className="settings-nav__admin-left">
                <GitHubMarkIcon size={14} />
                <span>GitHub</span>
              </span>
              <Icon name="external-link" size={13} />
            </a>
          </div>
        </aside>

        <section className="settings-pane" aria-label={activeItem.label}>
          <header className="settings-pane__head">
            <div className="settings-pane__head-left">
              <div className="settings-pane__mobile-back">
                <IconButton
                  icon="arrow-left"
                  aria-label="返回设置分类"
                  onClick={() =>
                    guarded(() => {
                      setPaneLeaveSeq((seq) => seq + 1);
                      setMobileView("nav");
                    })
                  }
                />
              </div>
              <div>
                <h2 className="settings-pane__title">{activeItem.label}</h2>
                <p className="settings-pane__subtitle">{activeItem.subtitle}</p>
              </div>
            </div>
            <IconButton icon="close" aria-label="关闭设置" onClick={() => guarded(performClose)} />
          </header>

          <div ref={paneBodyRef} className="settings-pane__body">
            {activeSection === "personalization" ? (
              <PersonalizationPanel onDirtyChange={setDirty} />
            ) : activeSection === "weak-markers" ? (
              <WeakMarkerSettings onDirtyChange={setDirty} />
            ) : activeSection === "visualization" ? (
              <VisualizationSettings paneLeaveSeq={paneLeaveSeq} />
            ) : activeSection === "feature-guides" ? (
              <FeatureGuidesSettingsPanel />
            ) : activeSection === "models" || activeSection === "providers" || activeSection === "web-search" ? (
              <AiSectionContent section={activeSection} onNavigateSection={(next) => guarded(() => performSectionSwitch(next))} />
            ) : activeSection === "account" ? (
              <WebsiteAccountPanel />
            ) : activeSection === "quota" ? (
              <WebsiteQuotaPanel />
            ) : null}
          </div>
        </section>
      </div>

      <ConfirmDialog
        open={Boolean(pendingAction)}
        title="放弃未保存的改动？"
        description="当前页面有尚未保存的更改，离开后将丢失这些修改。"
        confirmLabel="放弃改动"
        cancelLabel="继续编辑"
        tone="danger"
        onCancel={() => setPendingAction(null)}
        onConfirm={() => {
          const next = pendingAction;
          setPendingAction(null);
          next?.();
        }}
      />
    </div>
  );
}
