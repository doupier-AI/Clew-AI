import { useCallback, useEffect, useState } from "react";
import {
  createDefaultPersonalization,
  parsePersonalizationPreferences,
  type PersonalizationPreferences,
  type PersonalizationSettings,
} from "@clew/capture-contracts";
import { useServices } from "../../app/services";
import { SESSION_READY_EVENT } from "../auth/session-event";

export const PERSONALIZATION_CHANGED_EVENT = "clew:personalization-changed";

function normalizeSettings(raw: PersonalizationSettings): PersonalizationSettings {
  return {
    preferences: parsePersonalizationPreferences(raw.preferences) ?? createDefaultPersonalization(),
    onboardingCompleted: Boolean(raw.onboardingCompleted),
  };
}

function notifyPersonalizationChanged(settings: PersonalizationSettings): void {
  if (typeof window === "undefined") return;
  window.dispatchEvent(new CustomEvent<PersonalizationSettings>(PERSONALIZATION_CHANGED_EVENT, { detail: settings }));
}

export function usePersonalizationSettings() {
  const { api } = useServices();
  const [settings, setSettings] = useState<PersonalizationSettings>();
  const [draft, setDraft] = useState<PersonalizationPreferences>();
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string>();
  const [saved, setSaved] = useState(false);

  const load = useCallback(async () => {
    if (typeof api.getPersonalizationSettings !== "function") return;
    setError(undefined);
    try {
      const result = normalizeSettings(await api.getPersonalizationSettings());
      setSettings(result);
      setDraft(structuredClone(result.preferences));
    } catch {
      setError("读取个性化设置失败，请重试。");
    }
  }, [api]);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    if (typeof window === "undefined") return;
    const onChanged = (event: Event) => {
      const detail = (event as CustomEvent<PersonalizationSettings>).detail;
      if (!detail) return;
      const normalized = normalizeSettings(detail);
      setSettings(normalized);
      setDraft(structuredClone(normalized.preferences));
    };
    const onSessionReady = () => {
      void load();
    };
    window.addEventListener(PERSONALIZATION_CHANGED_EVENT, onChanged);
    window.addEventListener(SESSION_READY_EVENT, onSessionReady);
    return () => {
      window.removeEventListener(PERSONALIZATION_CHANGED_EVENT, onChanged);
      window.removeEventListener(SESSION_READY_EVENT, onSessionReady);
    };
  }, [load]);

  const save = async (skip = false) => {
    if (!draft || saving) return;
    setSaving(true);
    setError(undefined);
    setSaved(false);
    try {
      const raw = skip
        ? await api.completePersonalizationOnboarding()
        : await api.updatePersonalizationSettings(draft);
      const result = normalizeSettings(raw);
      setSettings(result);
      setDraft(structuredClone(result.preferences));
      setSaved(true);
      notifyPersonalizationChanged(result);
    } catch {
      setError("保存失败，请重试；当前填写内容已保留。");
    } finally {
      setSaving(false);
    }
  };

  const change = useCallback((patch: Partial<PersonalizationPreferences>) => {
    setDraft((current) => (current ? { ...current, ...patch } : current));
    setSaved(false);
  }, []);

  const updateDraft = useCallback(
    (updater: (current: PersonalizationPreferences) => PersonalizationPreferences) => {
      setDraft((current) => (current ? updater(current) : current));
      setSaved(false);
    },
    [],
  );

  return { settings, draft, saving, error, saved, load, save, change, updateDraft };
}
