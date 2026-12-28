// pattern: Imperative Shell

import assert from 'node:assert/strict';
import {test} from 'node:test';
import {createSourceRuntime} from './helpers/extension-runtime.mjs';

const joc = {data: {dash: {dolby: {audio: [{id: 1, codecs: 'ec-3', baseUrl: 'https://media.bilivideo.com/old.m4s'}]}}}};
const ordinary = {data: {dash: {audio: [{id: 2, codecs: 'mp4a.40.2', baseUrl: 'https://media.bilivideo.com/plain.m4s'}]}}};
const playurl = id => `https://api.bilibili.com/x/player/wbi/playurl?bvid=BV${id}&cid=${id}&avid=${id}`;

async function createBridge(options = {}) {
  const emitted = [];
  const fetched = [];
  const location = {href: options.href ?? 'https://www.bilibili.com/video/BVA/'};
  let resources = options.resources ?? [];
  let listener;
  let scan;
  let response = options.response ?? (() => new Response(JSON.stringify(joc)));
  const bridgeDebug = {dataset: {}};
  let resourceObserver;
  class TestPerformanceObserver {
    constructor(callback) {resourceObserver = callback;}
    observe() {}
  }
  const page = {
    __INITIAL_STATE__: {videoData: {bvid: 'BVA', aid: 'A', cid: 'A'}},
    __playinfo__: options.hasPayload === false ? undefined : options.payload ?? joc,
    addEventListener(_name, callback) {listener = callback;},
    setInterval(callback) {scan = callback; return 1;},
    postMessage(message) {emitted.push(message);},
  };
  const runtime = createSourceRuntime({
    window: page, location, document: {documentElement: bridgeDebug},
    PerformanceObserver: TestPerformanceObserver,
    performance: {now: () => 0, getEntriesByType: () => resources.map(name => ({name}))},
    async fetch(url, init) {fetched.push(String(url)); return response(String(url), init);},
  });
  await runtime.load('bilibili-main-bridge.js');
  return {
    emitted, fetched, page,
    navigate(id, payload, nextResources = []) {
      location.href = `https://www.bilibili.com/video/BV${id}/`;
      page.__INITIAL_STATE__ = {videoData: {bvid: `BV${id}`, aid: id, cid: id}};
      page.__playinfo__ = payload;
      resources = nextResources;
    },
    changeRouteOnly(id) {location.href = `https://www.bilibili.com/video/BV${id}/`;},
    setHref(href) {location.href = href;},
    setResources(values) {resources = values;},
    emitResource(name) {resourceObserver?.({getEntries: () => [{name}]});},
    setPart(part) {location.href = `${location.href.split('?')[0]}?p=${part}`;},
    respondWith(callback) {response = callback;},
    scan() {scan();},
    force() {listener({source: page, data: {source: 'openjoc-content', type: 'request-manifest'}});},
    range(url) {listener({source: page, data: {source: 'openjoc-content', type: 'fetch-media-range', requestId: 'range-1', url, start: 0, end: 1}});},
    debug() {return JSON.parse(bridgeDebug.dataset.openjocBridgeDebug);},
  };
}

test('initial JOC bootstrap remains available without a playurl resource entry', async () => {
  const bridge = await createBridge();
  assert.ok(bridge.emitted.some(message => message.type === 'manifest' && message.mediaKey.bvid === 'BVA'));
});

test('the page-context range bridge accepts an Akamai URL from the current manifest', async () => {
  const akamai = 'https://upos-hz-mirrorakam.akamaized.net/audio.m4s';
  const bridge = await createBridge({payload: {data: {dash: {dolby: {audio: [{id: 1, codecs: 'ec-3', baseUrl: akamai}]}}}}});
  bridge.range(akamai);
  await new Promise(setImmediate);
  assert.ok(bridge.fetched.includes(akamai), 'the exact current Akamai media URL reaches page-context fetch');
});

test('the bridge exposes its current identity and manifest lookup state for field debugging', async () => {
  const bridge = await createBridge();
  const debug = bridge.debug();
  assert.equal(debug.pageIdentity, 'BVA:A:A');
  assert.equal(debug.resolvedManifestIdentity, 'BVA:A:A');
  assert.equal(debug.resolvedCandidateCount, 1);
  assert.ok(Array.isArray(debug.trace));
});

test('bridge field debugging preserves meaningful events and exposes sanitized playurl matches', async () => {
  const bridge = await createBridge({resources: [playurl('A')]});
  await new Promise(setImmediate);
  for (let index = 0; index < 35; index += 1) bridge.scan();
  const debug = bridge.debug();
  assert.ok(debug.trace.some(event => event.event === 'emit'), 'periodic scans must not erase meaningful bridge events');
  assert.equal(debug.resourceCount, 1);
  assert.equal(debug.playurlResources[0]?.pathname, '/x/player/wbi/playurl');
  assert.equal(debug.playurlResources[0]?.cid, 'A');
  assert.equal(debug.playurlResources[0]?.matchesPageIdentity, true);
});

test('fresh current embedded JOC manifests are recovered across repeated same-page navigation', async () => {
  const bridge = await createBridge();
  for (const [id, audio] of [['B', 'current-b.m4s'], ['C', 'current-c.m4s']]) {
    const nextJoc = {data: {dash: {dolby: {audio: [{id: 3, codecs: 'ec-3', baseUrl: `https://media.bilivideo.com/${audio}`}]}}}};
    bridge.navigate(id, nextJoc);
    bridge.force();
    await new Promise(setImmediate);
    const next = bridge.emitted.find(message => message.type === 'manifest' && message.mediaKey.bvid === `BV${id}`);
    assert.equal(next?.candidates[0]?.baseUrl, `https://media.bilivideo.com/${audio}`);
  }
});

test('an embedded JOC payload is not adopted after an initial page without an embedded manifest', async () => {
  const bridge = await createBridge({hasPayload: false, resources: [playurl('A')]});
  bridge.navigate('B', joc);
  bridge.force();
  await new Promise(setImmediate);
  assert.equal(bridge.emitted.filter(message => message.type === 'manifest' && message.mediaKey.bvid === 'BVB').length, 0);
});

test('an observed playurl remains discoverable after Performance Resource Timing evicts it', async () => {
  const bridge = await createBridge();
  bridge.emitResource(playurl('B'));
  bridge.navigate('B', ordinary, []);
  bridge.force();
  await new Promise(setImmediate);
  assert.ok(bridge.fetched.includes(playurl('B')));
});

test('a new ordinary video cannot inherit the previous global playinfo audio', async () => {
  const bridge = await createBridge();
  bridge.navigate('B', joc);
  bridge.force();
  assert.equal(bridge.emitted.filter(message => message.type === 'manifest' && message.mediaKey.bvid === 'BVB').length, 0);
  assert.ok(bridge.emitted.some(message => message.type === 'unavailable' && message.pageUrl.includes('/BVB/')));
});

test('a route change cannot publish the old initial-state identity under the new page URL', async () => {
  const bridge = await createBridge();
  bridge.changeRouteOnly('B');
  bridge.force();
  assert.equal(bridge.emitted.filter(message => message.type === 'manifest' && message.pageUrl.includes('/BVB/')).length, 0);
});

test('a previous video playurl resource is not refetched for the new ordinary video', async () => {
  const bridge = await createBridge();
  bridge.navigate('B', ordinary, [playurl('A')]);
  bridge.force();
  await new Promise(setImmediate);
  assert.equal(bridge.fetched.includes(playurl('A')), false);
  assert.equal(bridge.emitted.filter(message => message.type === 'manifest' && message.mediaKey.bvid === 'BVB').length, 0);
});

test('an authoritative ordinary playurl response wins over stale JOC globals', async () => {
  const bridge = await createBridge();
  bridge.navigate('B', joc, [playurl('B')]);
  bridge.respondWith(() => new Response(JSON.stringify(ordinary)));
  bridge.force();
  await new Promise(setImmediate);
  assert.ok(bridge.fetched.includes(playurl('B')));
  assert.equal(bridge.emitted.filter(message => message.type === 'manifest' && message.mediaKey.bvid === 'BVB').length, 0);
  assert.ok(bridge.emitted.some(message => message.type === 'unavailable' && message.pageUrl.includes('/BVB/')));
});

test('a late old playurl response cannot acquire the next video identity', async () => {
  let finishOld;
  const oldResponse = new Promise(resolve => {finishOld = resolve;});
  const bridge = await createBridge({hasPayload: false, resources: [playurl('A')], response: () => oldResponse});
  bridge.navigate('B', ordinary, [playurl('A'), playurl('B')]);
  bridge.respondWith(() => new Response(JSON.stringify(ordinary)));
  bridge.force();
  finishOld(new Response(JSON.stringify(joc)));
  await new Promise(setImmediate);
  assert.equal(bridge.emitted.filter(message => message.type === 'manifest' && message.mediaKey.bvid === 'BVB').length, 0);
});

test('the next JOC video is accepted only through its matching playurl request', async () => {
  const bridge = await createBridge();
  bridge.navigate('B', joc, [playurl('B')]);
  bridge.respondWith(() => new Response(JSON.stringify({data: {dash: {dolby: {audio: [{id: 1, codecs: 'ec-3', baseUrl: 'https://media.bilivideo.com/new.m4s'}]}}}})));
  bridge.force();
  await new Promise(setImmediate);
  const next = bridge.emitted.find(message => message.type === 'manifest' && message.mediaKey.bvid === 'BVB');
  assert.equal(next?.candidates[0]?.baseUrl, 'https://media.bilivideo.com/new.m4s');
});

test('old media range permissions are removed when navigation leaves the JOC item', async () => {
  const bridge = await createBridge();
  bridge.navigate('B', ordinary);
  bridge.force();
  bridge.range('https://media.bilivideo.com/old.m4s');
  await new Promise(setImmediate);
  assert.equal(bridge.fetched.includes('https://media.bilivideo.com/old.m4s'), false);
});

test('matching request identity can identify the next JOC item while initial state still belongs to the old page', async () => {
  const bridge = await createBridge();
  bridge.changeRouteOnly('B');
  bridge.setResources([`${playurl('B')}&p=1`]);
  bridge.respondWith(() => new Response(JSON.stringify({data: {dash: {dolby: {audio: [{id: 1, codecs: 'ec-3', baseUrl: 'https://media.bilivideo.com/new.m4s'}]}}}})));
  bridge.force();
  await new Promise(setImmediate);
  const next = bridge.emitted.find(message => message.type === 'manifest' && message.mediaKey.bvid === 'BVB');
  assert.equal(next?.mediaKey.aid, 'B');
  assert.equal(next?.candidates[0]?.baseUrl, 'https://media.bilivideo.com/new.m4s');
});

test('request identity for part one cannot identify an ordinary part two while initial state is stale', async () => {
  const bridge = await createBridge();
  bridge.changeRouteOnly('B'); bridge.setResources([playurl('B')]); bridge.force();
  await new Promise(setImmediate);
  const baseline = bridge.emitted.length;
  bridge.setPart(2); bridge.force();
  await new Promise(setImmediate);
  assert.equal(bridge.emitted.slice(baseline).filter(message => message.type === 'manifest').length, 0);
});

for (const hasPayload of [true, false]) {
  test(`returning to an ordinary initial route cannot capture a later JOC bootstrap (initial payload: ${hasPayload})`, async () => {
    const bridge = await createBridge({hasPayload, payload: ordinary, resources: [playurl('A')], response: () => new Response(JSON.stringify(ordinary))});
    await new Promise(setImmediate);
    bridge.navigate('B', joc, [playurl('B')]);
    bridge.respondWith(() => new Response(JSON.stringify(joc)));
    bridge.force(); await new Promise(setImmediate);
    const baseline = bridge.emitted.length;
    bridge.navigate('A', joc, [playurl('A')]);
    bridge.respondWith(() => new Response('', {status: 403}));
    bridge.force(); await new Promise(setImmediate);
    assert.equal(bridge.emitted.slice(baseline).filter(message => message.type === 'manifest').length, 0);
  });
}

test('part two cannot fall back to videoData first-part CID when its page entry is missing', async () => {
  const bridge = await createBridge();
  bridge.navigate('B', joc, [playurl('B')]); bridge.setPart(2); bridge.force();
  await new Promise(setImmediate);
  assert.equal(bridge.emitted.filter(message => message.type === 'manifest' && message.pageUrl.includes('?p=2')).length, 0);
});

test('a known second-part CID accepts its own playurl without requiring a redundant p parameter', async () => {
  const bridge = await createBridge();
  bridge.navigate('B', joc, [playurl('B').replace('cid=B', 'cid=C')]);
  bridge.page.__INITIAL_STATE__.videoData.pages = [{cid: 'B'}, {cid: 'C'}];
  bridge.setPart(2); bridge.force();
  await new Promise(setImmediate);
  const next = bridge.emitted.find(message => message.type === 'manifest' && message.pageUrl.includes('?p=2'));
  assert.equal(next?.mediaKey.cid, 'C');
});

test('an unlabelled resource left by part two must not be assumed to belong to part one', async () => {
  const bridge = await createBridge();
  bridge.changeRouteOnly('B'); bridge.setPart(2); bridge.setResources([playurl('B')]);
  bridge.force(); await new Promise(setImmediate);
  const baseline = bridge.emitted.length;
  bridge.setPart(1); bridge.force(); await new Promise(setImmediate);
  assert.equal(bridge.emitted.slice(baseline).filter(message => message.type === 'manifest').length, 0);
});

test('SPA autoplay or playlist switch discovers a real Bilibili playurl without a p query parameter while initial state stays stale', async () => {
  const bridge = await createBridge();
  bridge.changeRouteOnly('B');
  bridge.respondWith(() => new Response(JSON.stringify({data: {dash: {dolby: {audio: [{id: 1, codecs: 'ec-3', baseUrl: 'https://media.bilivideo.com/next-item.m4s'}]}}}})));
  // Real Bilibili /x/player/wbi/playurl requests never include a p= query parameter and may be evicted from Resource Timing.
  bridge.emitResource(playurl('B'));
  await new Promise(setImmediate);
  const next = bridge.emitted.find(message => message.type === 'manifest' && message.mediaKey.bvid === 'BVB');
  assert.equal(next?.mediaKey.cid, 'B');
  assert.equal(next?.candidates[0]?.baseUrl, 'https://media.bilivideo.com/next-item.m4s');
});

test('a new unlabelled playurl for part two is accepted after switching from part one while initial state stays stale', async () => {
  const bridge = await createBridge();
  bridge.changeRouteOnly('B');
  bridge.emitResource('https://api.bilibili.com/x/player/wbi/playurl?bvid=BVB&avid=B&cid=P1');
  await new Promise(setImmediate);
  bridge.setPart(2);
  bridge.force();
  await new Promise(setImmediate);
  assert.equal(bridge.emitted.filter(message => message.type === 'manifest' && message.pageUrl.includes('?p=2')).length, 0, 'part one playurl must not be reused for part two');
  bridge.respondWith(() => new Response(JSON.stringify({data: {dash: {dolby: {audio: [{id: 1, codecs: 'ec-3', baseUrl: 'https://media.bilivideo.com/part2.m4s'}]}}}})));
  bridge.emitResource('https://api.bilibili.com/x/player/wbi/playurl?bvid=BVB&avid=B&cid=P2');
  await new Promise(setImmediate);
  const part2 = bridge.emitted.find(message => message.type === 'manifest' && message.pageUrl.includes('?p=2'));
  assert.equal(part2?.mediaKey.cid, 'P2');
  assert.equal(part2?.candidates[0]?.baseUrl, 'https://media.bilivideo.com/part2.m4s');
});

test('playurl requests omitting avid or omitting bvid still resolve the next SPA video', async () => {
  const bridge = await createBridge();
  bridge.respondWith(() => new Response(JSON.stringify({data: {dash: {dolby: {audio: [{id: 1, codecs: 'ec-3', baseUrl: 'https://media.bilivideo.com/bv-only.m4s'}]}}}})));
  bridge.changeRouteOnly('17x411w7KC');
  bridge.emitResource('https://api.bilibili.com/x/player/wbi/playurl?bvid=BV17x411w7KC&cid=901');
  await new Promise(setImmediate);
  const bvOnly = bridge.emitted.find(message => message.type === 'manifest' && message.mediaKey.bvid === 'BV17x411w7KC');
  assert.equal(bvOnly?.mediaKey.aid, '170001');
  assert.equal(bvOnly?.mediaKey.cid, '901');

  bridge.respondWith(() => new Response(JSON.stringify({data: {dash: {dolby: {audio: [{id: 1, codecs: 'ec-3', baseUrl: 'https://media.bilivideo.com/aid-only.m4s'}]}}}})));
  bridge.changeRouteOnly('1Q541167Qg');
  bridge.emitResource('https://api.bilibili.com/x/player/playurl?avid=455017605&cid=902');
  await new Promise(setImmediate);
  const aidOnly = bridge.emitted.find(message => message.type === 'manifest' && message.mediaKey.bvid === 'BV1Q541167Qg');
  assert.equal(aidOnly?.mediaKey.aid, '455017605');
  assert.equal(aidOnly?.mediaKey.cid, '902');
});

test('UGC season episode metadata in initial state resolves collection navigation', async () => {
  const bridge = await createBridge();
  bridge.page.__INITIAL_STATE__.videoData.ugc_season = {
    sections: [{episodes: [{bvid: 'BVSeason2', aid: 777, cid: 888}]}],
  };
  bridge.changeRouteOnly('Season2');
  bridge.respondWith(() => new Response(JSON.stringify({data: {dash: {dolby: {audio: [{id: 1, codecs: 'ec-3', baseUrl: 'https://media.bilivideo.com/season2.m4s'}]}}}})));
  bridge.emitResource('https://api.bilibili.com/x/player/wbi/playurl?avid=777&cid=888');
  await new Promise(setImmediate);
  const season = bridge.emitted.find(message => message.type === 'manifest' && message.mediaKey.bvid === 'BVSeason2');
  assert.equal(season?.mediaKey.aid, '777');
  assert.equal(season?.mediaKey.cid, '888');
  assert.equal(season?.candidates[0]?.baseUrl, 'https://media.bilivideo.com/season2.m4s');
});

test('repeated manifest requests on an already-resolved playurl republish without refetching', async () => {
  const bridge = await createBridge({hasPayload: false, resources: [playurl('A')]});
  await new Promise(setImmediate);
  const fetchCountAfterInitial = bridge.fetched.length;
  const emittedCountAfterInitial = bridge.emitted.filter(message => message.type === 'manifest').length;
  bridge.force();
  await new Promise(setImmediate);
  assert.equal(bridge.fetched.length, fetchCountAfterInitial, 'must not redundantly refetch the same resolved playurl');
  assert.equal(bridge.emitted.filter(message => message.type === 'manifest').length, emittedCountAfterInitial + 1, 'must immediately republish the resolved manifest');
});

test('list pages (/list/ml* and /list/watchlater) discover playurl manifests and detect item switches', async () => {
  const bridge = await createBridge({hasPayload: false});
  bridge.respondWith(() => new Response(JSON.stringify({data: {dash: {dolby: {audio: [{id: 1, codecs: 'ec-3', baseUrl: 'https://media.bilivideo.com/list-ml.m4s'}]}}}})));
  bridge.setHref('https://www.bilibili.com/list/ml1483993156?oid=170001&bvid=BV17x411w7KC');
  bridge.emitResource('https://api.bilibili.com/x/player/wbi/playurl?bvid=BV17x411w7KC&avid=170001&cid=501');
  await new Promise(setImmediate);
  const ml = bridge.emitted.find(message => message.type === 'manifest' && message.mediaKey.bvid === 'BV17x411w7KC');
  assert.equal(ml?.mediaKey.cid, '501');
  assert.equal(ml?.candidates[0]?.baseUrl, 'https://media.bilivideo.com/list-ml.m4s');

  bridge.respondWith(() => new Response(JSON.stringify({data: {dash: {dolby: {audio: [{id: 1, codecs: 'ec-3', baseUrl: 'https://media.bilivideo.com/list-wl-1.m4s'}]}}}})));
  bridge.setHref('https://www.bilibili.com/list/watchlater?watchlater_cfg=%7B%22viewed%22%3A0%7D&oid=455017605&bvid=BV1Q541167Qg');
  bridge.emitResource('https://api.bilibili.com/x/player/wbi/playurl?bvid=BV1Q541167Qg&avid=455017605&cid=502');
  await new Promise(setImmediate);
  const wl1 = bridge.emitted.find(message => message.type === 'manifest' && message.mediaKey.bvid === 'BV1Q541167Qg');
  assert.equal(wl1?.mediaKey.cid, '502');

  // Switch item on the exact same /list/watchlater pathname with only oid query param and bvid-only playurl.
  bridge.respondWith(() => new Response(JSON.stringify({data: {dash: {dolby: {audio: [{id: 1, codecs: 'ec-3', baseUrl: 'https://media.bilivideo.com/list-wl-2.m4s'}]}}}})));
  bridge.setHref('https://www.bilibili.com/list/watchlater?oid=170001');
  bridge.emitResource('https://api.bilibili.com/x/player/wbi/playurl?bvid=BV17x411w7KC&cid=503');
  await new Promise(setImmediate);
  const wl2 = bridge.emitted.filter(message => message.type === 'manifest' && message.mediaKey.cid === '503').at(-1);
  assert.equal(wl2?.mediaKey.bvid, 'BV17x411w7KC');
  assert.equal(wl2?.candidates[0]?.baseUrl, 'https://media.bilivideo.com/list-wl-2.m4s');
});

test('a bare list route does not guess current audio from stale state or recent requests', async () => {
  for (const state of ['stale', 'empty']) {
    const bridge = await createBridge({href: 'https://www.bilibili.com/list/watchlater', hasPayload: false});
    if (state === 'empty') bridge.page.__INITIAL_STATE__ = {};
    const a = 'https://api.bilibili.com/x/player/wbi/playurl?bvid=BV17x411w7KC&cid=601&avid=170001';
    const b = 'https://api.bilibili.com/x/player/wbi/playurl?bvid=BV1Q541167Qg&cid=602&avid=455017605';
    bridge.emitResource(a);
    bridge.emitResource(b);
    bridge.force();
    await new Promise(setImmediate);
    assert.equal(bridge.debug().pageIdentity, null);
    assert.equal(bridge.emitted.filter(message => message.type === 'manifest').length, 0);
    assert.equal(bridge.fetched.length, 0);

    bridge.setHref('https://www.bilibili.com/list/watchlater?bvid=BV17x411w7KC');
    bridge.force();
    await new Promise(setImmediate);
    assert.equal(bridge.debug().pageIdentity, 'BV17x411w7KC:170001:601');
    assert.equal(bridge.emitted.filter(message => message.type === 'manifest').at(-1)?.mediaKey.cid, '601');
  }
});

test('leaving an explicit list item for a bare list releases the previous identity', async () => {
  const bridge = await createBridge({href: 'https://www.bilibili.com/list/watchlater?bvid=BV17x411w7KC', hasPayload: false});
  bridge.emitResource('https://api.bilibili.com/x/player/wbi/playurl?bvid=BV17x411w7KC&cid=601');
  await new Promise(setImmediate);
  assert.equal(bridge.debug().pageIdentity, 'BV17x411w7KC:170001:601');
  bridge.setHref('https://www.bilibili.com/list/watchlater');
  bridge.force();
  await new Promise(setImmediate);
  assert.equal(bridge.debug().pageIdentity, null);
  assert.equal(bridge.debug().resolvedManifestIdentity, null);
  assert.equal(bridge.emitted.at(-1)?.type, 'unavailable');
});

test('equivalent AV/BV list IDs retain the same part but never reuse its CID for another part', async () => {
  for (const [first, alias] of [['oid=170001', 'bvid=BV17x411w7KC'], ['bvid=BV17x411w7KC', 'oid=170001']]) {
    const bridge = await createBridge({href: `https://www.bilibili.com/list/watchlater?${first}&p=1`, hasPayload: false});
    bridge.page.__INITIAL_STATE__ = {};
    bridge.emitResource('https://api.bilibili.com/x/player/wbi/playurl?bvid=BV17x411w7KC&cid=501');
    await new Promise(setImmediate);
    assert.equal(bridge.debug().pageIdentity, 'BV17x411w7KC:170001:501');
    bridge.setHref(`https://www.bilibili.com/list/watchlater?${alias}&p=1`);
    bridge.force();
    await new Promise(setImmediate);
    assert.equal(bridge.debug().pageIdentity, 'BV17x411w7KC:170001:501');

    bridge.setHref(`https://www.bilibili.com/list/watchlater?${alias}&p=2`);
    bridge.force();
    await new Promise(setImmediate);
    assert.equal(bridge.debug().pageIdentity, null);
    assert.equal(bridge.debug().resolvedManifestIdentity, null);
    bridge.emitResource('https://api.bilibili.com/x/player/wbi/playurl?bvid=BV17x411w7KC&cid=502');
    await new Promise(setImmediate);
    assert.equal(bridge.debug().pageIdentity, 'BV17x411w7KC:170001:502');
    assert.equal(bridge.emitted.filter(message => message.type === 'manifest').at(-1)?.mediaKey.cid, '502');
  }
});
