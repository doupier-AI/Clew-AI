import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router-dom";
import { expect, it, vi } from "vitest";
import type { KnowledgeUnit } from "@clew/capture-contracts";
import { createDefaultServices, ServicesProvider } from "../../app/services";
import { BrainOrbDock } from "./BrainOrbDock";
import {
  emitBrainOrbImpact,
  resolveSedimentationMode,
  selectSedimentationSourceElement,
} from "./sediment-bus";

const unit: KnowledgeUnit = {
  id: "k-sed-1",
  title: "有效自由度与谱衰减",
  summary: "惩罚项增大时，有效自由度单调下降。",
  version: "v1",
  status: "active",
  taskId: "task-1",
  promptVersion: "v1",
  createdAt: "2026-11-28T00:00:00Z",
  source: {
    sessionId: "s1",
    nodeId: "n1",
    assistantMessageId: "m-assistant",
    assistantVersion: "av1",
    assistantUpdatedAt: "2026-11-28T00:00:00Z",
    userMessageId: "m-user",
    userVersion: "uv1",
    userUpdatedAt: "2026-11-28T00:00:00Z",
  },
};

function mockRect(el: HTMLElement, rect: Partial<DOMRect>) {
  Object.defineProperty(el, "getBoundingClientRect", {
    configurable: true,
    value: () => ({
      left: 0,
      top: 0,
      right: 600,
      bottom: 40,
      width: 600,
      height: 40,
      x: 0,
      y: 0,
      toJSON: () => ({}),
      ...rect,
    }),
  });
}

it("prefers visible user message over assistant message and falls back when user message is offscreen", () => {
  const container = document.createElement("div");
  container.innerHTML = `
    <article data-message-id="m-user"><div class="direct-message__body">用户解释</div></article>
    <article data-message-id="m-assistant"><div class="direct-message__body">AI 回答</div></article>
  `;
  document.body.append(container);
  mockRect(container, { left: 0, top: 0, right: 800, bottom: 600, width: 800, height: 600 });
  const userBody = container.querySelector<HTMLElement>('[data-message-id="m-user"] .direct-message__body')!;
  const assistantBody = container.querySelector<HTMLElement>('[data-message-id="m-assistant"] .direct-message__body')!;

  mockRect(userBody, { top: 120, bottom: 170, width: 520, height: 50 });
  mockRect(assistantBody, { top: 40, bottom: 100, width: 520, height: 60 });
  expect(selectSedimentationSourceElement(container, "m-user", "m-assistant")).toBe(userBody);

  // When user message is scrolled offscreen below, fall back to visible assistant message
  mockRect(userBody, { top: 700, bottom: 750, width: 520, height: 50 });
  expect(selectSedimentationSourceElement(container, "m-user", "m-assistant")).toBe(assistantBody);
  container.remove();
});

it("resolves sedimentation mode across desktop, offscreen, narrow mobile and reduced motion", () => {
  expect(resolveSedimentationMode({ sourceVisible: true, reducedMotion: false, viewportWidth: 1440 })).toBe("full");
  expect(resolveSedimentationMode({ sourceVisible: false, reducedMotion: false, viewportWidth: 1440 })).toBe("offscreen");
  expect(resolveSedimentationMode({ sourceVisible: true, reducedMotion: true, viewportWidth: 1440 })).toBe("reduced");
  expect(resolveSedimentationMode({ sourceVisible: true, reducedMotion: false, viewportWidth: 390 })).toBe("reduced");
});

it("updates mini orb count and shows clickable dark callout pill when sedimentation arrives", async () => {
  const showProto = {
    value(this: HTMLDialogElement) {
      this.setAttribute("open", "");
    },
    configurable: true,
  };
  Object.defineProperty(HTMLDialogElement.prototype, "showModal", showProto);
  Object.defineProperty(HTMLDialogElement.prototype, "show", showProto);
  const services = createDefaultServices();
  services.api.listMemoryKnowledge = vi.fn(async () => []);
  services.api.getKnowledgeCloud = vi.fn(async () => ({ status: "empty" as const, groups: [], nodes: [], links: [] }));
  services.api.getMemoryKnowledge = vi.fn(async () => ({ knowledge: unit, sourceStatus: "available" as const }));

  render(
    <ServicesProvider services={services}>
      <MemoryRouter>
        <BrainOrbDock />
      </MemoryRouter>
    </ServicesProvider>,
  );

  await waitFor(() => expect(screen.getByText("0")).toBeVisible());

  act(() => {
    emitBrainOrbImpact({
      knowledge: { id: unit.id, title: unit.title, summary: unit.summary, version: unit.version },
      mode: "full",
    });
  });

  expect(await screen.findByText("1")).toBeVisible();
  const calloutButton = await screen.findByRole("button", { name: /有效自由度与谱衰减/ });
  expect(calloutButton).toBeVisible();

  await userEvent.click(calloutButton);
  expect(await screen.findByRole("heading", { name: "有效自由度与谱衰减" })).toBeVisible();
  expect(screen.getByRole("button", { name: "返回来源轮次" })).toBeVisible();
});

it("degrades to count-only update under reduced mode without animated callout pill", async () => {
  const services = createDefaultServices();
  services.api.listMemoryKnowledge = vi.fn(async () => []);
  services.api.getKnowledgeCloud = vi.fn(async () => ({ status: "empty" as const, groups: [], nodes: [], links: [] }));

  render(
    <ServicesProvider services={services}>
      <MemoryRouter>
        <BrainOrbDock />
      </MemoryRouter>
    </ServicesProvider>,
  );

  await waitFor(() => expect(screen.getByText("0")).toBeVisible());

  act(() => {
    emitBrainOrbImpact({
      knowledge: { id: "k-reduced", title: "隐藏标题", summary: "摘要", version: "v1" },
      mode: "reduced",
    });
  });

  expect(await screen.findByText("1")).toBeVisible();
  expect(screen.queryByRole("button", { name: /隐藏标题/ })).toBeNull();
});
