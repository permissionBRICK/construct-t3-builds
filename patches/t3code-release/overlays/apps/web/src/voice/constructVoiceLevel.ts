/**
 * Scrolling audio-level history for an active Construct Claude voice session, so T3's
 * `ComposerDictationLevel` meter renders live bars without re-rendering the composer.
 */

import { useSyncExternalStore } from "react";

/** Matches upstream `VoiceInputSession`'s buffer length, newest sample last. */
export const CONSTRUCT_VOICE_LEVEL_HISTORY = 512;

// Construct scales RMS by 10x while upstream's pcmWorklet scales by 4x before VoiceLevelLine's
// 2.5x gain. Scaling by 0.4 matches upstream's bar heights instead of pegging normal speech.
const CONSTRUCT_TO_UPSTREAM_LEVEL_SCALE = 0.4;

export interface ConstructVoiceLevelSnapshot {
  readonly active: boolean;
  readonly revision: number;
  readonly history: Float32Array;
}

const SILENT_LEVEL_HISTORY = new Float32Array(CONSTRUCT_VOICE_LEVEL_HISTORY);

const INACTIVE_VOICE_LEVEL: ConstructVoiceLevelSnapshot = {
  active: false,
  revision: 0,
  history: SILENT_LEVEL_HISTORY,
};

const voiceLevelHistory = new Float32Array(CONSTRUCT_VOICE_LEVEL_HISTORY);
let activeSessionId: string | null = null;
let activeOwnerKey: string | null = null;
let activeSnapshot: ConstructVoiceLevelSnapshot = {
  active: true,
  revision: 0,
  history: voiceLevelHistory,
};
const listeners = new Set<() => void>();

function notify(): void {
  for (const listener of listeners) listener();
}

export function subscribeConstructVoiceLevel(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function getConstructVoiceLevel(ownerKey: string): ConstructVoiceLevelSnapshot {
  return activeOwnerKey === ownerKey ? activeSnapshot : INACTIVE_VOICE_LEVEL;
}

export function startConstructVoiceLevel(sessionId: string, ownerKey: string): void {
  voiceLevelHistory.fill(0);
  activeSessionId = sessionId;
  activeOwnerKey = ownerKey;
  activeSnapshot = { active: true, revision: 0, history: voiceLevelHistory };
  notify();
}

export function pushConstructVoiceLevel(sessionId: string, level: number): void {
  if (activeSessionId !== sessionId) return;
  const clamped = Math.min(1, Math.max(0, level)) * CONSTRUCT_TO_UPSTREAM_LEVEL_SCALE;
  voiceLevelHistory.copyWithin(0, 1);
  voiceLevelHistory[CONSTRUCT_VOICE_LEVEL_HISTORY - 1] = clamped;
  activeSnapshot = {
    active: true,
    revision: activeSnapshot.revision + 1,
    history: voiceLevelHistory,
  };
  notify();
}

export function clearConstructVoiceLevel(sessionId: string): void {
  if (activeSessionId !== sessionId) return;
  activeSessionId = null;
  activeOwnerKey = null;
  notify();
}

export function useConstructVoiceLevel(ownerKey: string): ConstructVoiceLevelSnapshot {
  return useSyncExternalStore(subscribeConstructVoiceLevel, () => getConstructVoiceLevel(ownerKey));
}
