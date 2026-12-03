import { lazy, Suspense, type ReactNode } from "react";
import { Navigate, Route, Routes, useLocation, useParams, type Location } from "react-router-dom";
import { AppShell } from "../components/AppShell/AppShell";
import { HomeRoute } from "../features/research-session/HomeRoute";
import { FeatureGuideModal, FeatureGuideProvider } from "../features/guides";
import { NotFoundPage } from "../features/research-session/NotFoundPage";
import { ResearchSessionWorkspace } from "../features/research-session/ResearchSessionWorkspace";
import { StartPage } from "../features/research-session/StartPage";
import type { SettingsRouteState } from "../features/settings/SettingsModal";
import { stableNodePath } from "./paths";
import { PRODUCTION_ROUTE_PATHS } from "./production-surface";
import { ActivePathnameContext } from "./active-route";

const KnowledgePage = lazy(() =>
  import("../features/memory/KnowledgePage").then((module) => ({ default: module.KnowledgePage })),
);
const ResearchMapLandingPage = lazy(() =>
  import("../features/navigation/ResearchMapLandingPage").then((module) => ({ default: module.ResearchMapLandingPage })),
);
const SettingsModal = lazy(() =>
  import("../features/settings/SettingsModal").then((module) => ({ default: module.SettingsModal })),
);
const WebsiteAdminPage = lazy(() =>
  import("../features/settings/WebsiteAdminPage").then((module) => ({ default: module.WebsiteAdminPage })),
);
const ChatRunRecordsPage = lazy(() =>
  import("../features/run-records/ChatRunRecordsPage").then((module) => ({ default: module.ChatRunRecordsPage })),
);
const TrashPage = lazy(() =>
  import("../features/trash/TrashPage").then((module) => ({ default: module.TrashPage })),
);
const ArchivePage = lazy(() =>
  import("../features/archive/ArchivePage").then((module) => ({ default: module.ArchivePage })),
);
const MarksPage = lazy(() =>
  import("../features/research-session/MarksPage").then((module) => ({ default: module.MarksPage })),
);
const DocumentStartPage = lazy(() =>
  import("../features/documents/DocumentStartPage").then((module) => ({ default: module.DocumentStartPage })),
);

function withLazyRouteSuspense(element: ReactNode): ReactNode {
  return <Suspense fallback={null}>{element}</Suspense>;
}

function formalRoutePath(path: Exclude<(typeof PRODUCTION_ROUTE_PATHS)[number], "/">): string {
  return path.slice(1);
}

/**
 * 会话地址单向转向稳定节点地址：根节点 ID 与会话 ID 相同，
 * 保留查询参数与路由 state（开始页首问）。
 */
function SessionRedirect() {
  const { sessionId = "" } = useParams();
  const location = useLocation();
  return (
    <Navigate
      to={`${stableNodePath(sessionId)}${location.search}`}
      replace
      state={location.state}
    />
  );
}

function isSettingsPathname(pathname: string): boolean {
  return pathname === "/settings" || pathname.startsWith("/settings/");
}

export function AppRoutes() {
  const location = useLocation();
  const routeState = (location.state as SettingsRouteState | null) ?? null;
  const settingsOpen = isSettingsPathname(location.pathname);

  const backgroundLocation: Location | undefined = settingsOpen
    ? routeState?.backgroundLocation && !isSettingsPathname(routeState.backgroundLocation.pathname)
      ? routeState.backgroundLocation
      : { ...location, pathname: "/research/new", search: "", hash: "" }
    : undefined;

  return (
    <ActivePathnameContext.Provider value={location.pathname}>
      <FeatureGuideProvider>
        <Routes location={backgroundLocation ?? location}>
          <Route element={<AppShell />}>
            <Route index element={<HomeRoute />} />
            <Route path={formalRoutePath("/research/new")} element={<StartPage />} />
            <Route path={formalRoutePath("/documents/new")} element={withLazyRouteSuspense(<DocumentStartPage />)} />
            <Route element={<ResearchSessionWorkspace settingsOpen={settingsOpen} />}>
              <Route path={formalRoutePath("/nodes/:nodeId/documents/:documentId")} element={null} />
              <Route path={formalRoutePath("/nodes/:nodeId")} element={null} />
            </Route>
            <Route path={formalRoutePath("/research/:sessionId")} element={<SessionRedirect />} />
            <Route path={formalRoutePath("/marks")} element={withLazyRouteSuspense(<MarksPage />)} />
            <Route path={formalRoutePath("/knowledge")} element={withLazyRouteSuspense(<KnowledgePage />)} />
            <Route path={formalRoutePath("/archive")} element={withLazyRouteSuspense(<ArchivePage />)} />
            <Route path={formalRoutePath("/trash")} element={withLazyRouteSuspense(<TrashPage />)} />
            <Route path={formalRoutePath("/run-records")} element={withLazyRouteSuspense(<ChatRunRecordsPage />)} />
            <Route path={formalRoutePath("/run-records/:runId")} element={withLazyRouteSuspense(<ChatRunRecordsPage />)} />
            <Route path={formalRoutePath("/map")} element={withLazyRouteSuspense(<ResearchMapLandingPage />)} />
            <Route path="*" element={<NotFoundPage />} />
          </Route>
          <Route path={formalRoutePath("/admin")} element={withLazyRouteSuspense(<WebsiteAdminPage />)} />
        </Routes>

        {settingsOpen ? (
          <Routes>
            <Route
              path="/settings"
              element={<Navigate to="/settings/personalization" replace state={location.state} />}
            />
            <Route path="/settings/:section" element={withLazyRouteSuspense(<SettingsModal />)} />
          </Routes>
        ) : null}

        <FeatureGuideModal />
      </FeatureGuideProvider>
    </ActivePathnameContext.Provider>
  );
}
