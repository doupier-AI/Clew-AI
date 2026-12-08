import { useEffect, useRef } from "react";
import { Icon } from "./ui";

export interface PrivacyNoticeModalProps {
  open: boolean;
  onClose: () => void;
}

/**
 * 极简《使用说明与隐私提示》弹窗：
 * - 零外链，遵守全站 CSS 语义令牌与 6 级 z-index（var(--z-modal)）；
 * - 透明说明服务端问答留存、脱敏排查边界、删除/注销清除口径与合规提醒。
 */
export function PrivacyNoticeModal({ open, onClose }: PrivacyNoticeModalProps) {
  const closeButtonRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (!open) return;
    closeButtonRef.current?.focus();
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open, onClose]);

  if (!open) return null;

  return (
    <div
      className="privacy-notice-scrim"
      role="presentation"
      onClick={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div
        className="privacy-notice-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="privacy-notice-title"
      >
        <div className="privacy-notice-dialog__head">
          <h2 id="privacy-notice-title" className="privacy-notice-dialog__title">
            使用说明与隐私提示
          </h2>
          <button
            ref={closeButtonRef}
            type="button"
            className="privacy-notice-dialog__close"
            aria-label="关闭使用说明与隐私提示"
            onClick={onClose}
          >
            <Icon name="close" size={16} />
          </button>
        </div>

        <div className="privacy-notice-dialog__body">
          <section className="privacy-notice-section">
            <h3>1. 对话与运行记录的服务端保存</h3>
            <p>
              为保障服务稳定、定位回答异常、防范免费额度滥用与持续改进阅读交互体验，服务端会在你的独立工作空间中随账号存续保存你的会话与笔记（直至你主动删除或注销账号）；同时在中央轻量审计库中保存脱敏问答缓存（正文默认滚动保留 90 天，超期后自动释放冗余长正文，仅保留简短摘要、调用元数据与统计计数）。
            </p>
            <p>
              个人 API Key 与订阅凭据在服务端采用绑定账号的加密方式存储，永不写入日志、浏览器缓存或诊断导出；审计库不会重复转存你上传的完整原始附件正文。
            </p>
          </section>

          <section className="privacy-notice-section">
            <h3>2. 删除与整号注销口径</h3>
            <p>
              <strong>删除单条会话或节点：</strong>将从你的个人工作空间移除对应内容（进入回收站并在到期或清空后永久删除）；既往用于排障的中央审计库正文缓存默认在 90 天后自动裁剪释放，如需立即彻底清除请执行整号注销。
            </p>
            <p>
              <strong>永久注销账号 / 删除访客数据：</strong>在「设置 → 账号与数据」中确认注销后，服务端会立即停止在途任务，删除你的工作空间数据库、上传附件、搜索索引与个人凭据，并同步清除中央审计库中归属于该账号的全部问答记录（仅保留不含正文的匿名日聚合计数）。灾难恢复备份快照最多保留 7 天，恢复时会自动重放删除日志确保已注销内容不会复活。
            </p>
          </section>

          <section className="privacy-notice-section">
            <h3>3. 敏感信息与合规使用提醒</h3>
            <p>
              请勿在提问、笔记或上传材料中提交身份证号、银行卡号、账号密码、私密密钥、商业机密或其他高敏感个人隐私信息，亦请勿提交或生成任何违反适用法律法规的内容。
            </p>
          </section>
        </div>

        <div className="privacy-notice-dialog__foot">
          <button
            type="button"
            className="clew-ui-btn clew-ui-btn--primary"
            onClick={onClose}
          >
            我知道了
          </button>
        </div>
      </div>
    </div>
  );
}
