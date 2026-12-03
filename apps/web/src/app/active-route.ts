import { createContext, useContext } from "react";
import { useLocation } from "react-router-dom";

export const ActivePathnameContext = createContext<string | undefined>(undefined);

/**
 * 返回真实顶层路由 pathname：当设置弹窗通过 `<Routes location={backgroundLocation}>`
 * 保持来源页挂载时，背景壳层内的侧栏高亮与引导弹窗仍能准确识别当前位于 `/settings/*`。
 */
export function useActivePathname(): string {
  const active = useContext(ActivePathnameContext);
  const location = useLocation();
  return active ?? location.pathname;
}
