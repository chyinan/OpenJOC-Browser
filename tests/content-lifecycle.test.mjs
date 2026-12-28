// pattern: Imperative Shell

import assert from 'node:assert/strict';
import {test} from 'node:test';
import {createPlaybackRuntime, createSourceRuntime, waitFor} from './helpers/extension-runtime.mjs';

test('long pause resumes a confirmed stream even when its last stage was fetching a segment', async () => {
  const playback = await createPlaybackRuntime();
  let status;
  try {
    playback.start(1, 'fixture');
    status = await playback.active('fixture');
  } finally {
    playback.close();
  }

  let now = 0;
  let requested = false;
  let preferencesRestored = false;
  const timers = [];
  const runtimeListeners = [];
  const pageListeners = [];
  const videoListeners = new Map();
  const sent = [];
  const video = {
    paused: false, seeking: false, muted: false, defaultMuted: false, volume: 1,
    currentTime: 0, readyState: 4, playbackRate: 1, clientWidth: 1280, clientHeight: 720, dataset: {},
    addEventListener(name, listener) {videoListeners.set(name, listener);},
  };
  const pageWindow = {
    addEventListener(_name, listener) {pageListeners.push(listener);},
    postMessage() {},
    setInterval(callback) {timers.push(callback); return timers.length;},
  };
  const runtime = createSourceRuntime({
    window: pageWindow, location: {href: 'https://www.bilibili.com/video/BVA/'},
    performance: {now: () => now}, console: {info() {}},
    document: {visibilityState: 'visible', querySelectorAll: () => [video], addEventListener() {}},
    chrome: {
      runtime: {id: 'test', onMessage: {addListener(listener) {runtimeListeners.push(listener);}}, async sendMessage(message) {sent.push(message);}},
      storage: {local: {async get() {return {alwaysEnableOpenJoc: true};}, async set() {}}},
    },
  }, {
    'joc-overlay-controller.js': {createJocOverlayController: () => ({
      reset() {}, setManifest() {}, setStatus() {}, setAlwaysEnabled() {preferencesRestored = true;}, setDialnorm() {}, setRenderer() {}, setGainDb() {}, setLanguage() {}, setCollapsed() {}, setDebugSummary() {},
      setRequested(value) {requested = value;},
    })},
  });
  await runtime.load('bilibili-content.js');
  await waitFor(() => preferencesRestored, 'playback preferences to restore');
  const manifest = {
    source: 'openjoc-bilibili', type: 'manifest', pageOrigin: 'https://www.bilibili.com', pageUrl: 'https://www.bilibili.com/video/BVA/',
    mediaKey: status.mediaKey,
    candidates: [{id: 'dolby', source: 'dolby', codecs: 'ec-3', mimeType: 'audio/mp4', bandwidth: 1000000, baseUrl: 'https://media.bilivideo.com/audio.m4s', backupUrls: []}],
  };
  for (const listener of pageListeners) listener({source: pageWindow, origin: manifest.pageOrigin, data: manifest});
  const start = sent.find(message => message.type === 'start');
  assert.ok(start, 'saved preference starts OpenJOC');
  assert.equal(sent[0]?.type, 'document-active', 'the document activates before any session messages are sent');
  const update = {...status, requestId: start.requestId, generation: start.generation, phase: 'paused', metrics: {...status.metrics, stage: 'fetching-segment'}};
  for (const listener of runtimeListeners) listener(update, {id: 'test'});
  video.paused = true;
  now = 120_000;
  for (const timer of timers) timer();
  video.paused = false;
  videoListeners.get('play')();
  for (const timer of timers) timer();
  assert.ok(requested, 'a resumed confirmed stream remains enabled while its next status is in flight');
  assert.equal(sent.filter(message => message.type === 'disable').length, 0);
});

test('a stale unavailable message from a previous same-page video cannot hide the current JOC overlay', async () => {
  const timers = [];
  const pageListeners = [];
  const videos = [];
  const manifestStates = [];
  const sent = [];
  const location = {href: 'https://www.bilibili.com/video/BVA/'};
  const pageWindow = {
    addEventListener(_name, listener) {pageListeners.push(listener);},
    postMessage() {},
    setInterval(callback) {timers.push(callback); return timers.length;},
  };
  const runtime = createSourceRuntime({
    window: pageWindow, location,
    performance: {now: () => 0}, console: {info() {}},
    document: {visibilityState: 'visible', querySelectorAll: () => videos, addEventListener() {}},
    chrome: {
      runtime: {id: 'test', onMessage: {addListener() {}}, async sendMessage(message) {sent.push(message);}},
      storage: {local: {async get() {return {};}, async set() {}}},
    },
  }, {
    'joc-overlay-controller.js': {createJocOverlayController: () => ({
      reset() {}, setManifest(value) {manifestStates.push(value);}, setStatus() {}, setAlwaysEnabled() {}, setDialnorm() {}, setRenderer() {}, setGainDb() {}, setLanguage() {}, setCollapsed() {}, setDebugSummary() {},
      setRequested() {}, toggleManually() {},
    })},
  });
  const video = (width) => ({
    paused: true, seeking: false, muted: false, defaultMuted: false, volume: 1,
    currentTime: 0, readyState: 4, playbackRate: 1, clientWidth: width, clientHeight: 720,
    addEventListener() {},
  });
  const sendPageMessage = (data) => {
    for (const listener of pageListeners) listener({source: pageWindow, origin: 'https://www.bilibili.com', data});
  };
  const manifest = (id) => ({
    source: 'openjoc-bilibili', type: 'manifest', pageOrigin: 'https://www.bilibili.com', pageUrl: `https://www.bilibili.com/video/BV${id}/`,
    mediaKey: {bvid: `BV${id}`, aid: id, cid: id},
    candidates: [{id: 'dolby', source: 'dolby', codecs: 'ec-3', mimeType: 'audio/mp4', bandwidth: 1000000, baseUrl: `https://media.bilivideo.com/${id}.m4s`, backupUrls: []}],
  });
  const oldUnavailable = {source: 'openjoc-bilibili', type: 'unavailable', pageOrigin: 'https://www.bilibili.com', pageUrl: 'https://www.bilibili.com/video/BVA/', reason: 'waiting for the current Bilibili media identity'};

  videos.push(video(1280));
  await runtime.load('bilibili-content.js');
  await new Promise(setImmediate);
  sendPageMessage(manifest('A'));
  videos[0] = video(640);
  location.href = 'https://www.bilibili.com/video/BVC/';
  timers[0]();
  sendPageMessage(manifest('C'));
  sendPageMessage(manifest('A'));
  sendPageMessage(oldUnavailable);

  assert.equal(sent.filter(message => message.type === 'manifest').at(-1)?.mediaKey.bvid, 'BVC', 'the old manifest must not replace the current media identity');
  assert.equal(manifestStates.at(-1), true, 'the current JOC manifest must remain visible after an old unavailable event');
});

async function createContentPage(initialHref, sendMessage) {
  const timers = [];
  const clearedIntervals = [];
  const pageListeners = [];
  const posted = [];
  const requestedStates = [];
  const videoListeners = new Map();
  const location = {href: initialHref};
  let preferencesRestored = false;
  const video = {
    paused: false, seeking: false, muted: false, defaultMuted: false, volume: 1,
    currentTime: 0, readyState: 4, playbackRate: 1, clientWidth: 1280, clientHeight: 720, dataset: {},
    addEventListener(name, listener) {videoListeners.set(name, listener);},
  };
  const pageWindow = {
    addEventListener(_name, listener) {pageListeners.push(listener);},
    postMessage(message) {posted.push(message);},
    setInterval(callback) {timers.push(callback); return timers.length;},
    clearInterval(id) {clearedIntervals.push(id);},
  };
  const runtime = createSourceRuntime({
    window: pageWindow, location, performance: {now: () => 0}, console: {info() {}},
    document: {visibilityState: 'visible', querySelectorAll: () => [video], addEventListener() {}},
    chrome: {
      runtime: {id: 'test', onMessage: {addListener() {}}, sendMessage},
      storage: {local: {async get() {return {alwaysEnableOpenJoc: true};}, async set() {}}},
    },
  }, {
    'joc-overlay-controller.js': {createJocOverlayController: () => ({
      reset() {}, setManifest() {}, setStatus() {}, setAlwaysEnabled() {preferencesRestored = true;}, setDialnorm() {}, setRenderer() {}, setGainDb() {}, setLanguage() {}, setCollapsed() {}, setDebugSummary() {},
      setRequested(value) {requestedStates.push(value);}, toggleManually() {},
    })},
  });
  await runtime.load('bilibili-content.js');
  await waitFor(() => preferencesRestored, 'playback preferences to restore');
  return {
    location, timers, clearedIntervals, posted, requestedStates, videoListeners,
    sendManifest(id, pageUrl) {
      const data = {
        source: 'openjoc-bilibili', type: 'manifest', pageOrigin: 'https://www.bilibili.com', pageUrl,
        mediaKey: {bvid: `BV${id}`, aid: id, cid: id},
        candidates: [{id: 'dolby', source: 'dolby', codecs: 'ec-3', mimeType: 'audio/mp4', bandwidth: 1000000, baseUrl: `https://media.bilivideo.com/${id.toLowerCase()}.m4s`, backupUrls: []}],
      };
      for (const listener of pageListeners) listener({source: pageWindow, origin: 'https://www.bilibili.com', data});
    },
  };
}

test('SPA query-parameter cleanup does not reset playback and early next-video manifests survive the next clock tick', async () => {
  const sent = [];
  const page = await createContentPage('https://www.bilibili.com/video/BVA/?spm_id_from=333.788', async (message) => {sent.push(message);});
  page.sendManifest('A', 'https://www.bilibili.com/video/BVA/?spm_id_from=333.788');
  assert.equal(page.requestedStates.at(-1), true);

  page.location.href = 'https://www.bilibili.com/video/BVA/?vd_source=clean';
  page.timers[0]();
  assert.equal(page.requestedStates.at(-1), true);
  assert.equal(sent.filter(message => message.type === 'disable').length, 0);

  page.location.href = 'https://www.bilibili.com/video/BVB/?spm_id_from=playlist';
  page.sendManifest('B', 'https://www.bilibili.com/video/BVB/');
  assert.equal(sent.filter(message => message.type === 'start' && message.mediaKey.bvid === 'BVB').length, 1);
  page.timers[0]();
  assert.equal(page.requestedStates.at(-1), true);
  assert.equal(sent.filter(message => message.type === 'disable' && message.mediaKey.bvid === 'BVB').length, 0);
});

test('synchronous extension context invalidation cleanly stops timers and releases native audio', async () => {
  let invalidate = false;
  const page = await createContentPage('https://www.bilibili.com/video/BVA/', () => {
    if (invalidate) throw new Error('Extension context invalidated.');
    return Promise.resolve(undefined);
  });
  page.sendManifest('A', 'https://www.bilibili.com/video/BVA/');
  assert.equal(page.requestedStates.at(-1), true);

  page.videoListeners.get('play')?.();
  assert.ok(page.posted.some(message => message.type === 'take-audio-control'));
  invalidate = true;
  assert.doesNotThrow(() => {for (const timer of page.timers) timer();});
  assert.ok(page.clearedIntervals.includes(1));
  assert.equal(page.requestedStates.at(-1), false);
  assert.ok(page.posted.some(message => message.type === 'release-audio-control'));
});

test('list pages ignore non-video query updates and switch cleanly when bvid changes', async () => {
  const sent = [];
  const base = 'https://www.bilibili.com/list/watchlater?watchlater_cfg=%7B%22viewed%22%3A0%7D&oid=111&bvid=BVA';
  const page = await createContentPage(base, async (message) => {sent.push(message);});
  page.sendManifest('A', base);
  assert.equal(page.requestedStates.at(-1), true);

  page.location.href = 'https://www.bilibili.com/list/watchlater?watchlater_cfg=%7B%22viewed%22%3A1%7D&oid=111&bvid=BVA';
  page.timers[0]();
  assert.equal(page.requestedStates.at(-1), true);
  assert.equal(sent.filter(message => message.type === 'disable').length, 0);

  page.location.href = 'https://www.bilibili.com/list/watchlater?oid=222&bvid=BVB';
  page.sendManifest('B', 'https://www.bilibili.com/list/watchlater?oid=222&bvid=BVB');
  assert.equal(sent.filter(message => message.type === 'start' && message.mediaKey.bvid === 'BVB').length, 1);
  page.timers[0]();
  assert.equal(page.requestedStates.at(-1), true);
  assert.equal(sent.filter(message => message.type === 'disable' && message.mediaKey.bvid === 'BVB').length, 0);
});
