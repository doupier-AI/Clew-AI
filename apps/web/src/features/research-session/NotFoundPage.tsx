import { Link } from "react-router-dom";
import { buttonClassName } from "../../components/ui";

export function NotFoundPage() {
  return (
    <div className="page status-view">
      <div className="status-view__card">
        <p className="status-view__eyebrow">404</p>
        <h1 className="page__title">没有找到这个页面</h1>
        <p className="page__lead">链接可能已经过期或输入有误。</p>
        <div className="status-view__actions">
          <Link className={buttonClassName({ variant: "primary" })} to="/">
            返回开始页
          </Link>
        </div>
      </div>
    </div>
  );
}
