import { describe, expect, it, vi } from "vitest";
import { createApiClient } from "./client";

describe("empty successful responses", () => {
  it("accepts attachment deletion with 204 No Content", async () => {
    const fetchMock = vi.fn(async () => new Response(null, { status: 204 }));
    const client = createApiClient(fetchMock);

    await expect(client.deleteResearchAttachment("session / one", "attachment / one")).resolves.toBeUndefined();
    expect(fetchMock).toHaveBeenCalledWith(
      "/v1/research-sessions/session%20%2F%20one/attachments/attachment%20%2F%20one",
      { method: "DELETE" },
    );
  });
});

describe("explicit research child & fork API client", () => {
  it("posts explicit direct child source to the parent node", async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({}), { status: 201, headers: { "Content-Type": "application/json" } }));
    const client = createApiClient(fetchMock);
    const input = { source: { kind: "direct" as const } };

    await client.createExplicitResearchChild("parent / one", input, "child-key-1");

    expect(fetchMock).toHaveBeenCalledWith(
      "/v1/research-nodes/parent%20%2F%20one/children",
      expect.objectContaining({
        method: "POST",
        headers: expect.objectContaining({ "Content-Type": "application/json", "Idempotency-Key": "child-key-1" }),
        body: JSON.stringify(input),
      }),
    );
  });

  it("posts fork creation and fork sync endpoints with encoded nodeId", async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({}), { status: 201, headers: { "Content-Type": "application/json" } }));
    const client = createApiClient(fetchMock);

    await client.forkResearchNode("parent / one", "msg-2", "fork-key-1");
    expect(fetchMock).toHaveBeenCalledWith(
      "/v1/research-nodes/parent%20%2F%20one/fork",
      expect.objectContaining({
        method: "POST",
        headers: expect.objectContaining({ "Content-Type": "application/json", "Idempotency-Key": "fork-key-1" }),
        body: JSON.stringify({ sourceMessageId: "msg-2" }),
      }),
    );

    await client.syncResearchNodeFork("fork / one");
    expect(fetchMock).toHaveBeenCalledWith(
      "/v1/research-nodes/fork%20%2F%20one/fork/sync",
      expect.objectContaining({ method: "POST" }),
    );
  });
});

describe("#42 research body version API client", () => {
  it("calls the body version view endpoint with a stable encoded path", async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ version: {}, fragments: [] }), { status: 200, headers: { "Content-Type": "application/json" } }));
    const client = createApiClient(fetchMock);

    await client.getResearchBodyVersion("body:m-out:b8d974e5");

    expect(fetchMock).toHaveBeenCalledWith(
      "/v1/research-body-versions/body%3Am-out%3Ab8d974e5",
      undefined,
    );
  });
});

describe("#61 stable node address API client", () => {
  it("reads the node view through the session-free encoded path", async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ node: {}, session: {}, messages: [], tasks: [] }), { status: 200, headers: { "Content-Type": "application/json" } }));
    const client = createApiClient(fetchMock);

    await client.getResearchNodeView("node / one");

    expect(fetchMock).toHaveBeenCalledWith(
      "/v1/research-nodes/node%20%2F%20one",
      undefined,
    );
  });

  it("maps a missing node to a not_found error the page can render as 可理解结果", async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ error: { code: "not_found", message: "Research node not found" } }), { status: 404, headers: { "Content-Type": "application/json" } }));
    const client = createApiClient(fetchMock);

    await expect(client.getResearchNodeView("missing-node")).rejects.toMatchObject({
      status: 404,
      code: "not_found",
    });
  });

  it("maps a trashed-session write rejection to session_in_trash", async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ error: { code: "session_in_trash", message: "Research session is in trash" } }), { status: 409, headers: { "Content-Type": "application/json" } }));
    const client = createApiClient(fetchMock);

    await expect(
      client.submitResearchNodeMessage("node-1", "回收站里不应可写", "idem-key-1", {
        webSearchMode: "off",
        thinkingEnabled: false,
      }),
    ).rejects.toMatchObject({ status: 409, code: "session_in_trash" });
  });

  it("derives thinkingEnabled from thinking option and does not force thinkingEnabled: false when unset", async () => {
    const bodies: Array<Record<string, unknown>> = [];
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
      return new Response(JSON.stringify({}), { status: 202, headers: { "Content-Type": "application/json" } });
    });
    const client = createApiClient(fetchMock as unknown as typeof fetch);

    await client.submitResearchNodeMessage("node-1", "问题一", "k-1", { thinking: "low" } as any);
    await client.submitResearchNodeMessage("node-1", "问题二", "k-2", { webSearchMode: "on_demand" } as any);

    expect(bodies[0]?.thinking).toBe("low");
    expect(bodies[0]?.thinkingEnabled).toBe(true);
    expect(Object.prototype.hasOwnProperty.call(bodies[1] ?? {}, "thinkingEnabled")).toBe(false);
  });
});

describe("#62 global research map API client", () => {
  it("reads one unified observation and preserves repeated scope and relationship query values", async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ nodes: [], edges: [], appliedRelationshipKinds: [] }), { status: 200, headers: { "Content-Type": "application/json" } }));
    const client = createApiClient(fetchMock);

    await client.getResearchMap({
      focusNodeId: "node / one",
      projectIds: ["project-a", "project-b"],
      includeUncategorized: true,
      lifecycles: ["archived", "active"],
      createdFrom: "2026-08-10T00:00:00.000Z",
      createdBefore: "2026-08-11T00:00:00.000Z",
      relationshipKinds: ["parent-child", "fork"],
    });

    expect(fetchMock).toHaveBeenCalledWith(
      "/v1/research-map?focusNodeId=node+%2F+one&projectId=project-a&projectId=project-b&includeUncategorized=true&lifecycle=active&lifecycle=archived&createdFrom=2026-08-10T00%3A00%3A00.000Z&createdBefore=2026-08-11T00%3A00%3A00.000Z&relationshipKind=parent-child&relationshipKind=fork",
      undefined,
    );
  });

  it("preserves an explicit empty relationship selection", async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ nodes: [], edges: [], appliedRelationshipKinds: [] }), { status: 200, headers: { "Content-Type": "application/json" } }));
    const client = createApiClient(fetchMock);

    await client.getResearchMap({ focusNodeId: "node-a", relationshipKinds: [] });

    expect(fetchMock).toHaveBeenCalledWith(
      "/v1/research-map?focusNodeId=node-a&relationshipKind=",
      undefined,
    );
  });
});

describe("#67 keyword research search API client", () => {
  it("posts keyword search queries through the unified client", async () => {
    const keywordOnlyResponse = {
      query: "量子纠缠",
      mode: "keyword-only",
      groups: [
        { scope: "inside-current-scope", nodes: [{ nodeId: "node-a", nodeLabel: "节点 A", matches: [] }] },
      ],
    };
    const fetchMock = vi.fn(async () => new Response(JSON.stringify(keywordOnlyResponse), { status: 200, headers: { "Content-Type": "application/json" } }));
    const client = createApiClient(fetchMock);

    const search = await client.searchResearch({ query: "量子纠缠", limit: 12, insideNodeIds: ["node-a"] });

    expect(search).toEqual(keywordOnlyResponse);
    expect(fetchMock).toHaveBeenCalledWith(
      "/v1/semantic-search/search",
      expect.objectContaining({ method: "POST", body: JSON.stringify({ query: "量子纠缠", limit: 12, insideNodeIds: ["node-a"] }) }),
    );
  });
});

describe("conditional node view API client", () => {
  it("extracts ETag on 200 and returns 304 without throwing", async () => {
    const view = { node: { id: "n-1" }, session: { id: "s-1" }, messages: [], tasks: [] };
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(
        new Response(JSON.stringify(view), {
          status: 200,
          headers: { "Content-Type": "application/json", ETag: 'W/"abc123"' },
        }),
      )
      .mockResolvedValueOnce(
        new Response(null, {
          status: 304,
          headers: { ETag: 'W/"abc123"' },
        }),
      );
    const client = createApiClient(fetchMock);
    const controller = new AbortController();

    const first = await client.getResearchNodeViewConditional!("node / one");
    expect(first).toEqual({ status: 200, view, etag: 'W/"abc123"' });
    expect(fetchMock).toHaveBeenNthCalledWith(1, "/v1/research-nodes/node%20%2F%20one", undefined);

    const second = await client.getResearchNodeViewConditional!("node / one", 'W/"abc123"', controller.signal);
    expect(second).toEqual({ status: 304, etag: 'W/"abc123"' });
    expect(fetchMock).toHaveBeenNthCalledWith(2, "/v1/research-nodes/node%20%2F%20one", {
      headers: { "If-None-Match": 'W/"abc123"' },
      signal: controller.signal,
    });
  });

  it("maps error bodies to ApiRequestError and rethrows AbortError without masking", async () => {
    const abortError = new DOMException("Aborted", "AbortError");
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ error: { code: "not_found", message: "Missing" } }), {
          status: 404,
          headers: { "Content-Type": "application/json" },
        }),
      )
      .mockRejectedValueOnce(abortError);
    const client = createApiClient(fetchMock);
    const controller = new AbortController();
    controller.abort();

    await expect(client.getResearchNodeViewConditional!("missing")).rejects.toMatchObject({
      status: 404,
      code: "not_found",
    });
    await expect(client.getResearchNodeViewConditional!("aborted", undefined, controller.signal)).rejects.toBe(abortError);
  });
});

describe("feature guides settings API client", () => {
  it("reads feature guide state, marks a guide seen, and updates dismissedAll/reset", async () => {
    const state = { seen: { brain_cloud: "2026-12-03T12:00:00.000Z" }, dismissedAll: false };
    const fetchMock = vi.fn(async () => new Response(JSON.stringify(state), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    }));
    const client = createApiClient(fetchMock);

    await expect(client.getFeatureGuideState()).resolves.toEqual(state);
    expect(fetchMock).toHaveBeenNthCalledWith(1, "/v1/settings/feature-guides", undefined);

    await expect(client.markFeatureGuideSeen("brain_cloud")).resolves.toEqual(state);
    expect(fetchMock).toHaveBeenNthCalledWith(2, "/v1/settings/feature-guides/brain_cloud/seen", {
      method: "POST",
    });

    await expect(client.updateFeatureGuideState({ dismissedAll: true })).resolves.toEqual(state);
    expect(fetchMock).toHaveBeenNthCalledWith(3, "/v1/settings/feature-guides", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ dismissedAll: true }),
    });

    await expect(client.updateFeatureGuideState({ reset: true })).resolves.toEqual(state);
    expect(fetchMock).toHaveBeenNthCalledWith(4, "/v1/settings/feature-guides", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ reset: true }),
    });
  });
});
