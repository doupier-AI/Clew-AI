import { Component, type ErrorInfo, type ReactNode } from "react";

export interface ErrorBoundaryProps {
  children: ReactNode;
  variant?: "page" | "modal" | "block";
  resetKey?: string | number;
  title?: string;
}

interface ErrorBoundaryState {
  hasError: boolean;
  errorMessage: string;
}

/**
 * 生产级 React 错误边界：防止单块可视化/图表或局部视图抛错击穿整页造成白屏。
 */
export class ErrorBoundary extends Component<ErrorBoundaryProps, ErrorBoundaryState> {
  state: ErrorBoundaryState = { hasError: false, errorMessage: "" };

  static getDerivedStateFromError(error: unknown): ErrorBoundaryState {
    return {
      hasError: true,
      errorMessage: error instanceof Error && error.message ? error.message : "渲染过程中发生未知异常。",
    };
  }

  componentDidCatch(_error: unknown, _info: ErrorInfo): void {
    // 仅隔离局部错误，不向控制台泄露用户正文或敏感状态。
  }

  componentDidUpdate(prevProps: ErrorBoundaryProps): void {
    if (this.state.hasError && prevProps.resetKey !== this.props.resetKey) {
      this.setState({ hasError: false, errorMessage: "" });
    }
  }

  private readonly handleRetry = () => {
    this.setState({ hasError: false, errorMessage: "" });
  };

  render(): ReactNode {
    if (!this.state.hasError) return this.props.children;
    const variant = this.props.variant ?? "page";
    const title = this.props.title ?? (
      variant === "block"
        ? "此图表或可视化区块渲染异常"
        : variant === "modal"
          ? "弹窗内容渲染异常"
          : "页面渲染出现异常"
    );

    if (variant === "block") {
      return (
        <div
          className="viz-error-fallback"
          role="alert"
          style={{
            padding: "12px 14px",
            borderRadius: "10px",
            border: "1px solid var(--line-strong)",
            background: "var(--surface)",
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            gap: "12px",
            flexWrap: "wrap",
          }}
        >
          <div>
            <div style={{ fontWeight: 600, fontSize: "13px", color: "var(--ink)" }}>{title}</div>
            <div style={{ fontSize: "12px", color: "var(--muted)", marginTop: "2px" }}>
              已隔离此区块，其余对话与阅读内容不受影响。
            </div>
          </div>
          <button type="button" className="clew-ui-btn clew-ui-btn--secondary" onClick={this.handleRetry}>
            重试渲染
          </button>
        </div>
      );
    }

    return (
      <div
        role="alert"
        style={{
          padding: variant === "modal" ? "32px 24px" : "64px 24px",
          maxWidth: "520px",
          margin: "0 auto",
          textAlign: "center",
          display: "flex",
          flexDirection: "column",
          alignItems: "center",
          gap: "14px",
        }}
      >
        <h2 style={{ margin: 0, fontSize: "18px", color: "var(--ink)" }}>{title}</h2>
        <p style={{ margin: 0, fontSize: "13.5px", color: "var(--muted)", lineHeight: 1.6 }}>
          界面遇到意外状态，你的对话与本地数据均已安全保存。可以尝试恢复视图或刷新页面。
        </p>
        <div style={{ display: "flex", gap: "10px", flexWrap: "wrap", justifyContent: "center" }}>
          <button type="button" className="clew-ui-btn clew-ui-btn--primary" onClick={this.handleRetry}>
            重试恢复
          </button>
          <button
            type="button"
            className="clew-ui-btn clew-ui-btn--secondary"
            onClick={() => window.location.reload()}
          >
            刷新页面
          </button>
        </div>
      </div>
    );
  }
}
