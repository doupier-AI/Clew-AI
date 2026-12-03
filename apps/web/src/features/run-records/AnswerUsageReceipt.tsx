import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { AnswerUsageReceipt as AnswerUsageReceiptData } from "@clew/capture-contracts";
import {
  categoryLabel,
  formatAmountByStatus,
  formatCallStatus,
  formatCompactTokens,
  formatExactTokens,
  formatReceiptSummaryAmount,
  formatSubPurpose,
} from "./token-usage-format";

interface PopoverCoords {
  top: number;
  left: number;
  width: number;
}

export function AnswerUsageReceipt({ receipt }: { receipt: AnswerUsageReceiptData }) {
  const [open, setOpen] = useState(false);
  const [pinned, setPinned] = useState(false);
  const [coords, setCoords] = useState<PopoverCoords | null>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const popoverRef = useRef<HTMLDivElement>(null);
  const closeTimerRef = useRef<number | null>(null);
  const popoverId = useId();

  const cancelScheduledClose = () => {
    if (closeTimerRef.current !== null) {
      window.clearTimeout(closeTimerRef.current);
      closeTimerRef.current = null;
    }
  };

  const scheduleClose = () => {
    if (pinned) return;
    cancelScheduledClose();
    closeTimerRef.current = window.setTimeout(() => {
      setOpen(false);
      closeTimerRef.current = null;
    }, 140);
  };

  useEffect(() => () => cancelScheduledClose(), []);

  useLayoutEffect(() => {
    if (!open || !triggerRef.current) return;
    const updatePosition = () => {
      const anchor = triggerRef.current;
      if (!anchor) return;
      const rect = anchor.getBoundingClientRect();
      const viewportW = window.innerWidth;
      const viewportH = window.innerHeight;
      const margin = 12;
      const width = Math.min(360, Math.max(240, viewportW - margin * 2));
      const estimatedH = popoverRef.current?.offsetHeight || Math.min(340, 120 + receipt.calls.length * 38);
      const preferredLeft = Math.min(
        Math.max(margin, rect.right - width),
        Math.max(margin, viewportW - width - margin),
      );
      const spaceBelow = viewportH - rect.bottom - margin;
      const spaceAbove = rect.top - margin;
      const placeAbove = spaceBelow < estimatedH + 8 && spaceAbove > spaceBelow;
      const top = placeAbove
        ? Math.max(margin, rect.top - estimatedH - 8)
        : Math.min(viewportH - estimatedH - margin, rect.bottom + 8);
      setCoords({ top, left: preferredLeft, width });
    };

    updatePosition();
    window.addEventListener("resize", updatePosition);
    window.addEventListener("scroll", updatePosition, true);
    return () => {
      window.removeEventListener("resize", updatePosition);
      window.removeEventListener("scroll", updatePosition, true);
    };
  }, [open, receipt.calls.length]);

  useEffect(() => {
    if (!open) return;
    const handlePointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (!target) return;
      if (triggerRef.current?.contains(target) || popoverRef.current?.contains(target)) return;
      setPinned(false);
      setOpen(false);
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setPinned(false);
        setOpen(false);
      }
    };
    window.addEventListener("pointerdown", handlePointerDown);
    window.addEventListener("keydown", handleKeyDown);
    return () => {
      window.removeEventListener("pointerdown", handlePointerDown);
      window.removeEventListener("keydown", handleKeyDown);
    };
  }, [open]);

  const amountSummary = formatReceiptSummaryAmount(receipt);
  const inlineSummary = `↑ ${formatCompactTokens(receipt.inputTokens)} · ↓ ${formatCompactTokens(receipt.outputTokens)} · ${amountSummary}`;

  return (
    <span
      className="answer-receipt"
      onMouseEnter={() => {
        cancelScheduledClose();
        setOpen(true);
      }}
      onMouseLeave={scheduleClose}
      onMouseDown={(event) => event.stopPropagation()}
    >
      <button
        ref={triggerRef}
        type="button"
        className="answer-receipt__trigger"
        data-testid="answer-usage-receipt"
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-controls={open ? popoverId : undefined}
        title="悬停或点击查看本次回答与后台伴随调用明细"
        onClick={(event) => {
          event.stopPropagation();
          cancelScheduledClose();
          if (open && pinned) {
            setPinned(false);
            setOpen(false);
          } else {
            setPinned(true);
            setOpen(true);
          }
        }}
      >
        {inlineSummary}
      </button>

      {open && typeof document !== "undefined"
        ? createPortal(
          <div
            ref={popoverRef}
            id={popoverId}
            role="dialog"
            aria-label="本次回答调用明细"
            data-testid="answer-usage-receipt-popover"
            className="answer-receipt-popover"
            style={
              coords
                ? { top: `${coords.top}px`, left: `${coords.left}px`, width: `${coords.width}px` }
                : { top: "-9999px", left: "-9999px", width: "340px" }
            }
            onMouseEnter={cancelScheduledClose}
            onMouseLeave={scheduleClose}
            onMouseDown={(event) => event.stopPropagation()}
          >
            <div className="answer-receipt-popover__head">
              <p className="answer-receipt-popover__title">
                本次回答调用明细（{receipt.calls.length} 次）
              </p>
              <span className="answer-receipt-popover__amount">{amountSummary}</span>
            </div>

            <div className="answer-receipt-popover__totals">
              <div className="answer-receipt-popover__metric">
                <span>输入</span>
                <strong>{formatExactTokens(receipt.inputTokens)}</strong>
              </div>
              <div className="answer-receipt-popover__metric">
                <span>缓存命中</span>
                <strong>{formatExactTokens(receipt.cacheHitTokens)}</strong>
              </div>
              {receipt.cacheWriteTokens ? (
                <div className="answer-receipt-popover__metric">
                  <span>缓存写入</span>
                  <strong>{formatExactTokens(receipt.cacheWriteTokens)}</strong>
                </div>
              ) : null}
              <div className="answer-receipt-popover__metric">
                <span>输出</span>
                <strong>{formatExactTokens(receipt.outputTokens)}</strong>
              </div>
              <div className="answer-receipt-popover__metric">
                <span>总计</span>
                <strong>{formatExactTokens(receipt.totalTokens)}</strong>
              </div>
            </div>

            <ul className="answer-receipt-popover__calls">
              {receipt.calls.map((call) => (
                <li key={call.id} className="answer-receipt-popover__call">
                  <div className="answer-receipt-popover__call-main">
                    <span className={`answer-receipt-popover__tag${call.isBackground ? "" : " is-primary"}`}>
                      {call.isBackground ? "后台" : "主调用"}
                    </span>
                    <span className="answer-receipt-popover__purpose">
                      {formatSubPurpose(call.purpose, call.category)}
                    </span>
                    <span className="answer-receipt-popover__model" title={`${categoryLabel(call.category)} · ${call.model} · ${formatCallStatus(call.status)}`}>
                      {call.model}
                    </span>
                  </div>
                  <span className="answer-receipt-popover__call-nums">
                    ↑{formatCompactTokens(call.inputTokens)} · ↓{formatCompactTokens(call.outputTokens)} · {formatAmountByStatus(call)}
                  </span>
                </li>
              ))}
            </ul>

            {receipt.hasUnknownAmount || receipt.hasSubscriptionCalls ? (
              <p className="answer-receipt-popover__foot">
                {receipt.hasSubscriptionCalls ? "订阅通道调用不折算 API 单价；" : ""}
                {receipt.hasUnknownAmount ? "未配置单价或未最终结算的调用保持「金额未知」。" : ""}
              </p>
            ) : null}
          </div>,
          document.body,
        )
        : null}
    </span>
  );
}
