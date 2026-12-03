import { createContext, useContext } from "react";
import type { ReactNode } from "react";
import { createApiClient } from "../api/client";
import type { ApiClient } from "../api/client";
import { connectImportEvents } from "../api/import-events";
import { connectTaskEvents } from "../api/task-events";
import { connectDocumentExplanationEvents, connectTermPreviewEvents } from "../api/term-preview-events";

export interface AppServices {
  api: ApiClient;
  connectTaskEvents: typeof connectTaskEvents;
  connectImportEvents: typeof connectImportEvents;
  connectTermPreviewEvents: typeof connectTermPreviewEvents;
  connectDocumentExplanationEvents?: typeof connectDocumentExplanationEvents;
}

const ServicesContext = createContext<AppServices | null>(null);

export function createDefaultServices(): AppServices {
  return {
    api: createApiClient(),
    connectTaskEvents,
    connectImportEvents,
    connectTermPreviewEvents,
    connectDocumentExplanationEvents,
  };
}

export function ServicesProvider({ services, children }: { services: AppServices; children: ReactNode }) {
  return <ServicesContext.Provider value={services}>{children}</ServicesContext.Provider>;
}

export function useServices(): AppServices {
  const services = useContext(ServicesContext);
  if (!services) throw new Error("useServices must be used within ServicesProvider");
  return services;
}
