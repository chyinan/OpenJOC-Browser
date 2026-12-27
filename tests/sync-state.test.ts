// pattern: Functional Core

import {advanceSyncState, computeSyncAction, createDriftMetrics, createSyncState, recordDriftSample, resumeAudioPhase, shouldResyncForAudioLead, shouldResyncForVideoLag, type SyncEvent} from '../src/sync-state.js';

function assert(condition: boolean, message: string): void {
  if (!condition) {
    throw new Error(message);
  }
}

function apply(state: ReturnType<typeof createSyncState>, event: SyncEvent): ReturnType<typeof createSyncState> {
  return advanceSyncState(state, event);
}

function run(): void {
  let state = createSyncState();
  state = apply(state, {type: 'enable', generation: 4, mediaKey: 'bvid:cid', mediaTimeSamples: 720_000});
  assert(state.phase === 'preparing', 'enable prepares at the current video time');
  assert(state.targetMediaSamples === 720_000, 'enable anchors to current video time');

  state = apply(state, {type: 'ready', generation: 4});
  assert(state.phase === 'active', 'ready activates OpenJOC');
  state = apply(state, {type: 'video-clock', generation: 4, mediaTimeSamples: 721_000, paused: true, buffering: false, playbackRate: 1});
  assert(state.phase === 'paused', 'paused video pauses OpenJOC');
  state = apply(state, {type: 'video-clock', generation: 4, mediaTimeSamples: 721_000, paused: false, buffering: false, playbackRate: 1});
  assert(state.phase === 'active', 'resumed video resumes OpenJOC');
  state = apply(state, {type: 'video-clock', generation: 4, mediaTimeSamples: 722_000, paused: false, buffering: true, playbackRate: 1});
  assert(state.phase === 'buffering', 'buffering video stops audio advancement');
  assert(computeSyncAction(state, 723_000).type === 'wait', 'buffering never runs audio ahead');

  state = apply(state, {type: 'seek', generation: 5, mediaTimeSamples: 1_440_000});
  assert(state.generation === 5 && state.phase === 'preparing', 'seek creates a new preparation generation');
  assert(state.targetMediaSamples === 1_440_000, 'seek reanchors target media time');
  const stale = apply(state, {type: 'video-clock', generation: 4, mediaTimeSamples: 0, paused: false, buffering: false, playbackRate: 1});
  assert(stale.targetMediaSamples === 1_440_000, 'stale video clock cannot move the new generation');

  state = apply(state, {type: 'ready', generation: 5});
  const early = computeSyncAction(state, 1_430_000);
  assert(early.type === 'wait', 'audio that is behind waits for the video master');
  const late = computeSyncAction(state, 1_450_000);
  assert(late.type === 'trim' && late.targetMediaSamples === 1_440_000, 'audio ahead is trimmed toward video');
  for (const supportedRate of [0.5, 1.5, 3.0]) {
    state = apply(state, {type: 'video-clock', generation: 5, mediaTimeSamples: 1_440_000, paused: false, buffering: false, playbackRate: supportedRate});
    assert(state.phase === 'active', `${supportedRate}x playback stays active`);
  }
  for (const unsupportedRate of [0.25, 4.0]) {
    let failed = apply(state, {type: 'video-clock', generation: 5, mediaTimeSamples: 1_440_000, paused: false, buffering: false, playbackRate: unsupportedRate});
    assert(failed.phase === 'disabled' && failed.fallbackReason === 'unsupported playback rate', `${unsupportedRate}x falls back safely`);
  }

  let drift = createDriftMetrics();
  for (const value of [1, 4, 9, 16, 25]) drift = recordDriftSample(drift, value);
  assert(drift.p50Ms === 9, 'drift p50 uses absolute samples');
  assert(drift.p95Ms === 25 && drift.maxMs === 25, 'drift p95 and max use bounded samples');
  assert(resumeAudioPhase('paused', {isJocConfirmed: false, isNativeMuted: false}) === 'preparing', 'resume returns unconfirmed playback to preparing');
  assert(resumeAudioPhase('paused', {isJocConfirmed: true, isNativeMuted: false}) === 'ready', 'resume returns confirmed unmuted playback to ready');
  assert(resumeAudioPhase('paused', {isJocConfirmed: true, isNativeMuted: true}) === 'active', 'resume returns muted playback to active');
  assert(resumeAudioPhase('ready', {isJocConfirmed: true, isNativeMuted: true}) === 'active', 'resume activates a confirmed stream that became ready while paused');
  assert(shouldResyncForAudioLead(120_000, 0), 'large positive audio lead requests a resync');
  assert(!shouldResyncForAudioLead(90_000, 0), 'normal audio lead stays within the resync threshold');
  assert(!shouldResyncForAudioLead(null, 0), 'missing audio position cannot request a resync');
  assert(shouldResyncForVideoLag({audioMediaSamples: 0, videoMediaSamples: 120_000, elapsedSinceVideoClockMs: 500, staleAfterMs: 350}), 'large video lead after a stale page clock requests a resync');
  assert(!shouldResyncForVideoLag({audioMediaSamples: 0, videoMediaSamples: 120_000, elapsedSinceVideoClockMs: 100, staleAfterMs: 350}), 'a recent foreground clock lets the worklet trim normal segment offset');
  assert(!shouldResyncForVideoLag({audioMediaSamples: 0, videoMediaSamples: 90_000, elapsedSinceVideoClockMs: 500, staleAfterMs: 350}), 'normal video lead stays within the resync threshold');
  assert(!shouldResyncForVideoLag({audioMediaSamples: null, videoMediaSamples: 120_000, elapsedSinceVideoClockMs: 500, staleAfterMs: 350}), 'missing audio position cannot request a video-lag resync');
  assert(shouldResyncForVideoLag({audioMediaSamples: 48_000, videoMediaSamples: 54 * 48_000, elapsedSinceVideoClockMs: 16, staleAfterMs: 350, targetSegmentStartSamples: 50 * 48_000}), 'severe video lag into a later CMAF segment resyncs even with recent foreground clocks');
  assert(!shouldResyncForVideoLag({audioMediaSamples: 48_000, videoMediaSamples: 8 * 48_000, elapsedSinceVideoClockMs: 16, staleAfterMs: 350, targetSegmentStartSamples: 0}), 'a long current CMAF segment never triggers a foreground rebuild loop');
  assert(!shouldResyncForVideoLag({audioMediaSamples: 0, videoMediaSamples: 120_000, elapsedSinceVideoClockMs: 16, staleAfterMs: 350, targetSegmentStartSamples: 98_304}), 'a modest recent foreground lag stays below the foreground resync threshold');
  assert(!shouldResyncForVideoLag({audioMediaSamples: 0, videoMediaSamples: 60 * 48_000, elapsedSinceVideoClockMs: 500, staleAfterMs: 350, targetSegmentStartSamples: null}), 'video past the last indexed CMAF segment does not request an unrecoverable resync');
  assert(!shouldResyncForVideoLag({audioMediaSamples: 48_000, videoMediaSamples: 4 * 48_000, elapsedSinceVideoClockMs: 500, staleAfterMs: 350, targetSegmentStartSamples: 0}), 'stale clock inside the already-active segment does not rebuild backwards');
}

run();

for (const [elapsed, limit] of [[500, 6], [16, 12]] as const) {
  const clock = {audioMediaSamples: 0, playbackRate: 3, elapsedSinceVideoClockMs: elapsed, staleAfterMs: 350};
  const edge = limit * 48_000;
  assert(!shouldResyncForVideoLag({...clock, targetSegmentStartSamples: 48_000, videoMediaSamples: edge}), '3x boundary must not restart');
  assert(shouldResyncForVideoLag({...clock, targetSegmentStartSamples: 48_000, videoMediaSamples: edge + 1}), '3x lag into a later segment restarts');
  assert(!shouldResyncForVideoLag({...clock, targetSegmentStartSamples: 0, videoMediaSamples: edge + 1}), '3x same segment never restarts');
}
