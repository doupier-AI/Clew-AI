import { useEffect, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import type { KnowledgeDetail } from "@clew/capture-contracts";
import { useServices } from "../../app/services";
import { apiErrorCopy } from "../../api/errors";
import { Button, IconButton } from "../../components/ui";
import { KnowledgeBody } from "./KnowledgeBody";
import { notifySessionsChanged } from "../navigation/session-events";
import type { KnowledgeAnchor } from "./knowledge-cloud-anchor";
import { useKnowledgeCardAnchor } from "./useKnowledgeCardAnchor";

const SOURCE_LABELS = {
  available: "来源可访问",
  edited: "来源已编辑，不能定位到原版本。",
  trashed: "来源在回收站中，恢复会话后可查看。",
  deleted: "来源已删除，知识总结仍保留。",
};

export function KnowledgeDialog({
  id,
  onClose,
  onForgotten,
  floating = true,
  getAnchor,
}: {
  id: string;
  onClose(): void;
  onForgotten?(): void;
  floating?: boolean;
  getAnchor?(): KnowledgeAnchor | undefined;
}) {
  const { api } = useServices();
  const navigate = useNavigate();
  const dialogRef = useRef<HTMLDivElement>(null);
  const anchor = useKnowledgeCardAnchor(dialogRef, getAnchor);
  const requestKey = useRef(crypto.randomUUID());
  const [detail, setDetail] = useState<KnowledgeDetail>();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [position, setPosition] = useState<{ left: number; top: number }>();
  const drag = useRef<{ x: number; y: number; left: number; top: number }>(undefined);

  function moveTo(left: number, top: number) {
    if (getAnchor) {
      anchor.moveTo(left, top);
      return;
    }
    const card = dialogRef.current;
    if (!card) return;
    const rect = card.getBoundingClientRect();
    setPosition({
      left: Math.max(0, Math.min(window.innerWidth - rect.width, left)),
      top: Math.max(0, Math.min(window.innerHeight - rect.height, top)),
    });
  }

  useEffect(() => {
    let stale = false;
    void api.getMemoryKnowledge(id).then(
      (value) => {
        if (!stale) setDetail(value);
      },
      (reason) => {
        if (!stale) setError(apiErrorCopy(reason).body);
      },
    );
    return () => {
      stale = true;
    };
  }, [api, id]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !event.defaultPrevented) {
        event.preventDefault();
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [onClose]);

  async function act(action: () => Promise<void>) {
    setBusy(true);
    setError("");
    try {
      await action();
    } catch (reason) {
      setError(apiErrorCopy(reason).body);
    } finally {
      setBusy(false);
    }
  }

  const card = (
    <div
      ref={dialogRef}
      role="dialog"
      aria-modal={floating ? undefined : "true"}
      aria-labelledby="knowledge-title"
      tabIndex={-1}
      className={`memory-dialog${floating ? " memory-dialog--floating" : " memory-dialog--modal"}${getAnchor ? " memory-dialog--anchored" : ""}`}
      style={position ? { left: position.left, top: position.top, right: "auto", bottom: "auto" } : undefined}
    >
      <header
        className="memory-dialog__header"
        onPointerDown={(event) => {
          if (!floating || event.button !== 0 || (event.target as HTMLElement).closest("button:not(.memory-dialog__drag-handle)")) {
            return;
          }
          event.preventDefault();
          const cardEl = dialogRef.current;
          if (!cardEl) return;
          const rect = cardEl.getBoundingClientRect();
          drag.current = { x: event.clientX, y: event.clientY, left: rect.left, top: rect.top };
          event.currentTarget.setPointerCapture(event.pointerId);
        }}
        onPointerMove={(event) => {
          if (!drag.current) return;
          moveTo(drag.current.left + event.clientX - drag.current.x, drag.current.top + event.clientY - drag.current.y);
        }}
        onPointerUp={() => {
          drag.current = undefined;
        }}
        onPointerCancel={() => {
          drag.current = undefined;
        }}
      >
        <div className="memory-dialog__title-wrap">
          {floating ? (
            <button
              type="button"
              className="memory-dialog__drag-handle"
              aria-label="移动知识窗口"
              title="拖动窗口，也可聚焦后使用方向键移动"
              onKeyDown={(event) => {
                const delta = { ArrowLeft: [-16, 0], ArrowRight: [16, 0], ArrowUp: [0, -16], ArrowDown: [0, 16] }[event.key];
                if (!delta || !dialogRef.current) return;
                event.preventDefault();
                const rect = dialogRef.current.getBoundingClientRect();
                moveTo(rect.left + delta[0]!, rect.top + delta[1]!);
              }}
            >
              <span aria-hidden="true">⠿</span> 拖动窗口
            </button>
          ) : null}
          <h2 id="knowledge-title" className="memory-dialog__title">
            {detail?.knowledge.title ?? "知识详情"}
          </h2>
        </div>
        <IconButton icon="close" size="sm" aria-label="关闭知识详情" onClick={onClose} />
      </header>

      {error ? (
        <p className="memory-dialog__error" role="alert">
          {error}
        </p>
      ) : null}
      {!detail && !error ? (
        <p className="memory-dialog__status" role="status">
          正在读取知识…
        </p>
      ) : null}
      {detail ? (
        <>
          <div className="memory-dialog__body">
            <p className="memory-source-state">已保存知识</p>
            <KnowledgeBody key={`${detail.knowledge.id}:${detail.knowledge.version}`} knowledge={detail.knowledge} />
            <p className="memory-source-state">
              {SOURCE_LABELS[detail.sourceStatus]} · {new Date(detail.knowledge.createdAt).toLocaleDateString()}
            </p>
          </div>
          <footer className="memory-dialog__footer">
            <Button
              variant="ghost"
              size="sm"
              className="memory-dialog__return-btn"
              disabled={busy || detail.sourceStatus !== "available"}
              onClick={() =>
                void act(async () => {
                  const fresh = await api.getMemoryKnowledge(id);
                  setDetail(fresh);
                  if (fresh.sourceStatus !== "available") return;
                  const source = fresh.knowledge.source;
                  const params = new URLSearchParams({
                    sourceMessage: source.assistantMessageId,
                    sourceVersion: source.assistantVersion,
                    sourceUser: source.userMessageId,
                    sourceUserVersion: source.userVersion,
                    sourceUserUpdated: source.userUpdatedAt,
                    sourceAssistantUpdated: source.assistantUpdatedAt,
                  });
                  onClose();
                  navigate(`/nodes/${source.nodeId}?${params}`);
                })
              }
            >
              返回来源轮次 <span aria-hidden="true">↗</span>
            </Button>
            <Button
              variant="primary"
              size="sm"
              disabled={busy}
              onClick={() =>
                void act(async () => {
                  const session = await api.createMemoryConversation(id, requestKey.current);
                  notifySessionsChanged();
                  onClose();
                  navigate(`/nodes/${session.id}`);
                })
              }
            >
              发起对话
            </Button>
            <Button
              variant="ghost"
              size="sm"
              disabled={busy}
              onClick={() =>
                void act(async () => {
                  await api.forgetMemoryKnowledge(id);
                  onForgotten?.();
                  onClose();
                })
              }
            >
              忘记该知识
            </Button>
          </footer>
        </>
      ) : null}
    </div>
  );

  return (
    <>
      {getAnchor ? (
        <svg className="memory-dialog__connector" aria-hidden="true">
          <path ref={anchor.connector} />
        </svg>
      ) : null}
      {floating ? (
        card
      ) : (
        <div
          className="clew-ui-dialog-scrim"
          role="presentation"
          onMouseDown={(event) => {
            if (event.target === event.currentTarget) onClose();
          }}
        >
          {card}
        </div>
      )}
    </>
  );
}
