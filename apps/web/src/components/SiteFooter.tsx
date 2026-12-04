import { useState } from "react";
import { PrivacyNoticeModal } from "./PrivacyNoticeModal";

export const CLEW_GITHUB_URL = "https://github.com/doupier-AI/Clew-AI";
export const MIIT_BEIAN_URL = "https://beian.miit.gov.cn/";
export const MPS_BEIAN_BASE_URL = "https://beian.mps.gov.cn/";

export function buildPsbHref(record: string): string {
  const match = /\d{6,}/.exec(record);
  return match ? `${MPS_BEIAN_BASE_URL}#/query/webSearch?code=${match[0]}` : MPS_BEIAN_BASE_URL;
}

export function GitHubMarkIcon({ size = 14 }: { size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="currentColor"
      aria-hidden="true"
      focusable="false"
      className="site-footer__icon"
    >
      <path
        fillRule="evenodd"
        clipRule="evenodd"
        d="M8 0.5C3.85 0.5 0.5 3.86 0.5 8.02C0.5 11.35 2.65 14.17 5.63 15.17C6 15.24 6.14 15.01 6.14 14.81C6.14 14.63 6.13 14.04 6.13 13.41C4.04 13.86 3.6 12.52 3.6 12.52C3.26 11.65 2.77 11.42 2.77 11.42C2.09 10.96 2.82 10.97 2.82 10.97C3.57 11.02 3.97 11.74 3.97 11.74C4.64 12.89 5.72 12.56 6.16 12.36C6.23 11.88 6.42 11.55 6.64 11.36C4.97 11.17 3.22 10.52 3.22 7.64C3.22 6.82 3.51 6.15 3.99 5.63C3.91 5.44 3.65 4.68 4.06 3.65C4.06 3.65 4.69 3.45 6.13 4.42C6.73 4.25 7.37 4.17 8 4.17C8.63 4.17 9.27 4.25 9.87 4.42C11.31 3.45 11.94 3.65 11.94 3.65C12.35 4.68 12.09 5.44 12.01 5.63C12.49 6.15 12.78 6.82 12.78 7.64C12.78 10.53 11.02 11.17 9.35 11.35C9.62 11.58 9.86 12.04 9.86 12.75C9.86 13.76 9.85 14.57 9.85 14.81C9.85 15.01 9.99 15.25 10.37 15.17C13.35 14.17 15.5 11.35 15.5 8.02C15.5 3.86 12.15 0.5 8 0.5Z"
      />
    </svg>
  );
}

function PsbShieldIcon() {
  return (
    <svg
      width="13"
      height="13"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="square"
      strokeLinejoin="miter"
      aria-hidden="true"
      focusable="false"
      className="site-footer__icon"
    >
      <path d="M8 2L13 4V8.2C13 11.2 10.9 13.4 8 14.3C5.1 13.4 3 11.2 3 8.2V4L8 2Z" />
      <path d="M8 5.4V10.6M5.7 8H10.3" />
    </svg>
  );
}

export interface SiteFooterProps {
  icpNumber?: string;
  psbRecord?: string;
  className?: string;
}

/**
 * 极淡底部居中页脚：仅在首页（StartPage）与关闭访客登录门页渲染。
 * - GitHub 入口与《使用说明与隐私提示》常驻（零外链弹窗）；
 * - ICP 备案号与公安联网备案号仅在服务端环境变量配置时下发渲染（纯内联 SVG，零外链图片，满足严格 CSP）。
 */
export function SiteFooter({ icpNumber, psbRecord, className }: SiteFooterProps) {
  const [privacyOpen, setPrivacyOpen] = useState(false);
  const resolvedIcp = icpNumber?.trim() || undefined;
  const resolvedPsb = psbRecord?.trim() || undefined;

  return (
    <>
      <footer
        className={className ? `site-footer ${className}` : "site-footer"}
        aria-label="站点信息"
      >
        <a
          className="site-footer__link"
          href={CLEW_GITHUB_URL}
          target="_blank"
          rel="noopener noreferrer"
        >
          <GitHubMarkIcon size={13} />
          <span>GitHub</span>
        </a>

        <span className="site-footer__sep" aria-hidden="true">·</span>
        <button
          type="button"
          className="site-footer__link site-footer__btn"
          onClick={() => setPrivacyOpen(true)}
        >
          使用说明与隐私提示
        </button>

        {resolvedIcp ? (
          <>
            <span className="site-footer__sep" aria-hidden="true">·</span>
            <a
              className="site-footer__link"
              href={MIIT_BEIAN_URL}
              target="_blank"
              rel="noopener noreferrer"
            >
              {resolvedIcp}
            </a>
          </>
        ) : null}

        {resolvedPsb ? (
          <>
            <span className="site-footer__sep" aria-hidden="true">·</span>
            <a
              className="site-footer__link"
              href={buildPsbHref(resolvedPsb)}
              target="_blank"
              rel="noopener noreferrer"
            >
              <PsbShieldIcon />
              <span>{resolvedPsb}</span>
            </a>
          </>
        ) : null}
      </footer>

      <PrivacyNoticeModal open={privacyOpen} onClose={() => setPrivacyOpen(false)} />
    </>
  );
}
