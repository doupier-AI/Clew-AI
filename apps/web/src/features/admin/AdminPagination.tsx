export interface AdminPaginationProps {
  page: number;
  pageSize: number;
  total: number;
  totalPages?: number;
  busy?: boolean;
  pageSizeOptions?: readonly number[];
  onPageChange: (nextPage: number) => void;
  onPageSizeChange?: (nextPageSize: number) => void;
}

function buildPageNumbers(current: number, totalPages: number): Array<number | "ellipsis"> {
  if (totalPages <= 7) {
    return Array.from({ length: totalPages }, (_, i) => i + 1);
  }
  const pages: Array<number | "ellipsis"> = [1];
  const start = Math.max(2, current - 1);
  const end = Math.min(totalPages - 1, current + 1);
  if (start > 2) pages.push("ellipsis");
  for (let p = start; p <= end; p += 1) pages.push(p);
  if (end < totalPages - 1) pages.push("ellipsis");
  pages.push(totalPages);
  return pages;
}

export function AdminPagination({
  page,
  pageSize,
  total,
  totalPages: propTotalPages,
  busy = false,
  pageSizeOptions = [20, 50, 100],
  onPageChange,
  onPageSizeChange,
}: AdminPaginationProps) {
  const totalPages = Math.max(1, propTotalPages ?? Math.ceil(total / Math.max(1, pageSize)));
  const safePage = Math.min(Math.max(1, page), totalPages);
  const items = buildPageNumbers(safePage, totalPages);

  return (
    <div className="adm-pagination" role="navigation" aria-label="分页导航">
      <div className="adm-pagination__meta">
        <span>
          共 <strong>{total.toLocaleString("zh-CN")}</strong> 条 · 第{" "}
          <strong>{safePage}</strong> / {totalPages} 页
        </span>
        {onPageSizeChange ? (
          <label className="adm-pagination__size">
            <span>每页</span>
            <select
              className="adm-compact-select"
              aria-label="每页显示条数"
              disabled={busy}
              value={pageSize}
              onChange={(event) => onPageSizeChange(Number(event.target.value))}
            >
              {pageSizeOptions.map((opt) => (
                <option key={opt} value={opt}>
                  {opt} 条
                </option>
              ))}
            </select>
          </label>
        ) : null}
      </div>

      <div className="adm-pagination__controls">
        <button
          type="button"
          className="adm-page-btn"
          disabled={busy || safePage <= 1}
          onClick={() => onPageChange(safePage - 1)}
        >
          上一页
        </button>

        {items.map((item, idx) =>
          item === "ellipsis" ? (
            <span key={`e-${idx}`} className="adm-page-ellipsis" aria-hidden="true">
              …
            </span>
          ) : (
            <button
              key={item}
              type="button"
              className={`adm-page-btn${item === safePage ? " is-active" : ""}`}
              aria-current={item === safePage ? "page" : undefined}
              disabled={busy}
              onClick={() => onPageChange(item)}
            >
              {item}
            </button>
          ),
        )}

        <button
          type="button"
          className="adm-page-btn"
          disabled={busy || safePage >= totalPages}
          onClick={() => onPageChange(safePage + 1)}
        >
          下一页
        </button>
      </div>
    </div>
  );
}
