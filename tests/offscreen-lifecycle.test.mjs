// pattern: Imperative Shell

import assert from 'node:assert/strict';
import {test} from 'node:test';
import {createPlaybackRuntime, waitFor} from './helpers/extension-runtime.mjs';

for (const phase of ['paused', 'buffering']) {
  test(`decode completion preserves ${phase} status until the video resumes`, async () => {
    const runtime = await createPlaybackRuntime();
    try {
      runtime.start(1, `completion-${phase}`);
      await runtime.active(`completion-${phase}`);
      const clock = {target: 'offscreen', type: 'clock', tabId: 1, generation: 1, mediaTimeSamples: 0, paused: phase === 'paused', buffering: phase === 'buffering', playbackRate: 1, expectedDisplayTimeMs: null};
      runtime.dispatch(clock);
      assert.equal(runtime.messages.at(-1).phase, phase);
      for (let index = 0; index < 3; index += 1) {
        const previousCount = runtime.messages.length;
        runtime.emitWorkerMessage({type: 'decode-complete', generation: runtime.workletStats.at(-1).generation});
        assert.equal(runtime.messages.length, previousCount + 1, 'completion is reported for the current decoder');
        assert.equal(runtime.messages.at(-1).phase, phase, 'completion must not briefly announce active playback');
        runtime.dispatch(clock);
      }
      runtime.dispatch({...clock, paused: false, buffering: false});
      assert.equal(runtime.messages.at(-1).phase, 'active', 'the video resume restores active playback');
      runtime.emitWorkerMessage({type: 'decode-complete', generation: runtime.workletStats.at(-1).generation});
      assert.equal(runtime.messages.at(-1).phase, 'active');
    } finally {
      runtime.close();
    }
  });
}

test('refresh resets page generation while the existing audio pipeline accepts new PCM', async () => {
  const runtime = await createPlaybackRuntime();
  try {
    runtime.start(8, 'before-refresh');
    await runtime.active('before-refresh');
    runtime.start(1, 'after-refresh');
    const active = await runtime.active('after-refresh');
    assert.ok(active.metrics.decodedAccessUnits > 0);
    assert.ok(active.metrics.currentAudioMediaTime !== null);
    assert.ok(active.metrics.wasmMemoryBytes > 0, 'the current WASM memory snapshot reaches the extension status');
    assert.ok(active.metrics.peakWasmMemoryBytes >= active.metrics.wasmMemoryBytes, 'the WASM memory high-water mark is at least the current snapshot');
  } finally {
    runtime.close();
  }
});

test('renderer and HRTF changes reuse the active media index and native mute state', async () => {
  let indexRequests = 0;
  const runtime = await createPlaybackRuntime({
    onFetchIndex() {
      indexRequests += 1;
    },
  });
  try {
    runtime.start(1, 'speaker-mode');
    await runtime.active('speaker-mode');

    runtime.start(1, 'binaural-d1', 'A', 1, {renderer: 'binaural', hrtf: 'sadie-ii-d1-ku100'});
    await runtime.active('binaural-d1');
    assert.equal(runtime.messages.some(message => message.requestId === 'binaural-d1' && message.phase === 'ready'), false);

    runtime.start(1, 'binaural-d2', 'A', 1, {renderer: 'binaural', hrtf: 'sadie-ii-d2-kemar'});
    await runtime.active('binaural-d2');
    assert.equal(runtime.messages.some(message => message.requestId === 'binaural-d2' && message.phase === 'ready'), false);
    assert.equal(indexRequests, 1, 'renderer changes should not refetch the unchanged media index');
  } finally {
    runtime.close();
  }
});

test('fetches a fresh media index when the signed candidate URLs change', async () => {
  let indexRequests = 0;
  const runtime = await createPlaybackRuntime({
    onFetchIndex() {
      indexRequests += 1;
    },
  });
  try {
    runtime.start(1, 'speaker-signed-url');
    await runtime.active('speaker-signed-url');
    const refreshedCandidate = {
      id: 'dolby', source: 'dolby', codecs: 'ec-3', mimeType: 'audio/mp4', bandwidth: 1_000_000,
      baseUrl: 'https://media.bilivideo.com/refreshed-audio.m4s', backupUrls: [],
    };
    runtime.start(1, 'binaural-refreshed-url', 'A', 1, {renderer: 'binaural', candidate: refreshedCandidate});
    await runtime.active('binaural-refreshed-url');
    assert.equal(indexRequests, 2, 'a refreshed signed URL must get its own current index');
  } finally {
    runtime.close();
  }
});

test('keeps the active AudioContext running during an in-place renderer change', async () => {
  let suspendCalls = 0;
  let resumeCalls = 0;
  const runtime = await createPlaybackRuntime({
    onAudioContextResume() {
      resumeCalls += 1;
    },
    onAudioContextSuspend() {
      suspendCalls += 1;
    },
  });
  try {
    runtime.start(1, 'speaker-before-transition');
    await runtime.active('speaker-before-transition');
    const resumesBeforeTransition = resumeCalls;

    runtime.start(1, 'binaural-after-transition', 'A', 1, {renderer: 'binaural', hrtf: 'sadie-ii-d1-ku100'});
    await runtime.active('binaural-after-transition');
    assert.equal(suspendCalls, 0, 'an active media transition should not suspend the shared AudioContext');
    assert.equal(resumeCalls, resumesBeforeTransition, 'an already-running AudioContext should not be resumed again');
  } finally {
    runtime.close();
  }
});

test('starts binaural HRTF loading while the first replacement segment is still fetching', async () => {
  let releaseSegment;
  let markSegmentStarted;
  let shouldBlockSegment = false;
  let hrtfAssetRequested = false;
  const segmentGate = new Promise(resolve => {releaseSegment = resolve;});
  const segmentStarted = new Promise(resolve => {markSegmentStarted = resolve;});
  const runtime = await createPlaybackRuntime({
    segments: 1,
    async onFetchSegment() {
      if (!shouldBlockSegment) return undefined;
      shouldBlockSegment = false;
      markSegmentStarted();
      await segmentGate;
      return undefined;
    },
    onHrtfAssetFetch() {
      hrtfAssetRequested = true;
    },
  });
  try {
    runtime.start(1, 'speaker-before-preparation');
    await runtime.active('speaker-before-preparation');
    shouldBlockSegment = true;
    runtime.start(1, 'binaural-preparation', 'A', 1, {renderer: 'binaural', hrtf: 'sadie-ii-d1-ku100'});
    await segmentStarted;
    await waitFor(() => hrtfAssetRequested, 'the HRTF asset fetch to begin before the segment fetch completes', 2_000);
    releaseSegment();
    await runtime.active('binaural-preparation');
  } finally {
    releaseSegment();
    runtime.close();
  }
});

test('automatic next item replaces a running decoder without a disable-enable click', async () => {
  const runtime = await createPlaybackRuntime();
  try {
    runtime.start(1, 'item-a');
    await runtime.active('item-a');
    runtime.start(2, 'item-b', 'B');
    const active = await runtime.active('item-b');
    assert.equal(active.mediaKey.bvid, 'BVB');
    assert.ok(active.metrics.decodedAccessUnits > 0);
  } finally {
    runtime.close();
  }
});

test('five refreshes and next-item transitions accept PCM without manual recovery', async () => {
  const runtime = await createPlaybackRuntime();
  try {
    for (let index = 0; index < 5; index += 1) {
      const requestId = `refresh-${index}`;
      runtime.start(1, requestId, `item-${index}`);
      await runtime.active(requestId);
    }
    assert.equal(runtime.messages.filter(message => message.phase === 'error').length, 0);
  } finally {
    runtime.close();
  }
});

test('replacement can start while the old paused decoder is waiting on a full PCM queue', async () => {
  const runtime = await createPlaybackRuntime();
  try {
    runtime.start(1, 'paused-item');
    await runtime.active('paused-item');
    runtime.dispatch({target: 'offscreen', type: 'clock', tabId: 1, generation: 1, mediaTimeSamples: 0, paused: true, buffering: false, playbackRate: 1, expectedDisplayTimeMs: null});
    await waitFor(() => runtime.workletStats.some(stats => stats.queuedAudioMs > 3000), 'paused PCM queue to fill');
    runtime.start(1, 'new-item', 'B');
    await runtime.active('new-item');
  } finally {
    runtime.close();
  }
});

test('resuming after two idle minutes does not expire an intentionally paused decoder', async () => {
  const runtime = await createPlaybackRuntime({segments: 4});
  try {
    runtime.start(1, 'long-pause');
    await runtime.active('long-pause');
    const clock = {target: 'offscreen', type: 'clock', tabId: 1, generation: 1, mediaTimeSamples: 48000, paused: true, buffering: false, playbackRate: 1, expectedDisplayTimeMs: null};
    runtime.dispatch(clock);
    await waitFor(() => runtime.workletStats.some(stats => stats.queuedAudioMs > 3000), 'paused full queue');
    runtime.dispatch(clock);
    await new Promise(setImmediate);
    runtime.elapseIdle(120_000);
    runtime.dispatch({...clock, paused: false});
    await new Promise(setImmediate);
    assert.equal(runtime.messages.filter(message => message.phase === 'error').length, 0, 'pause time must not consume the decoder progress deadline on resume');
    const samples = runtime.pcmMessages.length;
    await waitFor(() => runtime.pcmMessages.length > samples, 'PCM to continue after resume');
  } finally {
    runtime.close();
  }
});

test('an already paused start keeps the audio worklet silent until the video resumes', async () => {
  const runtime = await createPlaybackRuntime({autoReady: false});
  try {
    runtime.start(1, 'paused-start', 'A', 1, {paused: true});
    await waitFor(() => runtime.messages.some(message => message.requestId === 'paused-start' && message.phase === 'ready'), 'paused startup to become ready');
    runtime.dispatch({target: 'offscreen', type: 'native-muted', tabId: 1, generation: 1});
    await waitFor(() => runtime.messages.some(message => message.requestId === 'paused-start' && message.phase === 'paused'), 'paused startup to remain paused');
    await waitFor(() => runtime.renderedQuantumCount >= 40, 'paused worklet render quanta');
    assert.equal(runtime.workletStats.at(-1)?.playedQuantumCount, 0);
    runtime.dispatch({target: 'offscreen', type: 'clock', tabId: 1, generation: 1, mediaTimeSamples: 0, paused: false, buffering: false, playbackRate: 1, expectedDisplayTimeMs: null});
    await waitFor(() => runtime.messages.some(message => message.requestId === 'paused-start' && message.phase === 'active'), 'resumed worklet playback');
    await waitFor(() => runtime.workletStats.some(stats => stats.generation === 1 && stats.playedQuantumCount > 0), 'resumed worklet output');
  } finally {
    runtime.close();
  }
});

test('an excessive audio lead is rebuilt from the next authoritative video clock', async () => {
  const runtime = await createPlaybackRuntime();
  try {
    runtime.start(1, 'lead-recovery');
    await runtime.active('lead-recovery');
    const previousAudioGeneration = runtime.workletStats.at(-1)?.generation;
    assert.ok(previousAudioGeneration !== undefined);
    const previousStats = runtime.workletStats.at(-1);
    runtime.emitWorkletStats({...previousStats, currentAudioMediaSamples: 120_000, driftMs: 2_500});
    await new Promise(resolve => queueMicrotask(resolve));
    assert.equal(runtime.messages.at(-1)?.metrics.driftMs, 2_500);
    const preparingCount = runtime.messages.filter(message => message.requestId === 'lead-recovery' && message.phase === 'preparing').length;
    runtime.dispatch({target: 'offscreen', type: 'clock', tabId: 1, generation: 1, mediaTimeSamples: 0, paused: true, buffering: false, playbackRate: 1, expectedDisplayTimeMs: null});
    await waitFor(() => runtime.messages.filter(message => message.requestId === 'lead-recovery' && message.phase === 'preparing').length > preparingCount, 'new preparation after excessive lead', 2_000);
  } finally {
    runtime.close();
  }
});

test('a large foreground video jump rebuilds audio from the current video position', async () => {
  const runtime = await createPlaybackRuntime({autoReady: false, segments: 20});
  try {
    runtime.start(1, 'foreground-jump');
    await waitFor(() => runtime.messages.some(message => message.requestId === 'foreground-jump' && message.phase === 'ready'), 'initial foreground-jump readiness');
    runtime.dispatch({target: 'offscreen', type: 'native-muted', tabId: 1, generation: 1});
    await runtime.active('foreground-jump');
    const preparingCount = runtime.messages.filter(message => message.requestId === 'foreground-jump' && message.phase === 'preparing').length;
    const activeCount = runtime.messages.filter(message => message.requestId === 'foreground-jump' && message.phase === 'active').length;
    runtime.elapseIdle(24_000);
    runtime.dispatch({target: 'offscreen', type: 'clock', tabId: 1, generation: 1, mediaTimeSamples: 24 * 48000, paused: false, buffering: false, playbackRate: 1, expectedDisplayTimeMs: null});
    await waitFor(() => runtime.messages.filter(message => message.requestId === 'foreground-jump' && message.phase === 'preparing').length > preparingCount, 'audio restart after a large foreground video jump');
    await waitFor(() => runtime.messages.filter(message => message.requestId === 'foreground-jump' && message.phase === 'active').length > activeCount, 'audio reactivation without a second native mute acknowledgement', 2_000);
  } finally {
    runtime.close();
  }
});

test('a recent foreground clock does not rebuild for normal CMAF segment offset', async () => {
  const runtime = await createPlaybackRuntime();
  try {
    runtime.start(1, 'recent-clock');
    await runtime.active('recent-clock');
    const previousStats = runtime.workletStats.at(-1);
    assert.ok(previousStats !== undefined);
    runtime.emitWorkletStats({...previousStats, currentAudioMediaSamples: 0, driftMs: -2_500});
    await new Promise(resolve => queueMicrotask(resolve));
    const preparingCount = runtime.messages.filter(message => message.requestId === 'recent-clock' && message.phase === 'preparing').length;
    runtime.dispatch({target: 'offscreen', type: 'clock', tabId: 1, generation: 1, mediaTimeSamples: 120_000, paused: false, buffering: false, playbackRate: 1, expectedDisplayTimeMs: null});
    await new Promise(setImmediate);
    assert.equal(runtime.messages.filter(message => message.requestId === 'recent-clock' && message.phase === 'preparing').length, preparingCount);
  } finally {
    runtime.close();
  }
});

test('AudioWorklet status drives prefetch while minimized-window timers are suspended', async () => {
  const runtime = await createPlaybackRuntime({segments: 10, accessUnitsPerSegment: 8, windowIntervalsSuspended: true});
  try {
    runtime.start(1, 'minimized-prefetch');
    await runtime.active('minimized-prefetch');
    await waitFor(() => runtime.pcmMessages.length > 16, 'worklet-driven prefetch beyond the initial two-segment window', 2_000);
  } finally {
    runtime.close();
  }
});

test('decoder worker stays responsive via MessageChannel even when background setTimeout is throttled to 1 Hz', async () => {
  class MacrotaskMessageChannel {
    constructor() {
      this.port1 = {onmessage: null};
      this.port2 = {postMessage: data => setImmediate(() => this.port1.onmessage?.({data}))};
    }
  }
  const runtime = await createPlaybackRuntime({
    segments: 4,
    accessUnitsPerSegment: 16,
    windowIntervalsSuspended: true,
    workerTimerDelayMs: 1_000,
    workerMessageChannel: MacrotaskMessageChannel,
  });
  try {
    runtime.start(1, 'throttled-worker-timers');
    await runtime.active('throttled-worker-timers');
    await waitFor(() => runtime.pcmMessages.length >= 32, 'PCM delivery without being throttled to 1 frame per second by worker setTimeout', 2_000);
  } finally {
    runtime.close();
  }
});

test('severe video lag into a later CMAF segment rebuilds immediately even with recent foreground clocks', async () => {
  const runtime = await createPlaybackRuntime({autoReady: false, segments: 20});
  try {
    runtime.start(1, 'occluded-foreground-lag');
    await waitFor(() => runtime.messages.some(message => message.requestId === 'occluded-foreground-lag' && message.phase === 'ready'), 'initial readiness');
    runtime.dispatch({target: 'offscreen', type: 'native-muted', tabId: 1, generation: 1});
    await runtime.active('occluded-foreground-lag');
    const previousStats = runtime.workletStats.at(-1);
    assert.ok(previousStats !== undefined);
    runtime.emitWorkletStats({...previousStats, currentAudioMediaSamples: 0, driftMs: -24_000});
    await new Promise(resolve => queueMicrotask(resolve));
    const preparingCount = runtime.messages.filter(message => message.requestId === 'occluded-foreground-lag' && message.phase === 'preparing').length;
    const activeCount = runtime.messages.filter(message => message.requestId === 'occluded-foreground-lag' && message.phase === 'active').length;
    // Recent foreground clocks arrive (< 350 ms), yet video is 24 s ahead in a later segment.
    runtime.dispatch({target: 'offscreen', type: 'clock', tabId: 1, generation: 1, mediaTimeSamples: 24 * 48_000, paused: false, buffering: false, playbackRate: 1, expectedDisplayTimeMs: null});
    runtime.dispatch({target: 'offscreen', type: 'clock', tabId: 1, generation: 1, mediaTimeSamples: 24 * 48_000 + 768, paused: false, buffering: false, playbackRate: 1, expectedDisplayTimeMs: null});
    await waitFor(() => runtime.messages.filter(message => message.requestId === 'occluded-foreground-lag' && message.phase === 'preparing').length > preparingCount, 'immediate rebuild on severe foreground video lag', 2_000);
    await waitFor(() => runtime.messages.filter(message => message.requestId === 'occluded-foreground-lag' && message.phase === 'active').length > activeCount, 'reactivation after foreground video lag rebuild', 2_000);
  } finally {
    runtime.close();
  }
});

test('a long current CMAF segment does not rebuild when foreground lag stays inside the same segment', async () => {
  const runtime = await createPlaybackRuntime({segments: 2, accessUnitsPerSegment: 256});
  try {
    runtime.start(1, 'long-segment');
    await runtime.active('long-segment');
    const previousStats = runtime.workletStats.at(-1);
    assert.ok(previousStats !== undefined);
    runtime.emitWorkletStats({...previousStats, currentAudioMediaSamples: 0, driftMs: -6_000});
    await new Promise(resolve => queueMicrotask(resolve));
    const preparingCount = runtime.messages.filter(message => message.requestId === 'long-segment' && message.phase === 'preparing').length;
    runtime.dispatch({target: 'offscreen', type: 'clock', tabId: 1, generation: 1, mediaTimeSamples: 6 * 48_000, paused: false, buffering: false, playbackRate: 1, expectedDisplayTimeMs: null});
    await new Promise(setImmediate);
    assert.equal(runtime.messages.filter(message => message.requestId === 'long-segment' && message.phase === 'preparing').length, preparingCount);
  } finally {
    runtime.close();
  }
});

test('a new tab retires the old tab and rejects its clock even when page generations match', async () => {
  const runtime = await createPlaybackRuntime();
  try {
    runtime.start(1, 'tab-a', 'A', 1);
    await runtime.active('tab-a');
    runtime.start(1, 'tab-b', 'B', 2);
    await runtime.active('tab-b');
    runtime.dispatch({target: 'offscreen', type: 'clock', tabId: 1, generation: 1, mediaTimeSamples: 25 * 48000, paused: true, buffering: false, playbackRate: 1, expectedDisplayTimeMs: null});
    await new Promise(setImmediate);
    assert.deepEqual({
      oldTabRetired: runtime.messages.some(message => message.requestId === 'tab-a' && message.phase === 'disabled'),
      newTabPausedByOldClock: runtime.messages.some(message => message.requestId === 'tab-b' && message.phase === 'paused'),
    }, {oldTabRetired: true, newTabPausedByOldClock: false});
  } finally {
    runtime.close();
  }
});

test('a timed-out CMAF segment falls back to the next manifest mirror', async () => {
  const primary = 'https://upos-hz-mirrorakam.akamaized.net/audio.m4s';
  const backup = 'https://upos-sz-mirrorcosov.bilivideo.com/audio.m4s';
  const requestedUrls = [];
  const runtime = await createPlaybackRuntime({
    candidate: {id: 'dolby', source: 'dolby', codecs: 'ec-3', mimeType: 'audio/mp4', bandwidth: 1000000, baseUrl: primary, backupUrls: [backup]},
    onFetchSegment(session) {
      requestedUrls.push(session.url);
      if (session.url === primary) throw new Error('Bilibili CMAF range request timed out for bytes 100-200');
    },
  });
  try {
    runtime.start(1, 'segment-fallback');
    try {
      await runtime.active('segment-fallback');
    } catch (error) {
      throw new Error(`${error.message}; requested=${requestedUrls.join(',')}`);
    }
    assert.deepEqual(requestedUrls, [primary, backup, backup], 'a timed-out primary segment advances to the next mirror and stays there');
  } finally {
    runtime.close();
  }
});

test('a 403 CMAF segment can fall back through the page context', async () => {
  const primary = 'https://upos-hz-mirrorakam.akamaized.net/audio.m4s';
  const pageRequests = [];
  const runtime = await createPlaybackRuntime({
    segments: 1,
    candidate: {id: 'dolby', source: 'dolby', codecs: 'ec-3', mimeType: 'audio/mp4', bandwidth: 1000000, baseUrl: primary, backupUrls: []},
    onFetchSegment() {
      throw new Error('Bilibili CMAF range request returned status 403 for bytes 0-4095');
    },
    onPageRangeRequest(message, dispatch) {
      pageRequests.push(message.url);
      dispatch({target: 'offscreen', type: 'page-media-range-response', tabId: message.tabId, generation: message.generation, requestId: message.requestId, status: 206, contentRange: null, error: null, bufferBase64: btoa(String.fromCharCode(...new Uint8Array(4096).fill(1)))});
    },
  });
  try {
    runtime.start(1, 'segment-page-fallback');
    await waitFor(() => runtime.messages.some(message => message.requestId === 'segment-page-fallback' && message.phase === 'active'), 'page-context fallback playback');
    assert.deepEqual(pageRequests, [primary], 'a 403 segment uses the exact current URL through page context');
  } finally {
    runtime.close();
  }
});

test('a failed 403 page-context fallback advances to the next manifest mirror', async () => {
  const primary = 'https://upos-hz-mirrorakam.akamaized.net/audio.m4s';
  const backup = 'https://upos-sz-mirrorcosov.bilivideo.com/audio.m4s';
  const requestedUrls = [];
  const pageRequests = [];
  const runtime = await createPlaybackRuntime({
    candidate: {id: 'dolby', source: 'dolby', codecs: 'ec-3', mimeType: 'audio/mp4', bandwidth: 1000000, baseUrl: primary, backupUrls: [backup]},
    onFetchSegment(session) {
      requestedUrls.push(session.url);
      if (session.url === primary) throw new Error('Bilibili CMAF range request returned status 403 for bytes 0-4095');
    },
    onPageRangeRequest(message, dispatch) {
      pageRequests.push(message.url);
      dispatch({target: 'offscreen', type: 'page-media-range-response', tabId: message.tabId, generation: message.generation, requestId: message.requestId, status: 500, contentRange: null, error: 'page fallback unavailable', bufferBase64: ''});
    },
  });
  try {
    runtime.start(1, 'segment-page-fallback-next');
    await runtime.active('segment-page-fallback-next');
    assert.deepEqual(pageRequests, [primary], 'a 403 segment attempts the exact current URL through page context before changing mirrors');
    assert.deepEqual(requestedUrls.slice(0, 2), [primary, backup], 'a failed page fallback continues to the next mirror');
  } finally {
    runtime.close();
  }
});

test('mid-segment seek reuses index and AudioContext, drops preroll PCM, and starts near target PTS', async () => {
  let indexRequests = 0;
  let suspendCalls = 0;
  const runtime = await createPlaybackRuntime({
    segments: 2,
    accessUnitsPerSegment: 192,
    onFetchIndex() {
      indexRequests += 1;
    },
    onAudioContextSuspend() {
      suspendCalls += 1;
    },
  });
  try {
    runtime.start(1, 'initial-play');
    await runtime.active('initial-play');
    assert.equal(indexRequests, 1);

    const targetSamples = 3 * 48_000;
    const pcmBeforeSeek = runtime.pcmMessages.length;
    runtime.start(2, 'mid-seek', 'A', 1, {videoTimeSamples: targetSamples});
    const seekActive = await runtime.active('mid-seek');

    assert.equal(indexRequests, 1, 'same-video seek must reuse the cached CMAF index');
    assert.equal(suspendCalls, 0, 'same-video seek must not suspend the shared AudioContext');
    assert.equal(runtime.messages.some(message => message.requestId === 'mid-seek' && message.phase === 'ready'), false, 'same-video seek must not force a redundant ready round-trip');
    const firstSeekPcm = runtime.pcmMessages.slice(pcmBeforeSeek).find(message => message.ptsSamples !== null);
    assert.ok(firstSeekPcm !== undefined, 'seek must emit timestamped PCM');
    assert.ok(firstSeekPcm.ptsSamples + 1536 > targetSamples, `first seek PCM block must reach target PTS (got pts=${firstSeekPcm.ptsSamples}, target=${targetSamples})`);
    assert.ok(seekActive.metrics.driftMs === null || Math.abs(seekActive.metrics.driftMs) < 150, `seek drift should start near zero instead of -3000ms (got ${seekActive.metrics.driftMs})`);
  } finally {
    runtime.close();
  }
});

test('variable playback rates (0.5x, 1.5x, 3.0x) stay active and transition back to 1.0x', async () => {
  const runtime = await createPlaybackRuntime({segments: 6});
  try {
    runtime.start(1, 'rate-switch');
    await runtime.active('rate-switch');
    for (const rate of [3.0, 1.0, 1.5, 0.5, 1.0]) {
      const currentSamples = Math.round((runtime.workletStats.at(-1)?.currentAudioMediaSamples ?? 0));
      runtime.dispatch({
        target: 'offscreen',
        type: 'clock',
        tabId: 1,
        generation: 1,
        mediaTimeSamples: currentSamples,
        paused: false,
        buffering: false,
        playbackRate: rate,
        expectedDisplayTimeMs: null,
      });
      await new Promise(setImmediate);
      assert.equal(runtime.messages.filter(message => message.phase === 'error').length, 0, `rate ${rate}x must not error`);
      assert.equal(runtime.messages.at(-1)?.phase, 'active', `rate ${rate}x stays active`);
    }
    await waitFor(() => runtime.workletStats.some(stats => stats.playedQuantumCount > 0), 'worklet plays quanta across rate transitions');
  } finally {
    runtime.close();
  }
});

test('rapid consecutive seeks before confirmation still reuse the cached CMAF index', async () => {
  let indexRequests = 0;
  const runtime = await createPlaybackRuntime({
    segments: 2,
    accessUnitsPerSegment: 192,
    onFetchIndex() {
      indexRequests += 1;
    },
  });
  try {
    runtime.start(1, 'rapid-initial');
    await runtime.active('rapid-initial');
    runtime.start(2, 'rapid-seek-1', 'A', 1, {videoTimeSamples: 2 * 48_000});
    runtime.start(3, 'rapid-seek-2', 'A', 1, {videoTimeSamples: 4 * 48_000});
    await runtime.active('rapid-seek-2');
    assert.equal(indexRequests, 1, 'rapid consecutive seeks must reuse the cached CMAF index');
  } finally {
    runtime.close();
  }
});

for (const unsupportedRate of [0.25, 4.0]) {
  test(`unsupported playback rate ${unsupportedRate}x fails cleanly with unsupported playback rate`, async () => {
    const runtime = await createPlaybackRuntime();
    try {
      runtime.start(1, `bad-rate-${unsupportedRate}`);
      await runtime.active(`bad-rate-${unsupportedRate}`);
      runtime.dispatch({
        target: 'offscreen',
        type: 'clock',
        tabId: 1,
        generation: 1,
        mediaTimeSamples: 0,
        paused: false,
        buffering: false,
        playbackRate: unsupportedRate,
        expectedDisplayTimeMs: null,
      });
      const errorStatus = await waitFor(
        () => runtime.messages.find(message => message.requestId === `bad-rate-${unsupportedRate}` && message.phase === 'error'),
        `${unsupportedRate}x error status`,
        2_000,
      );
      assert.equal(errorStatus.reason, 'unsupported playback rate');
    } finally {
      runtime.close();
    }
  });
}
