import { useLayoutEffect, useRef } from "react";

export function usePageActive() {
  const active = useRef(false);
  useLayoutEffect(() => {
    active.current = true;
    return () => { active.current = false; };
  }, []);
  return active;
}
