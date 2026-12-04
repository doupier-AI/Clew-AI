import { useEffect, useRef, useState, type RefObject } from "react";
import { Link, useLocation, useNavigate } from "react-router-dom";
import { useActivePathname } from "../../app/active-route";
import {
  getElementCenter,
  isPrimaryUnmodifiedClick,
  rememberRadialEntry,
  resolveMapTriggerOrigin,
  runRadialViewTransition,
  stripOneShotLocationParams,
} from "../../app/radial-view-transition";
import { DocumentImportModal } from "../documents/DocumentImportModal";
import { FEATURE_GUIDE_MODAL_LAYER_SELECTOR, useFeatureGuides } from "../guides";
import { useServices } from "../../app/services";
import { prefetchMapData } from "./map-view-cache";
import { SessionListPanel } from "./SessionListPanel";

type FooterMenuKind = "archive" | null;

function isEditableElement(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return true;
  return target.isContentEditable;
}

/**
 * 正式产品深石墨侧栏（蓝图 I3）：
 * 顶部 Clew. 字标 + 「新对话」/「精读文档」双入口 + 会话搜索与项目分组树 + 底部五图标工具栏。
 */
export function ChatSidebar({
  mode,
  open: controlledOpen,
  onOpenChange,
  externalTriggerRef,
}: {
  mode: "fixed" | "overlay";
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  externalTriggerRef?: RefObject<HTMLButtonElement | null>;
}) {
  const { api } = useServices();
  const location = useLocation();
  const routerNavigate = useNavigate();
  const activePathname = useActivePathname();
  const { triggerGuide } = useFeatureGuides();

  const isControlled = controlledOpen !== undefined;
  const [internalOpen, setInternalOpen] = useState(mode === "fixed");
  const open = isControlled ? controlledOpen : internalOpen;
  const setOpen = (next: boolean) => {
    if (!isControlled) setInternalOpen(next);
    onOpenChange?.(next);
  };
  const [searchQuery, setSearchQuery] = useState("");
  const [footerMenu, setFooterMenu] = useState<FooterMenuKind>(null);
  const [importModalOpen, setImportModalOpen] = useState(false);

  const archiveButtonRef = useRef<HTMLButtonElement>(null);
  const readDocButtonRef = useRef<HTMLButtonElement>(null);
  const footerRef = useRef<HTMLDivElement>(null);
  const overlayToggleRef = useRef<HTMLButtonElement>(null);
  const restoreOverlayFocusRef = useRef(false);
  const swipeStartRef = useRef<{ x: number; y: number; edge: boolean } | null>(null);

  const closeOverlay = () => {
    restoreOverlayFocusRef.current = true;
    setOpen(false);
  };

  useEffect(() => {
    if (!isControlled) setInternalOpen(mode === "fixed");
  }, [isControlled, mode]);

  useEffect(() => {
    if (mode !== "overlay") return;
    const onTouchStart = (event: TouchEvent) => {
      if (event.touches.length !== 1) {
        swipeStartRef.current = null;
        return;
      }
      const touch = event.touches[0];
      if (!touch) return;
      swipeStartRef.current = {
        x: touch.clientX,
        y: touch.clientY,
        edge: touch.clientX <= 28,
      };
    };
    const onTouchEnd = (event: TouchEvent) => {
      const start = swipeStartRef.current;
      swipeStartRef.current = null;
      if (!start || event.changedTouches.length !== 1) return;
      const touch = event.changedTouches[0];
      if (!touch) return;
      const dx = touch.clientX - start.x;
      const dy = touch.clientY - start.y;
      if (Math.abs(dx) <= Math.abs(dy) * 1.35) return;
      if (!open && start.edge && dx >= 44) {
        setOpen(true);
      } else if (open && dx <= -44) {
        setFooterMenu(null);
        closeOverlay();
      }
    };
    window.addEventListener("touchstart", onTouchStart, { passive: true });
    window.addEventListener("touchend", onTouchEnd, { passive: true });
    return () => {
      window.removeEventListener("touchstart", onTouchStart);
      window.removeEventListener("touchend", onTouchEnd);
    };
  }, [mode, open]);

  useEffect(() => {
    if (mode !== "overlay" || open || !restoreOverlayFocusRef.current) return;
    restoreOverlayFocusRef.current = false;
    (externalTriggerRef?.current ?? overlayToggleRef.current)?.focus();
  }, [externalTriggerRef, mode, open]);

  useEffect(() => {
    if (mode !== "overlay" || !open || footerMenu || importModalOpen) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      closeOverlay();
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [footerMenu, importModalOpen, mode, open]);

  useEffect(() => {
    if (!footerMenu) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.stopPropagation();
      setFooterMenu(null);
      archiveButtonRef.current?.focus();
    };
    const onPointerDown = (event: PointerEvent) => {
      if (!footerRef.current?.contains(event.target as Node)) {
        setFooterMenu(null);
      }
    };
    document.addEventListener("keydown", onKeyDown);
    document.addEventListener("pointerdown", onPointerDown);
    return () => {
      document.removeEventListener("keydown", onKeyDown);
      document.removeEventListener("pointerdown", onPointerDown);
    };
  }, [footerMenu]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.ctrlKey || event.metaKey || event.altKey) return;
      if (event.key !== "n" && event.key !== "N") return;
      if (importModalOpen || isEditableElement(event.target)) return;
      if (document.querySelector(FEATURE_GUIDE_MODAL_LAYER_SELECTOR)) return;
      event.preventDefault();
      setFooterMenu(null);
      if (mode === "overlay") setOpen(false);
      routerNavigate("/research/new");
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [importModalOpen, mode, routerNavigate]);

  const navigate = () => {
    setFooterMenu(null);
    if (mode === "overlay") setOpen(false);
  };

  const toggleFooterMenu = (kind: Exclude<FooterMenuKind, null>) => {
    setFooterMenu((current) => (current === kind ? null : kind));
  };

  if (mode === "overlay" && !open) {
    return (
      <>
        {!isControlled ? (
          <button
            ref={overlayToggleRef}
            type="button"
            className="chat-sidebar-edge-trigger"
            aria-label="打开会话列表"
            onClick={() => setOpen(true)}
          />
        ) : null}
        <DocumentImportModal open={importModalOpen} onClose={() => setImportModalOpen(false)} returnFocusTo={readDocButtonRef} />
      </>
    );
  }

  const mapActive = activePathname === "/map";
  const marksActive = activePathname === "/marks";
  const runsActive = activePathname.startsWith("/run-records");
  const archiveActive = activePathname === "/archive" || activePathname === "/trash";
  const settingsActive = activePathname === "/settings" || activePathname.startsWith("/settings/");

  return (
    <>
      {mode === "overlay" ? (
        <button type="button" className="chat-sidebar-backdrop" aria-label="关闭会话列表" onClick={closeOverlay} />
      ) : null}
      <aside className={`chat-sidebar${mode === "overlay" ? " chat-sidebar--overlay" : ""}`} aria-label="会话列表">
        <div className="chat-sidebar__top">
          <Link className="wordmark" to="/" onClick={navigate} title="Clew · 学习工作空间">
            <span>Clew</span>
            <span className="wordmark__dot" aria-hidden="true">.</span>
          </Link>
          {mode === "overlay" ? (
            <button type="button" className="chat-sidebar__close" aria-label="关闭会话列表" onClick={closeOverlay}>
              <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="square" strokeLinejoin="miter" aria-hidden="true">
                <path d="M3.5 3.5L12.5 12.5M12.5 3.5L3.5 12.5" />
              </svg>
            </button>
          ) : null}
        </div>

        <div className="chat-sidebar__actions">
          <Link className="btn-new-chat" to="/research/new" onClick={navigate}>
            <svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="square" strokeLinejoin="miter" aria-hidden="true">
              <path d="M8 3V13M3 8H13" />
            </svg>
            <span>新对话</span>
            <kbd className="kbd" aria-hidden="true">N</kbd>
          </Link>
          <button
            ref={readDocButtonRef}
            type="button"
            className="btn-read-doc"
            aria-label="精读文档"
            title="精读文档（导入并选择是否翻译）"
            onClick={() => {
              if (
                !triggerGuide("document_reading", {
                  primaryLabel: "开始导入文档",
                  onPrimaryAction: () => setImportModalOpen(true),
                })
              ) {
                setImportModalOpen(true);
              }
            }}
          >
            <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="square" strokeLinejoin="miter" aria-hidden="true">
              <path d="M2.5 3H6.5C7.3 3 8 3.6 8 4.4V13C8 12.4 7.4 12 6.6 12H2.5V3Z" />
              <path d="M13.5 3H9.5C8.7 3 8 3.6 8 4.4V13C8 12.4 8.6 12 9.4 12H13.5V3Z" />
            </svg>
          </button>
        </div>

        <label className="chat-sidebar__search">
          <span className="sr-only">搜索会话标题</span>
          <svg className="chat-sidebar__search-icon" width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="square" strokeLinejoin="miter" aria-hidden="true">
            <circle cx="7" cy="7" r="4.5" />
            <path d="M10.5 10.5L13.5 13.5" />
          </svg>
          <input
            type="search"
            value={searchQuery}
            placeholder="筛选会话…"
            aria-label="搜索会话标题"
            onChange={(event) => setSearchQuery(event.target.value)}
          />
        </label>

        <div className="chat-sidebar__section-label">最近学习</div>
        <div className="chat-sidebar__list chat-sidebar__list--managed">
          <SessionListPanel searchQuery={searchQuery} status="active" onNavigate={navigate} />
        </div>

        <div ref={footerRef} className="chat-sidebar__footer" role="toolbar" aria-label="工作空间工具">
          <Link
            className={`sidebar-icon-btn${mapActive ? " is-active" : ""}`}
            to="/map"
            data-radial-origin="map"
            aria-label="研究图谱"
            title="全局图谱"
            onPointerEnter={() => prefetchMapData(api)}
            onFocus={() => prefetchMapData(api)}
            onClick={(event) => {
              if (!isPrimaryUnmodifiedClick(event)) return;
              event.preventDefault();
              if (location.pathname === "/map") {
                navigate();
                return;
              }
              const origin = getElementCenter(event.currentTarget, 18) ?? resolveMapTriggerOrigin();
              const from = stripOneShotLocationParams(`${location.pathname}${location.search}${location.hash}`);
              const returnTo = from.startsWith("/map") ? "/" : from;
              rememberRadialEntry("map", { origin, returnTo });
              void runRadialViewTransition({
                ...origin,
                direction: "expand",
                target: "map",
                backdropColor: "#202426",
                updateDom: () => {
                  navigate();
                  routerNavigate("/map", { state: { radialReturnTo: returnTo } });
                },
              });
            }}
          >
            <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="square" strokeLinejoin="miter" aria-hidden="true">
              <circle cx="4" cy="4" r="2" />
              <circle cx="12" cy="5" r="2" />
              <circle cx="7.5" cy="12" r="2" />
              <path d="M5.8 4.6L10 4.9M5 5.8L6.6 10.2M11 6.7L8.6 10.3" />
            </svg>
          </Link>

          <Link
            className={`sidebar-icon-btn${marksActive ? " is-active" : ""}`}
            to="/marks"
            aria-label="标记与笔记"
            title="标记与笔记"
            onClick={navigate}
          >
            <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="square" strokeLinejoin="miter" aria-hidden="true">
              <path d="M4 2.5H12V13.5L8 10.7L4 13.5V2.5Z" />
            </svg>
          </Link>

          <Link
            className={`sidebar-icon-btn${runsActive ? " is-active" : ""}`}
            to="/run-records"
            aria-label="Token 与运行记录"
            title="Token 消耗 / 运行记录"
            onClick={navigate}
          >
            <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="square" strokeLinejoin="miter" aria-hidden="true">
              <path d="M2.5 13H13.5M4 13V8.5M8 13V4.5M12 13V6.5" />
            </svg>
          </Link>

          <div className="sidebar-footer__menu-anchor">
            <button
              ref={archiveButtonRef}
              type="button"
              className={`sidebar-icon-btn${archiveActive ? " is-active" : ""}`}
              aria-label="归档与回收站"
              title="归档 / 回收站"
              aria-haspopup="menu"
              aria-expanded={footerMenu === "archive"}
              onClick={() => toggleFooterMenu("archive")}
            >
              <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="square" strokeLinejoin="miter" aria-hidden="true">
                <path d="M2.5 3.5H13.5V6H2.5V3.5Z" />
                <path d="M3.5 6V13H12.5V6" />
                <path d="M6.5 8.8H9.5" />
              </svg>
            </button>
            {footerMenu === "archive" ? (
              <div className="sidebar-footer__menu" role="menu" aria-label="归档与回收站">
                <Link role="menuitem" to="/archive" onClick={navigate}>已归档</Link>
                <Link role="menuitem" to="/trash" onClick={navigate}>回收站</Link>
              </div>
            ) : null}
          </div>

          <Link
            className={`sidebar-icon-btn${settingsActive ? " is-active" : ""}`}
            to="/settings/personalization"
            state={
              location.pathname === "/settings" || location.pathname.startsWith("/settings/")
                ? location.state
                : { backgroundLocation: location, openNavOnMobile: mode === "overlay" }
            }
            aria-label="设置"
            title="设置"
            onClick={navigate}
          >
            <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="square" strokeLinejoin="miter" aria-hidden="true">
              <circle cx="8" cy="8" r="2.2" />
              <path d="M8 2.2V3.8M8 12.2V13.8M2.2 8H3.8M12.2 8H13.8M3.9 3.9L5 5M11 11L12.1 12.1M12.1 3.9L11 5M5 11L3.9 12.1" />
            </svg>
          </Link>
        </div>
      </aside>

      <DocumentImportModal open={importModalOpen} onClose={() => setImportModalOpen(false)} returnFocusTo={readDocButtonRef} />
    </>
  );
}
