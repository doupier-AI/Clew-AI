export const FEATURE_GUIDE_IDS = [
  "brain_cloud",
  "weak_marks",
  "parallel_fork",
  "document_reading",
  "research_map",
  "interactive_viz",
] as const;

export type FeatureGuideId = (typeof FEATURE_GUIDE_IDS)[number];

export interface FeatureGuideState {
  seen: Partial<Record<FeatureGuideId, string>>;
  dismissedAll: boolean;
}

export type FeatureGuideUpdateInput =
  | { dismissedAll: boolean }
  | { reset: true };

export const DEFAULT_FEATURE_GUIDE_STATE: Readonly<FeatureGuideState> = Object.freeze({
  seen: Object.freeze({}),
  dismissedAll: false,
});

const FEATURE_GUIDE_ID_SET: ReadonlySet<string> = new Set<string>(FEATURE_GUIDE_IDS);
const ISO_TIMESTAMP_PATTERN = /^(\d{4})-(\d{2})-(\d{2})T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;

export function createDefaultFeatureGuideState(): FeatureGuideState {
  return {
    seen: {},
    dismissedAll: false,
  };
}

export function isFeatureGuideId(value: unknown): value is FeatureGuideId {
  return typeof value === "string" && FEATURE_GUIDE_ID_SET.has(value);
}

function isValidIsoTimestamp(value: string): boolean {
  const match = ISO_TIMESTAMP_PATTERN.exec(value);
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (month < 1 || month > 12) return false;
  const leapYear = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const daysInMonth = [31, leapYear ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1] ?? 0;
  return day >= 1 && day <= daysInMonth && !Number.isNaN(Date.parse(value));
}

export function parseFeatureGuideState(value: unknown): FeatureGuideState | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const input = value as Record<string, unknown>;
  if (typeof input.dismissedAll !== "boolean") return undefined;
  if (!input.seen || typeof input.seen !== "object" || Array.isArray(input.seen)) return undefined;
  const rawSeen = input.seen as Record<string, unknown>;

  for (const [key, timestamp] of Object.entries(rawSeen)) {
    if (timestamp === undefined) continue;
    if (!isFeatureGuideId(key)) return undefined;
    if (typeof timestamp !== "string") return undefined;
    const trimmed = timestamp.trim();
    if (!isValidIsoTimestamp(trimmed)) return undefined;
  }

  const seen: Partial<Record<FeatureGuideId, string>> = {};
  for (const id of FEATURE_GUIDE_IDS) {
    if (!Object.hasOwn(rawSeen, id)) continue;
    const timestamp = rawSeen[id];
    if (typeof timestamp === "string") {
      seen[id] = timestamp.trim();
    }
  }

  return {
    seen,
    dismissedAll: input.dismissedAll,
  };
}

export function parseFeatureGuideUpdateInput(value: unknown): FeatureGuideUpdateInput | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const entries = Object.entries(value as Record<string, unknown>).filter(([, fieldValue]) => fieldValue !== undefined);
  if (entries.length !== 1) return undefined;
  const [[key, fieldValue]] = entries;
  if (key === "dismissedAll" && typeof fieldValue === "boolean") {
    return { dismissedAll: fieldValue };
  }
  if (key === "reset" && fieldValue === true) {
    return { reset: true };
  }
  return undefined;
}
