import { describe, expect, it, vi } from "vitest";
import type { ResearchTurnAccepted, WebSearchMode } from "@clew/capture-contracts";
import { NetworkError } from "../../api/errors";
import { makeMessage, makeSession, makeTask } from "../../test/fakes";
import { TurnSubmitter, isTurnSubmissionPending } from "./turn-submitter";

function makeTurn(): ResearchTurnAccepted {
  return {
    session: makeSession(),
    inputMessage: makeMessage({ role: "user" }),
    outputMessage: makeMessage({ role: "assistant", status: "pending" }),
    task: makeTask(),
  };
}

describe("TurnSubmitter 幂等键", () => {
  it("shares an in-flight request while chat and reader remount for the same target", async () => {
    let resolve!: (turn: ResearchTurnAccepted) => void;
    const submit = vi.fn(() => new Promise<ResearchTurnAccepted>(done => { resolve = done; }));
    const first = new TurnSubmitter({ scope: "reader-pending", submit });
    const pending = first.send("问题", { citations: [{ selectionId: "a", question: "卡片问题" }] });
    expect(isTurnSubmissionPending("reader-pending")).toBe(true);
    expect(isTurnSubmissionPending("other-node")).toBe(false);
    const reader = new TurnSubmitter({ scope: "reader-pending", submit });
    expect(reader.send("问题", { citations: [{ selectionId: "a", question: "卡片问题" }] })).toBe(pending);
    expect(submit).toHaveBeenCalledTimes(1);
    resolve(makeTurn()); await pending;
    expect(isTurnSubmissionPending("reader-pending")).toBe(false);
  });
  it("includes every citation and question in identity and retains an uncertain request across reader remounts", async () => {
    const keys: string[] = [];
    const submit = async (_content: string, key: string) => { keys.push(key); throw new NetworkError(); };
    const cards = [{ selectionId: "a", question: "问题 A" }, { selectionId: "b", question: "问题 B" }];
    const first = new TurnSubmitter({ scope: "multi-node", submit });
    await expect(first.send("总体问题", { citations: cards })).rejects.toThrow();
    const restored = new TurnSubmitter({ scope: "multi-node", submit });
    await expect(restored.send("总体问题", { citations: cards })).rejects.toThrow();
    expect(keys[1]).toBe(keys[0]);
    await expect(restored.send("总体问题", { citations: [cards[0]!, { ...cards[1]!, question: "修改 B" }] })).rejects.toThrow();
    expect(keys[2]).not.toBe(keys[1]);
    await expect(restored.send("总体问题", { citations: [...cards].reverse() })).rejects.toThrow();
    expect(keys[3]).not.toBe(keys[2]);
  });
  it("网络重试复用同一幂等键", async () => {
    const keys: string[] = [];
    let calls = 0;
    const submitter = new TurnSubmitter({
      generateKey: () => "key-1",
      submit: async () => {
        calls += 1;
        keys.push("key-1");
        if (calls === 1) throw new NetworkError();
        return makeTurn();
      },
    });

    await expect(submitter.send("问题")).rejects.toThrow();
    await expect(submitter.send("问题")).resolves.toBeDefined();

    expect(calls).toBe(2);
    expect(keys).toEqual(["key-1", "key-1"]);
  });

  it("更改会话选项和材料后提交当前选择", async () => {
    const choices: Array<{ webSearchMode?: WebSearchMode; thinkingEnabled: boolean; contentSnapshotIds?: string[]; knowledgeBaseIds?: string[] }> = [];
    let calls = 0;
    const submitter = new TurnSubmitter({
      generateKey: () => "key-1",
      submit: async (_content, _key, options) => {
        choices.push(options);
        calls += 1;
        if (calls === 1) throw new NetworkError();
        return makeTurn();
      },
    });

    await expect(submitter.send("问题", { webSearchMode: "off", thinkingEnabled: true, contentSnapshotIds: ["snapshot-1", "snapshot-2"], knowledgeBaseIds: ["kb-1"] })).rejects.toThrow();
    await expect(submitter.send("问题", { webSearchMode: "required", thinkingEnabled: false })).resolves.toBeDefined();

    expect(choices).toEqual([
      { webSearchMode: "off", thinkingEnabled: true, contentSnapshotIds: ["snapshot-1", "snapshot-2"], knowledgeBaseIds: ["kb-1"] },
      { webSearchMode: "required", thinkingEnabled: false },
    ]);
  });

  it("旧布尔输入只在请求边界映射为 required/off", async () => {
    const choices: Array<{ webSearchMode?: WebSearchMode }> = [];
    const submitter = new TurnSubmitter({
      submit: async (_content, _key, options) => {
        choices.push(options);
        return makeTurn();
      },
    });

    await submitter.send("兼容输入", { allowWebSearch: true });
    expect(choices).toEqual([{ webSearchMode: "required", thinkingEnabled: false }]);
  });

  it("确认丢失后改写问题得到新标识，不冒充原请求的重试", async () => {
    const keys: string[] = [];
    const submitter = new TurnSubmitter({ submit: async (_content, key) => {
      keys.push(key);
      if (keys.length === 1) throw new NetworkError();
      return makeTurn();
    } });
    await expect(submitter.send("原问题")).rejects.toThrow();
    await submitter.send("另一个问题");
    expect(keys[1]).not.toBe(keys[0]);
  });

  it("确认成功后，用户下一次明确发送生成新键", async () => {
    const usedKeys: string[] = [];
    const generated = ["key-a", "key-b"];
    const submitter = new TurnSubmitter({
      generateKey: () => generated.shift() ?? "key-x",
      submit: async (_content, key) => {
        usedKeys.push(key);
        return makeTurn();
      },
    });

    await submitter.send("第一个问题");
    await submitter.send("第二个问题");

    expect(usedKeys).toEqual(["key-a", "key-b"]);
  });

  it("提交进行中重复调用共享同一请求，双击不产生两个任务", async () => {
    let calls = 0;
    let release!: (turn: ResearchTurnAccepted) => void;
    const gate = new Promise<ResearchTurnAccepted>((resolve) => {
      release = resolve;
    });
    const submitter = new TurnSubmitter({
      generateKey: () => "key-1",
      submit: async () => {
        calls += 1;
        return gate;
      },
    });

    const first = submitter.send("问题");
    const second = submitter.send("问题");
    expect(calls).toBe(1);

    const turn = makeTurn();
    release(turn);
    await expect(first).resolves.toBe(turn);
    await expect(second).resolves.toBe(turn);
    expect(calls).toBe(1);
  });

  it("外部指定的幂等键用于首次提交，并在失败重试时保留", async () => {
    const usedKeys: string[] = [];
    let calls = 0;
    const submitter = new TurnSubmitter({
      submit: async (_content, key) => {
        calls += 1;
        usedKeys.push(key);
        if (calls === 1) throw new NetworkError();
        return makeTurn();
      },
    });

    await expect(submitter.send("首问", { idempotencyKey: "first-turn-key" })).rejects.toThrow();
    await submitter.send("首问");

    expect(usedKeys).toEqual(["first-turn-key", "first-turn-key"]);
  });
});
