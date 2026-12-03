export interface VisualizationPreferences {
  enabled: boolean;
}

export const DEFAULT_VISUALIZATION_PREFERENCES: Readonly<VisualizationPreferences> = Object.freeze({
  enabled: false,
});

export function parseVisualizationPreferences(value: unknown): VisualizationPreferences | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const input = value as Record<string, unknown>;
  const keys = Object.keys(input).filter((key) => input[key] !== undefined);
  if (keys.length !== 1 || keys[0] !== "enabled" || typeof input.enabled !== "boolean") {
    return undefined;
  }
  return { enabled: input.enabled };
}
