import { createElement } from "react";
import { render } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { deriveMessageBlocks } from "@clew/capture-contracts";
import { MarkdownContent } from "../../components/MarkdownContent";
import { messageRenderChunks } from "./message-render-chunks";

let activeCanvasSpy: ReturnType<typeof vi.spyOn> | undefined;

function mockCanvas2D() {
  const ctx = {
    save: vi.fn(),
    restore: vi.fn(),
    setTransform: vi.fn(),
    fillRect: vi.fn(),
    strokeRect: vi.fn(),
    beginPath: vi.fn(),
    closePath: vi.fn(),
    moveTo: vi.fn(),
    lineTo: vi.fn(),
    arc: vi.fn(),
    rect: vi.fn(),
    clip: vi.fn(),
    stroke: vi.fn(),
    fill: vi.fn(),
    setLineDash: vi.fn(),
    strokeText: vi.fn(),
    fillText: vi.fn(),
    measureText: vi.fn(() => ({ width: 40 })),
  } as unknown as CanvasRenderingContext2D;
  return vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation(
    (() => ctx) as unknown as typeof HTMLCanvasElement.prototype.getContext,
  );
}

afterEach(() => {
  activeCanvasSpy?.mockRestore();
  activeCanvasSpy = undefined;
});

function renderChunks(content: string) {
  const blocks = deriveMessageBlocks(content);
  const chunks = messageRenderChunks(content, blocks);
  const view = render(
    createElement(
      "div",
      null,
      ...chunks.map((chunk, index) =>
        createElement(MarkdownContent, {
          key: index,
          text: chunk.kind === "block" ? chunk.block.text : chunk.text,
        }),
      ),
    ),
  );
  return { blocks, chunks, ...view };
}

describe("messageRenderChunks cross-block aggregation", () => {
  it("groups <div>-wrapped ```viz blocks containing internal blank lines into one fence chunk and renders space2d", () => {
    activeCanvasSpy = mockCanvas2D();
    const content = [
      "<div style='margin: 12px 0;'>",
      "```viz",
      "<Space2D>",
      "",
      '  <Function y="x" />',
      "</Space2D>",
      "```",
      "</div>",
    ].join("\n");

    const { blocks, chunks, container } = renderChunks(content);
    expect(blocks.length).toBe(2);
    expect(chunks).toHaveLength(1);
    expect(chunks[0]?.kind).toBe("fence");
    expect(container.querySelector('.clew-viz-card[data-viz-kind="space2d"]')).not.toBeNull();
    expect(container.querySelector(".markdown-viz--fallback")).toBeNull();
  });

  it("groups multi-block <script> and <style> payloads across internal blank lines and leaks nothing to DOM", () => {
    const scriptSample = [
      "<script>",
      "const a = 1;",
      "",
      "alert(2);",
      "</script>",
      "",
      "安全正文",
    ].join("\n");
    const scriptRendered = renderChunks(scriptSample);
    expect(scriptRendered.blocks.length).toBe(3);
    expect(scriptRendered.chunks.map((chunk) => chunk.kind)).toEqual(["fence", "block"]);
    expect(scriptRendered.container.querySelector("script")).toBeNull();
    expect(scriptRendered.container.textContent).not.toContain("alert(2)");
    expect(scriptRendered.container.textContent).toBe("安全正文");

    const styleSample = [
      "<style>",
      ".a{}",
      "",
      ".b{}",
      "</style>",
      "",
      "安全正文",
    ].join("\n");
    const styleRendered = renderChunks(styleSample);
    expect(styleRendered.blocks.length).toBe(3);
    expect(styleRendered.chunks.map((chunk) => chunk.kind)).toEqual(["fence", "block"]);
    expect(styleRendered.container.querySelector("style")).toBeNull();
    expect(styleRendered.container.textContent).not.toContain(".b{}");
    expect(styleRendered.container.textContent).toBe("安全正文");
  });
});
