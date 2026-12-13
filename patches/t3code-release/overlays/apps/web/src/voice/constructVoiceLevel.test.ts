import { afterEach, describe, expect, it } from "vite-plus/test";

import {
  CONSTRUCT_VOICE_LEVEL_HISTORY,
  clearConstructVoiceLevel,
  getConstructVoiceLevel,
  pushConstructVoiceLevel,
  startConstructVoiceLevel,
  subscribeConstructVoiceLevel,
} from "./constructVoiceLevel";

afterEach(() => {
  clearConstructVoiceLevel("s1");
  clearConstructVoiceLevel("s2");
});

describe("Construct voice level history", () => {
  it("scrolls levels only for the owning draft and ignores stale sessions", () => {
    expect(getConstructVoiceLevel("thread-a").active).toBe(false);

    let notifications = 0;
    const unsubscribe = subscribeConstructVoiceLevel(() => {
      notifications += 1;
    });

    startConstructVoiceLevel("s1", "thread-a");
    expect(notifications).toBe(1);
    expect(getConstructVoiceLevel("thread-a").active).toBe(true);
    expect(getConstructVoiceLevel("thread-a").revision).toBe(0);
    expect(getConstructVoiceLevel("thread-b").active).toBe(false);

    pushConstructVoiceLevel("s1", 0.5);
    pushConstructVoiceLevel("s1", 1.0);
    const snap = getConstructVoiceLevel("thread-a");
    expect(snap.revision).toBe(2);
    expect(snap.history[CONSTRUCT_VOICE_LEVEL_HISTORY - 2]).toBeCloseTo(0.2, 5);
    expect(snap.history[CONSTRUCT_VOICE_LEVEL_HISTORY - 1]).toBeCloseTo(0.4, 5);

    // Starting a new session resets history and makes the old session a no-op.
    startConstructVoiceLevel("s2", "thread-b");
    expect(getConstructVoiceLevel("thread-a").active).toBe(false);
    expect(getConstructVoiceLevel("thread-b").revision).toBe(0);
    expect(getConstructVoiceLevel("thread-b").history[CONSTRUCT_VOICE_LEVEL_HISTORY - 1]).toBe(0);

    pushConstructVoiceLevel("s1", 0.9);
    clearConstructVoiceLevel("s1");
    expect(getConstructVoiceLevel("thread-b").active).toBe(true);
    expect(getConstructVoiceLevel("thread-b").revision).toBe(0);

    clearConstructVoiceLevel("s2");
    expect(getConstructVoiceLevel("thread-b").active).toBe(false);
    unsubscribe();
  });

  it("keeps snapshot reference stable between updates for useSyncExternalStore", () => {
    const idleA = getConstructVoiceLevel("thread-a");
    const idleB = getConstructVoiceLevel("thread-a");
    expect(idleA).toBe(idleB);

    startConstructVoiceLevel("s1", "thread-a");
    const activeA = getConstructVoiceLevel("thread-a");
    const activeB = getConstructVoiceLevel("thread-a");
    expect(activeA).toBe(activeB);

    pushConstructVoiceLevel("s1", 0.25);
    const activeC = getConstructVoiceLevel("thread-a");
    expect(activeC).not.toBe(activeA);
    expect(activeC).toBe(getConstructVoiceLevel("thread-a"));
  });
});
