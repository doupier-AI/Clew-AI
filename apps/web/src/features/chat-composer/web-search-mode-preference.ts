export type ActiveWebSearchStrategy = "required" | "on_demand";

const STORAGE_KEY = "clew.webSearchActiveMode";

/**
 * User-configured default strategy applied when toggling the single composer web-search button ON.
 * Keeps the composer button icon-only while letting power users pick `required` vs `on_demand` in Settings.
 */
export function loadActiveWebSearchStrategy(): ActiveWebSearchStrategy {
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (raw === "on_demand" || raw === "required") return raw;
  } catch {
    // Ignore storage unavailability in restricted environments.
  }
  return "required";
}

export function saveActiveWebSearchStrategy(strategy: ActiveWebSearchStrategy): void {
  try {
    window.localStorage.setItem(STORAGE_KEY, strategy);
  } catch {
    // Ignore storage write failure.
  }
}
