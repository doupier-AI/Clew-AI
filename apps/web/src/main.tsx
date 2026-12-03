import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { BrowserRouter } from "react-router-dom";
import "./styles/fonts.css";
import "./styles/tokens.css";
import "./styles/reset.css";
import "./styles/radial-view-transition.css";
import "./styles/utilities.css";
import "./components/ui/ui.css";
import "./components/AppShell/shell.css";
import "./styles/markdown.css";
import "./styles/viz.css";
import "./styles/selection.css";
import "./components/SourceCard.css";
import { App } from "./app/App";
import { createDefaultServices, ServicesProvider } from "./app/services";
import { initializeThemePreference } from "./features/theme/theme";
import { WebsiteSessionBoundary } from "./features/auth/WebsiteSession";
import "./features/research-session/folder-deck.css";
import "./features/research-session/slice3-workspace.css";
import "./features/imports/reading-surface.css";
import "./features/documents/document-reading.css";
import "./features/documents/document-import.css";
import "./features/navigation/map-fullscreen.css";
import "./features/navigation/research-map-search.css";
import "./features/trash/archive-trash.css";
import "./features/research-session/marks.css";
import "./features/settings/settings-modal.css";
import "./features/settings/personalization.css";
import "./features/guides/feature-guides.css";
import "./features/research-session/answer-process.css";
import "./features/run-records/token-usage.css";
import "./features/selection/citation-cards.css";
import "./features/memory/memory.css";
import "./features/memory/knowledge-cloud.css";
import "./features/memory/brain-orb.css";
import "./features/auth/auth-pages.css";
import "./features/auth/website.css";

const services = createDefaultServices();
initializeThemePreference();
const container = document.getElementById("root");
if (!container) throw new Error("Missing #root element");

createRoot(container).render(
  <StrictMode>
    <ServicesProvider services={services}>
      <BrowserRouter useTransitions={false}>
        <WebsiteSessionBoundary>
          <App />
        </WebsiteSessionBoundary>
      </BrowserRouter>
    </ServicesProvider>
  </StrictMode>,
);
