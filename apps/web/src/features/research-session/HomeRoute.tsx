import { useEffect, useState } from "react";
import { Navigate } from "react-router-dom";
import type { ResearchSessionRecord } from "@clew/capture-contracts";
import { apiErrorCopy, isApiErrorCode, isUnauthorized } from "../../api/errors";
import { sessionEntryPath } from "../../app/paths";
import { useServices } from "../../app/services";
import { Skeleton } from "../../components/Skeleton/Skeleton";
import { Button } from "../../components/ui";
import { SessionGate } from "../auth/LocalSession";
import { StartPage } from "./StartPage";

type HomeState =
  | { kind: "loading" }
  | { kind: "error"; error: unknown }
  | { kind: "ready"; sessions: ResearchSessionRecord[] };

/** 路由 /：有最近会话则恢复到最新一条，没有会话时显示开始页。 */
export function HomeRoute() {
  const { api } = useServices();
  const [state, setState] = useState<HomeState>({ kind: "loading" });
  const [reloadNonce, setReloadNonce] = useState(0);

  useEffect(() => {
    let stale = false;
    api.listResearchSessions({ status: "active" }).then(
      (sessions) => {
        if (!stale) setState({ kind: "ready", sessions });
      },
      (error) => {
        if (!stale) setState({ kind: "error", error });
      },
    );
    return () => {
      stale = true;
    };
  }, [api, reloadNonce]);

  if (state.kind === "loading") {
    return (
      <div className="page page--start">
        <h1 className="sr-only">正在打开 Clew</h1>
        <div className="skeleton-stack" aria-hidden="true">
          <Skeleton variant="title" width="16rem" />
          <Skeleton variant="text" width="24rem" />
          <Skeleton variant="block" />
        </div>
      </div>
    );
  }

  if (state.kind === "error") {
    if (isUnauthorized(state.error)) {
      return <SessionGate onConnected={() => setReloadNonce((nonce) => nonce + 1)} />;
    }
    const copy = apiErrorCopy(state.error);
    return (
      <div className="page page--start status-view">
        <div className="status-view__card">
          <p className="status-view__eyebrow">CLEW</p>
          <h1 className="page__title">{isApiErrorCode(state.error, "local_access_denied") ? "来源被拒绝" : "暂时无法打开 Clew"}</h1>
          <p className="page__lead">{copy.body}</p>
          {isApiErrorCode(state.error, "local_access_denied") ? null : (
            <div className="status-view__actions">
              <Button variant="primary" onClick={() => setReloadNonce((nonce) => nonce + 1)}>
                重试
              </Button>
            </div>
          )}
        </div>
      </div>
    );
  }

  const latest = state.sessions[0];
  if (latest) {
    return <Navigate to={sessionEntryPath(latest)} replace />;
  }
  return <StartPage />;
}
