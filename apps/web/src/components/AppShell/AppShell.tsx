import { Outlet, useLocation } from "react-router-dom";
import { useMediaQuery } from "../../app/useMediaQuery";
import { BrainOrbDock } from "../../features/memory/BrainOrbDock";
import { ChatSidebar } from "../../features/navigation/ChatSidebar";
import { PersonalizationOnboarding } from "../../features/settings/PersonalizationOnboarding";
import { WebsiteUsageNotice } from "../../features/settings/WebsiteAccountPage";

/**
 * DirectChat 正式产品壳层：宽屏固定展示深石墨会话侧栏，窄屏通过按钮打开覆盖侧栏；
 * 顶层保持稳定单壳结构，使右下角 3D 脑云球在普通工作区与 /knowledge 间常驻不卸载（仅 /map 隐藏）。
 */
export function AppShell() {
  const wide = useMediaQuery("(min-width: 900px)");
  const location = useLocation();
  const mode = wide ? "fixed" : "overlay";
  const isKnowledge = location.pathname === "/knowledge";
  const isMap = location.pathname === "/map";
  const isImmersive = isKnowledge || isMap;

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
        {!isImmersive ? <ChatSidebar mode={mode} /> : null}
        <main className="app-main" id="main-content">
          <Outlet />
        </main>
      </div>
      {!isImmersive ? <WebsiteUsageNotice /> : null}
      <PersonalizationOnboarding />
      {!isMap ? <BrainOrbDock /> : null}
    </div>
  );
}
