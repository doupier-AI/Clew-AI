import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createFrameLoop } from "./frame-loop";

function createDeterministicRafHarness() {
  let nextId = 1;
  let nowMs = 1000;
  const pending = new Map<number, FrameRequestCallback>();

  const rafSpy = vi.spyOn(globalThis, "requestAnimationFrame").mockImplementation((cb: FrameRequestCallback) => {
    const id = nextId++;
    pending.set(id, cb);
    return id;
  });
  const cafSpy = vi.spyOn(globalThis, "cancelAnimationFrame").mockImplementation((id: number) => {
    pending.delete(id);
  });
  const perfSpy = vi.spyOn(performance, "now").mockImplementation(() => nowMs);

  const flushFrame = (stepMs = 16) => {
    nowMs += stepMs;
    const batch = [...pending.entries()];
    pending.clear();
    for (const [, cb] of batch) {
      cb(nowMs);
    }
    return batch.length;
  };

  const restore = () => {
    rafSpy.mockRestore();
    cafSpy.mockRestore();
    perfSpy.mockRestore();
  };

  return {
    pending,
    flushFrame,
    advanceClock(ms: number) {
      nowMs += ms;
    },
    restore,
  };
}

function setVisibilityState(state: DocumentVisibilityState) {
  Object.defineProperty(document, "visibilityState", {
    configurable: true,
    value: state,
  });
  document.dispatchEvent(new Event("visibilitychange"));
}

describe("createFrameLoop", () => {
  let harness: ReturnType<typeof createDeterministicRafHarness>;

  beforeEach(() => {
    setVisibilityState("visible");
    harness = createDeterministicRafHarness();
  });

  afterEach(() => {
    harness.restore();
    setVisibilityState("visible");
  });

  it("prevents exponential rAF forks when schedule() is re-entered synchronously inside onFrame", () => {
    const elapsedSamples: number[] = [];
    let runs = 0;

    const loop = createFrameLoop({
      label: "ReentryTest",
      onFrame: ({ elapsed }) => {
        runs += 1;
        elapsedSamples.push(elapsed);
        // Simulate OrbitControls.update() synchronously emitting multiple "change" events mid-frame
        harness.advanceClock(4);
        loop.schedule();
        loop.schedule();
        return true;
      },
    });

    loop.schedule();
    expect(harness.pending.size).toBe(1);

    for (let i = 0; i < 20; i += 1) {
      const executedInFrame = harness.flushFrame(16);
      expect(executedInFrame).toBe(1);
      expect(harness.pending.size).toBe(1);
    }

    expect(runs).toBe(20);
    // Mid-frame schedule() must NOT clobber lastFrame; subsequent frames see ~20ms (16ms wait + 4ms frame work).
    expect(elapsedSamples[1]).toBeCloseTo(0.02, 5);
    expect(elapsedSamples[19]).toBeCloseTo(0.02, 5);

    loop.dispose();
    expect(harness.pending.size).toBe(0);
  });

  it("supports on-demand rendering and coalesces bursts into a single rAF", () => {
    let runs = 0;
    let triggerFollowUp = false;

    const loop = createFrameLoop({
      onFrame: () => {
        runs += 1;
        if (triggerFollowUp) {
          triggerFollowUp = false;
          loop.schedule();
          loop.schedule();
        }
        return false;
      },
    });

    for (let i = 0; i < 10; i += 1) {
      loop.schedule();
    }
    expect(harness.pending.size).toBe(1);

    expect(harness.flushFrame(16)).toBe(1);
    expect(runs).toBe(1);
    expect(harness.pending.size).toBe(0);

    // Re-entering schedule() during an on-demand frame schedules at most one follow-up frame, then settles
    triggerFollowUp = true;
    loop.schedule();
    expect(harness.flushFrame(16)).toBe(1);
    expect(harness.pending.size).toBe(1);
    expect(harness.flushFrame(16)).toBe(1);
    expect(harness.pending.size).toBe(0);
    expect(runs).toBe(3);

    loop.dispose();
  });

  it("stops immediately when stop() or dispose() is invoked inside onFrame", () => {
    let runs = 0;

    const loop = createFrameLoop({
      onFrame: () => {
        runs += 1;
        loop.schedule();
        loop.stop();
        return true;
      },
    });

    loop.schedule();
    expect(harness.flushFrame(16)).toBe(1);
    expect(runs).toBe(1);
    expect(harness.pending.size).toBe(0);
    expect(loop.isScheduled()).toBe(false);

    // After stop(), schedule() can wake it again
    loop.schedule();
    expect(harness.pending.size).toBe(1);

    // After dispose(), schedule() is permanently ignored
    loop.dispose();
    expect(harness.pending.size).toBe(0);
    loop.schedule();
    expect(harness.pending.size).toBe(0);
  });

  it("pauses on hidden tab and resumes once visible without waking explicitly stopped or idle loops", () => {
    let runs = 0;
    let continuous = true;

    const loop = createFrameLoop({
      onFrame: () => {
        runs += 1;
        return continuous;
      },
    });

    loop.schedule();
    expect(harness.flushFrame(16)).toBe(1);
    expect(harness.pending.size).toBe(1);

    // Hide cancels pending rAF
    setVisibilityState("hidden");
    expect(harness.pending.size).toBe(0);

    // Show resumes with a single rAF
    setVisibilityState("visible");
    expect(harness.pending.size).toBe(1);
    expect(harness.flushFrame(16)).toBe(1);
    expect(runs).toBe(2);

    // Explicit stop while hidden prevents auto-resume on visible
    setVisibilityState("hidden");
    loop.stop();
    setVisibilityState("visible");
    expect(harness.pending.size).toBe(0);

    // Idle on-demand loop stays idle across hide/show unless schedule() was requested while hidden
    continuous = false;
    loop.schedule();
    expect(harness.flushFrame(16)).toBe(1);
    expect(harness.pending.size).toBe(0);
    setVisibilityState("hidden");
    setVisibilityState("visible");
    expect(harness.pending.size).toBe(0);

    // Requesting a frame while hidden flushes once tab returns to visible
    setVisibilityState("hidden");
    loop.schedule();
    expect(harness.pending.size).toBe(0);
    setVisibilityState("visible");
    expect(harness.pending.size).toBe(1);
    expect(harness.flushFrame(16)).toBe(1);
    expect(harness.pending.size).toBe(0);

    loop.dispose();
  });

  it("respects canRun guard and recovers cleanly if onFrame throws", () => {
    let allowed = false;
    let shouldThrow = true;
    let runs = 0;

    const loop = createFrameLoop({
      canRun: () => allowed,
      onFrame: () => {
        runs += 1;
        if (shouldThrow) {
          shouldThrow = false;
          throw new Error("boom");
        }
        return false;
      },
    });

    loop.schedule();
    expect(harness.pending.size).toBe(0);

    allowed = true;
    loop.schedule();
    expect(() => harness.flushFrame(16)).toThrow("boom");
    expect(harness.pending.size).toBe(0);

    // inFrame was cleaned up in finally, so scheduling again still works
    loop.schedule();
    expect(harness.pending.size).toBe(1);
    expect(harness.flushFrame(16)).toBe(1);
    expect(runs).toBe(2);

    loop.dispose();
  });
});
