export type IconName =
  | "alert"
  | "archive"
  | "arrow-left"
  | "bar-chart"
  | "bookmark"
  | "check"
  | "chevron-down"
  | "close"
  | "copy"
  | "cpu"
  | "dock-left"
  | "dock-right"
  | "download"
  | "edit"
  | "expand"
  | "external-link"
  | "eye"
  | "eye-off"
  | "file-text"
  | "filter"
  | "fork"
  | "globe"
  | "image"
  | "info"
  | "key"
  | "layers"
  | "lightbulb"
  | "list"
  | "map-graph"
  | "more-horizontal"
  | "paperclip"
  | "pause"
  | "play"
  | "plus"
  | "quote"
  | "receipt"
  | "refresh"
  | "restore"
  | "search"
  | "seed"
  | "server"
  | "shield"
  | "shrink"
  | "sliders"
  | "sparkles"
  | "sprout"
  | "translate"
  | "trash"
  | "user"
  | "users";

export interface IconProps {
  name: IconName;
  size?: number;
  className?: string;
}

/**
 * 全站统一 1.6px 线性图标集（方头斜接，与侧栏与阅读器保持完全一致）。
 */
export function Icon({ name, size = 16, className }: IconProps) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.6"
      strokeLinecap="square"
      strokeLinejoin="miter"
      className={className ? `clew-icon ${className}` : "clew-icon"}
      aria-hidden="true"
      focusable="false"
    >
      {renderPaths(name)}
    </svg>
  );
}

function renderPaths(name: IconName) {
  switch (name) {
    case "close":
      return <path d="M3.5 3.5L12.5 12.5M12.5 3.5L3.5 12.5" />;
    case "chevron-down":
      return <path d="M4 6L8 10L12 6" strokeLinecap="round" strokeLinejoin="round" />;
    case "copy":
      return (
        <>
          <rect x="5.5" y="5.5" width="7.5" height="8" rx="1" />
          <path d="M10.5 5.5V3.5A1 1 0 0 0 9.5 2.5H3.5A1 1 0 0 0 2.5 3.5V9.5A1 1 0 0 0 3.5 10.5H5.5" />
        </>
      );
    case "dock-left":
      return (
        <>
          <rect x="2.2" y="2.5" width="11.6" height="11" rx="1" />
          <path d="M6.5 2.5V13.5" />
        </>
      );
    case "dock-right":
      return (
        <>
          <rect x="2.2" y="2.5" width="11.6" height="11" rx="1" />
          <path d="M9.5 2.5V13.5" />
        </>
      );
    case "download":
      return (
        <>
          <path d="M8 2.5V10.4M4.8 7.4L8 10.6L11.2 7.4" />
          <path d="M2.8 13.2H13.2" />
        </>
      );
    case "pause":
      return <path d="M5.2 3.2V12.8M10.8 3.2V12.8" />;
    case "play":
      return <path d="M4.6 3.1L12.8 8L4.6 12.9V3.1Z" strokeLinejoin="round" />;
    case "expand":
      return <path d="M9.5 2.5H13.5V6.5M13.5 2.5L9.3 6.7M6.5 13.5H2.5V9.5M2.5 13.5L6.7 9.3" />;
    case "shrink":
      return <path d="M9.8 2.2V6.2H13.8M13.8 2.2L9.8 6.2M6.2 13.8V9.8H2.2M2.2 13.8L6.2 9.8" />;
    case "fork":
      return (
        <g strokeLinecap="round" strokeLinejoin="round">
          <circle cx="4.5" cy="3.5" r="1.5" />
          <circle cx="4.5" cy="12.5" r="1.5" />
          <circle cx="11.5" cy="6.5" r="1.5" />
          <path d="M4.5 5V11" />
          <path d="M4.5 8.5C4.5 7 5.7 6.5 7.3 6.5H10" />
        </g>
      );
    case "lightbulb":
      return (
        <g strokeLinecap="round" strokeLinejoin="round">
          <path d="M8 1.8A4.2 4.2 0 0 1 10.75 9.16C10.25 9.61 10 10.08 10 10.6V11H6V10.6C6 10.08 5.75 9.61 5.25 9.16A4.2 4.2 0 0 1 8 1.8Z" />
          <path d="M6.4 12.8H9.6M6.9 14.3H9.1" />
        </g>
      );
    case "paperclip":
      return (
        <path
          strokeLinecap="round"
          strokeLinejoin="round"
          d="M11.8 6.4L7.2 11A2.3 2.3 0 0 1 3.95 7.75L8.95 2.75A3.55 3.55 0 0 1 13.97 7.77L8.97 12.77A4.8 4.8 0 0 1 2.19 5.99L6.8 1.9"
        />
      );
    case "seed":
      return (
        <g strokeLinecap="round" strokeLinejoin="round">
          <path d="M8 2.2C10.9 5.2 12 7.6 12 9.8A4 4 0 0 1 4 9.8C4 7.6 5.1 5.2 8 2.2Z" />
          <path d="M8 6.5V11.1" />
        </g>
      );
    case "sprout":
      return (
        <g strokeLinecap="round" strokeLinejoin="round">
          <path d="M8 13.5V6.8" />
          <path d="M8 8.2C5 8.2 3.2 6.5 3.2 4C5.8 4 8 5.5 8 8.2Z" />
          <path d="M8 7C8 4.4 10.1 2.9 12.8 2.9C12.8 5.4 11 7 8 7Z" />
          <path d="M5.2 13.5H10.8" />
        </g>
      );
    case "translate":
      return (
        <g strokeLinecap="round" strokeLinejoin="round">
          <path d="M2.5 4.2H9.1M5.8 2.5V4.2M7.8 4.2C7.3 6.8 5.8 8.8 3.5 10M4.3 6.2C5.1 7.5 6.2 8.6 7.6 9.4" />
          <path d="M8.8 13.5L11.2 7.3L13.6 13.5M9.5 11.6H12.9" />
        </g>
      );
    case "check":
      return <path d="M3 8.4L6.4 11.8L13 4.6" />;
    case "search":
      return (
        <>
          <circle cx="7" cy="7" r="4.5" />
          <path d="M10.5 10.5L13.5 13.5" />
        </>
      );
    case "file-text":
      return (
        <>
          <path d="M4 2.2H9.6L12.5 5.1V13.8H4V2.2Z" />
          <path d="M9.5 2.2V5.2H12.5" />
          <path d="M6.2 8.2H10.3M6.2 10.8H9.2" />
        </>
      );
    case "filter":
      return <path d="M2.5 4H13.5M4.5 8H11.5M6.5 12H9.5" />;
    case "sliders":
      return (
        <>
          <path d="M2.5 4H13.5M2.5 8H13.5M2.5 12H13.5" />
          <circle cx="6" cy="4" r="1.4" fill="var(--surface, #ffffff)" />
          <circle cx="10.5" cy="8" r="1.4" fill="var(--surface, #ffffff)" />
          <circle cx="7.5" cy="12" r="1.4" fill="var(--surface, #ffffff)" />
        </>
      );
    case "trash":
      return (
        <>
          <path d="M2.8 4.2H13.2M6 2.5H10" />
          <path d="M4.2 4.2L4.8 13.5H11.2L11.8 4.2" />
          <path d="M6.8 6.8V11M9.2 6.8V11" />
        </>
      );
    case "restore":
      return (
        <>
          <path d="M3.2 7.8A4.8 4.8 0 1 1 4.6 11.4" />
          <path d="M3 4.2V7.8H6.6" />
        </>
      );
    case "archive":
      return (
        <>
          <path d="M2.5 3.5H13.5V6H2.5V3.5Z" />
          <path d="M3.5 6V13H12.5V6" />
          <path d="M6.5 8.8H9.5" />
        </>
      );
    case "external-link":
      return <path d="M9.2 3H13V6.8M13 3L7 9M6.2 3.5H3V13H12.5V9.8" />;
    case "plus":
      return <path d="M8 3V13M3 8H13" />;
    case "quote":
      return (
        <g strokeLinecap="round" strokeLinejoin="round">
          <path d="M2.5 3.5H13.5V10.8H7.2L4.2 13.4V10.8H2.5V3.5Z" />
          <path d="M5.5 6.4H10.5M5.5 8.6H8.6" />
        </g>
      );
    case "more-horizontal":
      return (
        <>
          <circle cx="3.5" cy="8" r="1" fill="currentColor" stroke="none" />
          <circle cx="8" cy="8" r="1" fill="currentColor" stroke="none" />
          <circle cx="12.5" cy="8" r="1" fill="currentColor" stroke="none" />
        </>
      );
    case "refresh":
      return (
        <>
          <path d="M12.8 7.6A4.8 4.8 0 1 1 11.4 4.4" />
          <path d="M12.8 2.8V5.8H9.8" />
        </>
      );
    case "alert":
      return (
        <>
          <circle cx="8" cy="8" r="5.8" />
          <path d="M8 5V8.4M8 10.9V11.2" />
        </>
      );
    case "info":
      return (
        <>
          <circle cx="8" cy="8" r="5.8" />
          <path d="M8 7.4V11M8 5V5.3" />
        </>
      );
    case "edit":
      return <path d="M10.8 2.8L13.2 5.2L6.2 12.2L3.2 12.8L3.8 9.8L10.8 2.8Z" />;
    case "eye":
      return (
        <>
          <path d="M1.8 8C3.2 5.2 5.4 4 8 4C10.6 4 12.8 5.2 14.2 8C12.8 10.8 10.6 12 8 12C5.4 12 3.2 10.8 1.8 8Z" />
          <circle cx="8" cy="8" r="1.8" />
        </>
      );
    case "eye-off":
      return (
        <>
          <path d="M2.5 2.5L13.5 13.5" />
          <path d="M6.4 4.3C6.9 4.1 7.4 4 8 4C10.6 4 12.8 5.2 14.2 8C13.6 9.2 12.8 10.1 11.9 10.7" />
          <path d="M9.6 11.7C9.1 11.9 8.6 12 8 12C5.4 12 3.2 10.8 1.8 8C2.4 6.8 3.2 5.9 4.1 5.3" />
        </>
      );
    case "arrow-left":
      return <path d="M13 8H3.5M7.2 4.2L3.4 8L7.2 11.8" />;
    case "bookmark":
      return <path d="M4 2.5H12V13.5L8 10.7L4 13.5V2.5Z" />;
    case "sparkles":
      return <path d="M8 2.2L9.3 6.7L13.8 8L9.3 9.3L8 13.8L6.7 9.3L2.2 8L6.7 6.7L8 2.2Z" />;
    case "globe":
      return (
        <>
          <circle cx="8" cy="8" r="5.6" />
          <path d="M2.6 8H13.4M8 2.4C9.7 4 10.5 5.9 10.5 8C10.5 10.1 9.7 12 8 13.6C6.3 12 5.5 10.1 5.5 8C5.5 5.9 6.3 4 8 2.4Z" />
        </>
      );
    case "cpu":
      return (
        <>
          <rect x="4.5" y="4.5" width="7" height="7" />
          <path d="M6.2 2V4.2M9.8 2V4.2M6.2 11.8V14M9.8 11.8V14M2 6.2H4.2M2 9.8H4.2M11.8 6.2H14M11.8 9.8H14" />
        </>
      );
    case "user":
      return (
        <>
          <circle cx="8" cy="5.2" r="2.5" />
          <path d="M3 13.2C3.5 10.8 5.4 9.6 8 9.6C10.6 9.6 12.5 10.8 13 13.2" />
        </>
      );
    case "shield":
      return <path d="M8 2.2L12.8 4V7.8C12.8 10.7 10.8 12.6 8 13.8C5.2 12.6 3.2 10.7 3.2 7.8V4L8 2.2Z" />;
    case "key":
      return (
        <>
          <circle cx="5.5" cy="8.5" r="2.7" />
          <path d="M8.2 8.5H13.8M11.4 8.5V10.6M13.4 8.5V10.2" />
        </>
      );
    case "layers":
      return <path d="M8 2.8L13.5 5.8L8 8.8L2.5 5.8L8 2.8ZM2.5 8.8L8 11.8L13.5 8.8" />;
    case "list":
      return (
        <>
          <path d="M5.5 4H13.5M5.5 8H13.5M5.5 12H13.5" />
          <circle cx="2.8" cy="4" r="0.8" fill="currentColor" stroke="none" />
          <circle cx="2.8" cy="8" r="0.8" fill="currentColor" stroke="none" />
          <circle cx="2.8" cy="12" r="0.8" fill="currentColor" stroke="none" />
        </>
      );
    case "map-graph":
      return (
        <>
          <circle cx="4" cy="4" r="2" />
          <circle cx="12" cy="5" r="2" />
          <circle cx="7.5" cy="12" r="2" />
          <path d="M5.8 4.6L10 4.9M5 5.8L6.6 10.2M11 6.7L8.6 10.3" />
        </>
      );
    case "image":
      return (
        <>
          <rect x="2.2" y="3" width="11.6" height="10" />
          <circle cx="5.6" cy="6.2" r="1.1" fill="currentColor" stroke="none" />
          <path d="M3.2 11.4L6.4 8.2L8.8 10.6L10.8 8.6L12.8 10.8" />
        </>
      );
    case "bar-chart":
      return (
        <>
          <path d="M2.5 13H13.5" />
          <path d="M4.6 13V8.2M8 13V4.2M11.4 13V6.4" />
        </>
      );
    case "receipt":
      return (
        <>
          <path d="M3.5 2.5H12.5V13.5L10.5 12.2L8 13.5L5.5 12.2L3.5 13.5V2.5Z" />
          <path d="M5.8 5.8H10.2M5.8 8.6H9.2" />
        </>
      );
    case "server":
      return (
        <>
          <rect x="2.5" y="2.8" width="11" height="4.4" />
          <rect x="2.5" y="8.8" width="11" height="4.4" />
          <circle cx="5" cy="5" r="0.8" fill="currentColor" stroke="none" />
          <circle cx="5" cy="11" r="0.8" fill="currentColor" stroke="none" />
        </>
      );
    case "users":
      return (
        <>
          <circle cx="6.2" cy="5.4" r="2.2" />
          <path d="M2.2 13C2.7 10.8 4.2 9.8 6.2 9.8C8.2 9.8 9.7 10.8 10.2 13" />
          <circle cx="11.2" cy="6.2" r="1.7" />
          <path d="M10.8 10.1C12.3 10.2 13.5 11.1 13.9 13" />
        </>
      );
  }
}
