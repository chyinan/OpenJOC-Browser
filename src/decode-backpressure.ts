// pattern: Functional Core

export const MAX_CMAF_DECODE_QUEUE_MS = 3_000;

/** Scales the CMAF decode queue budget so higher playback rates keep the worklet fed. */
export function cmafDecodeQueueBudgetMs(playbackRate: number): number {
  const safeRate = Number.isFinite(playbackRate) ? playbackRate : 1;
  return Math.round(MAX_CMAF_DECODE_QUEUE_MS * Math.max(1, Math.min(3, safeRate)));
}

/** Returns whether CMAF decoding must wait for the bounded PCM queue. */
export function shouldWaitForCmafAudioBudget(queuedAudioMs: number, maxQueuedAudioMs: number): boolean {
  if (!Number.isFinite(queuedAudioMs) || queuedAudioMs < 0) throw new Error('queued CMAF audio duration is invalid');
  if (!Number.isFinite(maxQueuedAudioMs) || maxQueuedAudioMs <= 0) throw new Error('maximum CMAF audio duration is invalid');
  return queuedAudioMs > maxQueuedAudioMs;
}
