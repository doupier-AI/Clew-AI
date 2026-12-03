import { useEffect, useState, type ReactNode } from "react";
import { apiErrorCopy } from "../../api/errors";
import { useServices } from "../../app/services";
import { Button } from "../../components/ui";
import { notifySessionReady } from "./session-event";

/** Open a local browser session before mounting pages that read data or start event streams. */
export function LocalSessionBoundary({ children }: { children: ReactNode }) {
  const { api } = useServices();
  const [ready, setReady] = useState(false);
  const [error, setError] = useState<unknown>();

  useEffect(() => {
    let active = true;
    void api.startLocalSession().then(
      () => { if (active) setReady(true); },
      (cause: unknown) => { if (active) setError(cause); },
    );
    return () => { active = false; };
  }, [api]);

  if (ready) return children;
  if (error) return <SessionGate onConnected={() => setReady(true)} initialError={error} />;
  return (
    <div className="page page--session status-view" role="status">
      <div className="status-view__card">
        <p className="status-view__eyebrow">CLEW</p>
        <p className="page__lead">正在连接 Clew……</p>
      </div>
    </div>
  );
}

/** A failed or expired connection can be retried without a pairing code. */
export function SessionGate({ onConnected, initialError }: { onConnected: () => void; initialError?: unknown }) {
  const { api } = useServices();
  const [connecting, setConnecting] = useState(false);
  const [error, setError] = useState(initialError);

  async function reconnect() {
    setConnecting(true);
    setError(undefined);
    try {
      await api.startLocalSession();
      notifySessionReady();
      onConnected();
    } catch (cause) {
      setError(cause);
    } finally {
      setConnecting(false);
    }
  }

  return (
    <div className="page page--session status-view">
      <div className="status-view__card">
        <p className="status-view__eyebrow">CLEW</p>
        <h1 className="page__title">连接 Clew</h1>
        <p className="page__lead">请确认本机 Clew 服务正在运行，然后重新连接。</p>
        <div className="status-view__actions">
          <Button variant="primary" disabled={connecting} onClick={() => void reconnect()}>
            {connecting ? "正在连接……" : "重新连接"}
          </Button>
        </div>
        {error ? <p className="form-error" role="alert">{apiErrorCopy(error).body}</p> : null}
      </div>
    </div>
  );
}
