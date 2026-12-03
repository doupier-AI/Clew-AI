/** Entry purpose is separate from the object's concept/entity/abbreviation category. */
export type WeakMarkerKind = "concept" | "insight";

/** Default popup explanation mode for weak markers and manual selections. */
export type ExplanationMode = "compact" | "detailed";

export const EXPLANATION_MODES = ["compact", "detailed"] as const;
export const DEFAULT_EXPLANATION_MODE: ExplanationMode = "compact";

export interface WeakMarkerPreferences {
  concept: boolean;
  insight: boolean;
  explanationMode?: ExplanationMode;
}

export const DEFAULT_WEAK_MARKERS: Readonly<Required<WeakMarkerPreferences>> = {
  concept: true,
  insight: false,
  explanationMode: DEFAULT_EXPLANATION_MODE,
};

export function resolveExplanationMode(preferences?: Pick<WeakMarkerPreferences, "explanationMode">): ExplanationMode {
  return preferences?.explanationMode === "detailed" ? "detailed" : "compact";
}

export function parseWeakMarkerPreferences(value: unknown): Required<WeakMarkerPreferences> | undefined {
  if (!value || typeof value !== "object") return undefined;
  const input = value as Record<string, unknown>;
  if (typeof input.concept !== "boolean" || typeof input.insight !== "boolean") return undefined;
  if (input.explanationMode !== undefined && input.explanationMode !== "compact" && input.explanationMode !== "detailed") {
    return undefined;
  }
  return {
    concept: input.concept,
    insight: input.insight,
    explanationMode: input.explanationMode ?? DEFAULT_EXPLANATION_MODE,
  };
}

export function weakMarkerEnabled(marker: { markerKind?: WeakMarkerKind }, preferences: WeakMarkerPreferences): boolean {
  return preferences[marker.markerKind ?? "concept"];
}
