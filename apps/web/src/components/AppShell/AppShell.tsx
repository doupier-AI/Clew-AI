import { useEffect, useRef, useState } from "react";
import { Outlet, useLocation } from "react-router-dom";
import { useMediaQuery } from "../../app/useMediaQuery";
import { Icon } from "../ui";
import { BrainOrbDock } from "../../features/memory/BrainOrbDock";
import { ChatSidebar } from "../../features/navigation/ChatSidebar";
import { PersonalizationOnboarding } from "../../features/settings/PersonalizationOnboarding";
import { WebsiteUsageNotice } from "../../features/settings/WebsiteAccountPage";

/**
 * DirectChat 正式产品壳层：宽屏固定展示深石墨会话侧栏，窄屏提供统一轻薄移动顶栏与显性会话侧栏按钮；
 * 顶层保持稳定单壳结构，使右下角 3D 脑云球在普通工作区与 /knowledge 间常驻不卸载（仅 /map 隐藏）。
 */
export function AppShell() {
  const wide = useMediaQuery("(min-width: 900px)");
  const location = useLocation();
  const mode = wide ? "fixed" : "overlay";
  const isKnowledge = location.pathname === "/knowledge";
  const isMap = location.pathname === "/map";
  const isImmersive = isKnowledge || isMap;
  const [mobileDrawerOpen, setMobileDrawerOpen] = useState(false);
  const mobileTriggerRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (mode === "fixed" || isImmersive) {
      setMobileDrawerOpen(false);
    }
  }, [isImmersive, mode]);

  return (
    <div
      className={
        isMap
          ? "app-shell app-shell--immersive-map"
          : isKnowledge
            ? "app-shell app-shell--immersive-knowledge"
            : "app-shell app-shell--direct-chat"
      }
    >
      {!isImmersive ? (
        <a className="skip-link" href="#main-content">
          跳到主要内容
        </a>
      ) : null}
      <div className="app-body">
        {!isImmersive && mode === "overlay" ? (
          <header className="mobile-app-bar">
            <button
              ref={mobileTriggerRef}
              type="button"
              className="mobile-app-bar__menu"
              aria-label="打开会话列表"
              aria-expanded={mobileDrawerOpen}
              onClick={() => setMobileDrawerOpen(true)}
            >
              <Icon name="list" size={18} />
            </button>
            <span className="mobile-app-bar__brand">Clew</span>
          </header>
        ) : null}
        {!isImmersive ? (
          <ChatSidebar
            mode={mode}
            open={mode === "overlay" ? mobileDrawerOpen : undefined}
            onOpenChange={mode === "overlay" ? setMobileDrawerOpen : undefined}
            externalTriggerRef={mode === "overlay" ? mobileTriggerRef : undefined}
          />
        ) : null}
        <main className="app-main" id="main-content">
          {!isImmersive ? <WebsiteUsageNotice /> : null}
          <Outlet />
        </main>
      </div>
      <PersonalizationOnboarding />
      {!isMap ? <BrainOrbDock /> : null}
    </div>
  );
}
