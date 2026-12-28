// pattern: Imperative Shell

(function (): void {

type MainBridgeCandidate = {
  readonly id: string;
  readonly source: 'dolby' | 'ec-3';
  readonly codecs: string | null;
  readonly mimeType: string | null;
  readonly bandwidth: number | null;
  readonly baseUrl: string;
  readonly backupUrls: ReadonlyArray<string>;
};

type MainBridgePageState = {
  readonly bvid: string;
  readonly aid: string;
  readonly cid: string;
};

type MainBridgeManifest = Readonly<{
  readonly identity: MainBridgePageState;
  readonly routeKey: string;
  readonly candidates: ReadonlyArray<MainBridgeCandidate>;
}>;

type ObservedManifestResource = {
  readonly url: string;
  readonly observedRouteKey: string;
  readonly observedRouteVideo: string | null;
  claimedRouteKey: string | null;
  claimedRouteVideo: string | null;
};

const PAGE_ORIGIN = 'https://www.bilibili.com';
const API_ORIGIN = 'https://api.bilibili.com';
const BRIDGE_SOURCE = 'openjoc-bilibili';
const AKAMAI_HOST_PATTERN = /^upos-[a-z0-9-]+\.akamaized\.net$/;
const BV_XOR_CODE = 23442827791579n;
const BV_MASK_CODE = 2251799813685247n;
const BV_BASE = 58n;
const BV_ALPHABET = 'FcwAPNKTMug3GV5Lj7EJnHpWsx4tb8haYeviqBz6rkCy12mUSDQX9RdoZf';
let lastManifestUrl: string | null = null;
let lastPageManifestFingerprint: string | null = null;
const initialRouteKey = pageRouteKey();
let observedRouteKey = initialRouteKey;
let observedMediaKey: string | null = null;
let bootstrapManifest: MainBridgeManifest | null = null;
let canCaptureBootstrap = true;
let initialEmbeddedFingerprint: string | null = null;
let resolvedManifest: MainBridgeManifest | null = null;
let pendingManifest: Readonly<{url: string; abort: AbortController}> | null = null;
const knownMediaUrls = new Set<string>();
const observedManifestResources: Array<ObservedManifestResource> = [];
const observedManifestUrlMap = new Map<string, ObservedManifestResource>();
const MAX_OBSERVED_MANIFEST_URLS = 100;
const bridgeTrace: Array<Readonly<Record<string, unknown>>> = [];

function isManifestResourceUrl(value: string): boolean {
  if (!value.includes('/x/player/')) return false;
  try {
    const url = new URL(value);
    return url.origin === API_ORIGIN && (url.pathname === '/x/player/wbi/playurl' || url.pathname === '/x/player/playurl');
  } catch {
    return false;
  }
}

function routeVideoFromUrl(url: URL): string | null {
  const videoMatch = url.pathname.match(/^\/video\/([^/]+)/)?.[1];
  if (videoMatch !== undefined) return videoMatch;
  if (url.pathname.startsWith('/list/')) {
    const bvid = url.searchParams.get('bvid');
    if (nonEmptyString(bvid)) return bvid;
    const oid = url.searchParams.get('oid');
    if (nonEmptyString(oid) && /^\d+$/.test(oid)) return `av${oid}`;
  }
  return null;
}

function bvToAid(bvid: string): string | null {
  if (!/^BV1[0-9A-Za-z]{9}$/.test(bvid)) return null;
  const chars = [...bvid];
  [chars[3], chars[9]] = [chars[9]!, chars[3]!];
  [chars[4], chars[7]] = [chars[7]!, chars[4]!];
  let value = 0n;
  for (const char of chars.slice(3)) {
    const digit = BV_ALPHABET.indexOf(char);
    if (digit < 0) return null;
    value = value * BV_BASE + BigInt(digit);
  }
  const aid = (value & BV_MASK_CODE) ^ BV_XOR_CODE;
  return aid > 0n ? aid.toString() : null;
}

function rememberManifestResource(value: string): boolean {
  if (!isManifestResourceUrl(value) || observedManifestUrlMap.has(value)) return false;
  const currentUrl = new URL(location.href);
  const entry: ObservedManifestResource = {
    url: value,
    observedRouteKey: pageRouteKey(),
    observedRouteVideo: routeVideoFromUrl(currentUrl),
    claimedRouteKey: null,
    claimedRouteVideo: null,
  };
  observedManifestUrlMap.set(value, entry);
  observedManifestResources.push(entry);
  if (observedManifestResources.length > MAX_OBSERVED_MANIFEST_URLS) {
    const removed = observedManifestResources.shift();
    if (removed !== undefined) observedManifestUrlMap.delete(removed.url);
  }
  return true;
}

function claimObservedManifestResource(value: string, routeKey: string, routeVideo: string | null): void {
  const entry = observedManifestUrlMap.get(value);
  if (entry === undefined || routeVideo === null || entry.claimedRouteVideo !== null) return;
  entry.claimedRouteKey = routeKey;
  entry.claimedRouteVideo = routeVideo;
}

function describePlayurlResources(names: ReadonlyArray<string>, identity: MainBridgePageState | null): Array<Readonly<Record<string, unknown>>> {
  const result: Array<Readonly<Record<string, unknown>>> = [];
  for (const name of names.slice().reverse()) {
    try {
      const url = new URL(name);
      if (url.origin !== API_ORIGIN || !url.pathname.includes('/player/')) continue;
      result.push({
        pathname: url.pathname,
        bvid: url.searchParams.get('bvid'),
        aid: url.searchParams.get('avid') ?? url.searchParams.get('aid'),
        cid: url.searchParams.get('cid'),
        isCurrentPlayurl: url.pathname === '/x/player/wbi/playurl' || url.pathname === '/x/player/playurl',
        matchesPageIdentity: identity !== null && isCurrentManifestUrl(name, identity),
      });
      if (result.length >= 20) break;
    } catch {
      // Ignore malformed resource names in diagnostics.
    }
  }
  return result;
}

function recentPlayurlResources(identity: MainBridgePageState | null): Array<Readonly<Record<string, unknown>>> {
  return describePlayurlResources(performance.getEntriesByType('resource').map((resource) => resource.name), identity);
}

function observeManifestResources(): void {
  performance.getEntriesByType('resource').forEach((resource) => rememberManifestResource(resource.name));
  if (typeof PerformanceObserver === 'undefined') return;
  try {
    const observer = new PerformanceObserver((list): void => {
      let addedManifest = false;
      list.getEntries().forEach((entry) => {
        if (rememberManifestResource(entry.name)) addedManifest = true;
      });
      updateBridgeDebug('resource-observed', {observedBatchSize: list.getEntries().length});
      if (addedManifest) scan();
    });
    observer.observe({type: 'resource', buffered: true});
  } catch {
    // Resource Timing observation is optional; periodic scans remain available.
  }
}

function updateBridgeDebug(event: string, details: Readonly<Record<string, unknown>> = {}): void {
  const traceEntry = {atMs: Math.round(performance.now()), event, ...details};
  if (event !== 'scan' && event !== 'scan-awaiting-manifest') bridgeTrace.push(traceEntry);
  if (bridgeTrace.length > 30) bridgeTrace.shift();
  const root = document.documentElement;
  if (root === null) return;
  const identity = pageState();
  const embeddedCandidates = candidatesFromPayload(pagePlayinfo());
  root.dataset.openjocBridgeDebug = JSON.stringify({
    schemaVersion: 1,
    currentUrl: location.href,
    routeKey: pageRouteKey(),
    initialRouteKey,
    observedRouteKey,
    pageIdentity: mediaKey(identity),
    observedMediaKey,
    lastManifestUrl,
    pendingManifestUrl: pendingManifest?.url ?? null,
    resolvedManifestIdentity: resolvedManifest === null ? null : mediaKey(resolvedManifest.identity),
    resolvedManifestRouteKey: resolvedManifest?.routeKey ?? null,
    resolvedCandidateCount: resolvedManifest?.candidates.length ?? null,
    bootstrapManifestIdentity: bootstrapManifest === null ? null : mediaKey(bootstrapManifest.identity),
    embeddedCandidateCount: embeddedCandidates.length,
    embeddedFingerprintChanged: initialEmbeddedFingerprint === null ? null : candidatesFingerprint(embeddedCandidates) !== initialEmbeddedFingerprint,
    canCaptureBootstrap,
    resourceCount: performance.getEntriesByType('resource').length,
    playurlResources: recentPlayurlResources(identity),
    observedManifestResourceCount: observedManifestResources.length,
    cachedPlayurlResources: describePlayurlResources(observedManifestResources.map((entry) => entry.url), identity),
    lastMeaningfulEvent: bridgeTrace.at(-1)?.event ?? null,
    knownMediaUrlCount: knownMediaUrls.size,
    event,
    trace: bridgeTrace,
  });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function property(value: Record<string, unknown> | null, key: string): unknown {
  return value !== null && Object.hasOwn(value, key) ? value[key] : null;
}

function record(value: unknown): Record<string, unknown> | null {
  return isRecord(value) ? value : null;
}

function nonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

function stringValue(first: unknown, second: unknown): string | null {
  return nonEmptyString(first) ? first : nonEmptyString(second) ? second : null;
}

function identifierValue(first: unknown, second: unknown): string | null {
  if (nonEmptyString(first)) return first;
  if (typeof first === 'number' && Number.isSafeInteger(first) && first >= 0) return String(first);
  if (nonEmptyString(second)) return second;
  return typeof second === 'number' && Number.isSafeInteger(second) && second >= 0 ? String(second) : null;
}

function arrayValue(value: unknown): ReadonlyArray<unknown> {
  return Array.isArray(value) ? value : [];
}

function pageRouteKey(): string {
  const url = new URL(location.href);
  const pathname = url.pathname.replace(/\/+$/, '');
  const part = url.searchParams.get('p') ?? '1';
  if (pathname.startsWith('/list/')) {
    return `${pathname}:v=${routeVideoFromUrl(url) ?? ''}:p=${part}`;
  }
  return `${pathname}:p=${part}`;
}

function mediaKey(identity: MainBridgePageState | null): string | null {
  return identity === null ? null : `${identity.bvid}:${identity.aid}:${identity.cid}`;
}

function routeMatchesVideo(routeVideo: string | null, bvid: string | null, aid: string | null): boolean {
  if (routeVideo === null) return false;
  if (bvid !== null && routeVideo === bvid) return true;
  return aid !== null && routeVideo.toLowerCase() === `av${aid}`;
}

function seasonEpisodeState(
  root: Record<string, unknown> | null,
  videoData: Record<string, unknown> | null,
  routeVideo: string | null,
  part: number,
): MainBridgePageState | null {
  if (routeVideo === null) return null;
  const sectionContainers = [
    record(property(videoData, 'ugc_season')),
    record(property(root, 'sectionsInfo')),
  ];
  for (const container of sectionContainers) {
    for (const rawSection of arrayValue(property(container, 'sections'))) {
      const section = record(rawSection);
      for (const rawEpisode of arrayValue(property(section, 'episodes'))) {
        const episode = record(rawEpisode);
        const arc = record(property(episode, 'arc'));
        const bvid = stringValue(property(episode, 'bvid'), property(arc, 'bvid'));
        const aid = identifierValue(property(episode, 'aid'), property(arc, 'aid'));
        if (!routeMatchesVideo(routeVideo, bvid, aid)) continue;
        const pages = arrayValue(property(episode, 'pages'));
        const selectedPage = record(pages[part - 1]);
        const singlePage = record(property(episode, 'page'));
        const firstPartCid = identifierValue(property(record(pages[0]), 'cid'), identifierValue(property(singlePage, 'cid'), property(episode, 'cid')));
        if (part > 1 && identifierValue(property(selectedPage, 'cid'), null) === null) {
          return requestIdentityForRoute(routeVideo, firstPartCid);
        }
        const cid = identifierValue(property(selectedPage, 'cid'), firstPartCid);
        if (bvid !== null && aid !== null && cid !== null) return {bvid, aid, cid};
      }
    }
  }
  return null;
}

function requestIdentityForRoute(routeVideo: string | null, knownFirstPartCid: string | null = null, allowBareRoute = false): MainBridgePageState | null {
  if (routeVideo === null && !allowBareRoute) return null;
  performance.getEntriesByType('resource').forEach((resource) => rememberManifestResource(resource.name));
  const currentRouteKey = pageRouteKey();
  const currentPart = new URL(location.href).searchParams.get('p') ?? '1';
  const currentPartNumber = Number(currentPart);
  const routeAid = routeVideo === null ? null : (routeVideo.toLowerCase().startsWith('av') ? routeVideo.slice(2) : bvToAid(routeVideo));
  for (const entry of observedManifestResources.slice().reverse()) {
    try {
      const url = new URL(entry.url);
      const resourcePart = url.searchParams.get('p');
      if (resourcePart !== null && resourcePart !== currentPart) continue;
      const rawBvid = url.searchParams.get('bvid');
      const rawAid = url.searchParams.get('avid') ?? url.searchParams.get('aid');
      const cid = url.searchParams.get('cid');
      if (!nonEmptyString(cid)) continue;
      if (routeVideo === null) {
        if (entry.observedRouteKey !== currentRouteKey) continue;
      } else {
        const matchesBvid = nonEmptyString(rawBvid) && rawBvid === routeVideo;
        const matchesAid = nonEmptyString(rawAid) && (routeVideo.toLowerCase() === `av${rawAid}` || (rawBvid === null && routeAid === rawAid));
        const matchesConvertedBvid = nonEmptyString(rawBvid) && routeAid !== null && bvToAid(rawBvid) === routeAid;
        if (!matchesBvid && !matchesAid && !matchesConvertedBvid) continue;
        if (resourcePart === null) {
          if (knownFirstPartCid !== null && Number.isSafeInteger(currentPartNumber) && currentPartNumber > 1 && cid === knownFirstPartCid) {
            continue;
          }
          const associatedVideo = entry.claimedRouteVideo ?? entry.observedRouteVideo;
          const associatedRouteKey = entry.claimedRouteKey ?? entry.observedRouteKey;
          if (associatedVideo === routeVideo && associatedRouteKey !== currentRouteKey) continue;
        }
      }
      const bvid = nonEmptyString(rawBvid) ? rawBvid : (routeVideo ?? (nonEmptyString(rawAid) ? `av${rawAid}` : null));
      const aid = nonEmptyString(rawAid) ? rawAid : (routeAid ?? (nonEmptyString(rawBvid) ? bvToAid(rawBvid) : null) ?? bvid);
      if (bvid === null || aid === null) continue;
      const identity = {bvid, aid, cid};
      if (isCurrentManifestUrl(entry.url, identity)) return identity;
    } catch {
      // Ignore non-playurl resource names.
    }
  }
  return null;
}

function pageState(): MainBridgePageState | null {
  const pageWindow = window as Window & {readonly __INITIAL_STATE__?: unknown; readonly __playinfo__?: unknown};
  const root = record(pageWindow.__INITIAL_STATE__);
  const videoData = record(property(root, 'videoData'));
  const bvid = stringValue(property(videoData, 'bvid'), property(root, 'bvid'));
  const aid = identifierValue(property(videoData, 'aid'), property(root, 'aid'));
  const pageUrl = new URL(location.href);
  const routeVideo = routeVideoFromUrl(pageUrl);
  const part = Number(pageUrl.searchParams.get('p') ?? '1');
  if (!Number.isSafeInteger(part) || part < 1) return null;
  const isBareListRoute = pageUrl.pathname.startsWith('/list/') && routeVideo === null;
  if (!routeMatchesVideo(routeVideo, bvid, aid) && !(isBareListRoute && bvid !== null && aid !== null)) {
    return seasonEpisodeState(root, videoData, routeVideo, part) ?? requestIdentityForRoute(routeVideo, null, isBareListRoute);
  }
  const selectedPage = record(arrayValue(property(videoData, 'pages'))[part - 1]);
  const firstPartCid = identifierValue(property(videoData, 'cid'), property(root, 'cid'));
  if (part > 1 && identifierValue(property(selectedPage, 'cid'), null) === null) return requestIdentityForRoute(routeVideo ?? bvid, firstPartCid);
  const cid = identifierValue(property(selectedPage, 'cid'), firstPartCid);
  if (bvid !== null && aid !== null && cid !== null) return {bvid, aid, cid};
  return isBareListRoute ? requestIdentityForRoute(null, null, true) : null;
}

function pagePlayinfo(): unknown {
  const pageWindow = window as Window & {readonly __playinfo__?: unknown};
  return pageWindow.__playinfo__;
}

function manifestUrl(identity: MainBridgePageState): string | null {
  performance.getEntriesByType('resource').forEach((resource) => rememberManifestResource(resource.name));
  const entry = observedManifestResources.slice().reverse().find((resource) => isCurrentManifestUrl(resource.url, identity));
  return entry?.url ?? null;
}

function emit(message: Readonly<Record<string, unknown>>): void {
  updateBridgeDebug('emit', {messageType: message.type});
  window.postMessage(message, PAGE_ORIGIN);
}

function candidatesFromPayload(payload: unknown): ReadonlyArray<MainBridgeCandidate> {
  const root = record(payload);
  const data = record(property(root, 'data'));
  const dash = record(property(data, 'dash'));
  const result: Array<MainBridgeCandidate> = [];
  const seen = new Set<string>();
  collect(arrayValue(property(record(property(dash, 'dolby')), 'audio')), 'dolby', result, seen);
  collect(arrayValue(property(dash, 'audio')), 'ec-3', result, seen);
  collect(arrayValue(property(record(property(data, 'dolby')), 'audio')), 'dolby', result, seen);
  return result;
}

function candidatesFingerprint(candidates: ReadonlyArray<MainBridgeCandidate>): string {
  return candidates.map((candidate) => `${candidate.source}:${candidate.id}:${candidate.baseUrl}`).join('|');
}

function isCurrentManifest(manifest: MainBridgeManifest): boolean {
  return manifest.routeKey === pageRouteKey() && mediaKey(manifest.identity) === mediaKey(pageState());
}

function publishManifest(manifest: MainBridgeManifest, force = false): void {
  if (!isCurrentManifest(manifest)) return;
  const fingerprint = `${mediaKey(manifest.identity)}|${candidatesFingerprint(manifest.candidates)}`;
  if (!force && fingerprint === lastPageManifestFingerprint) return;
  lastPageManifestFingerprint = fingerprint;
  knownMediaUrls.clear();
  if (manifest.candidates.length === 0) {
    emitUnavailable('JOC stream unavailable for the current Bilibili session');
    return;
  }
  manifest.candidates.forEach((candidate) => {
    knownMediaUrls.add(candidate.baseUrl);
    candidate.backupUrls.forEach((url) => knownMediaUrls.add(url));
  });
  emit({source: BRIDGE_SOURCE, type: 'manifest', pageOrigin: PAGE_ORIGIN, pageUrl: location.href, mediaKey: manifest.identity, candidates: manifest.candidates});
}

function emitUnavailable(reason: string): void {
  knownMediaUrls.clear();
  emit({source: BRIDGE_SOURCE, type: 'unavailable', pageOrigin: PAGE_ORIGIN, pageUrl: location.href, reason});
}

function currentBootstrap(identity: MainBridgePageState): MainBridgeManifest | null {
  // __playinfo__ has no reliable identity and can survive SPA navigation unchanged.
  // Capture only the original document's bootstrap, never relabel it for another item.
  if (pageRouteKey() !== initialRouteKey) return null;
  if (bootstrapManifest === null) {
    if (!canCaptureBootstrap) return null;
    const payload = pagePlayinfo();
    const data = record(property(record(payload), 'data'));
    if (record(property(data, 'dash')) === null && record(property(data, 'dolby')) === null) return null;
    const candidates = candidatesFromPayload(payload);
    bootstrapManifest = {identity, routeKey: initialRouteKey, candidates};
    if (candidates.length > 0) initialEmbeddedFingerprint = candidatesFingerprint(candidates);
  }
  return isCurrentManifest(bootstrapManifest) ? bootstrapManifest : null;
}

function currentEmbeddedManifest(identity: MainBridgePageState, routeKey: string): MainBridgeManifest | null {
  if (routeKey === initialRouteKey || canCaptureBootstrap || initialEmbeddedFingerprint === null) return null;
  const candidates = candidatesFromPayload(pagePlayinfo());
  if (candidates.length === 0 || candidatesFingerprint(candidates) === initialEmbeddedFingerprint) return null;
  return {identity, routeKey, candidates};
}

function collect(
  values: ReadonlyArray<unknown>,
  source: 'dolby' | 'ec-3',
  result: Array<MainBridgeCandidate>,
  seen: Set<string>,
): void {
  values.forEach((value, index) => {
    const candidate = record(value);
    const baseUrl = stringValue(property(candidate, 'baseUrl'), property(candidate, 'base_url'));
    const codecs = stringValue(property(candidate, 'codecs'), null);
    if (baseUrl === null || (source === 'ec-3' && !(codecs?.toLowerCase().includes('ec-3') ?? false))) return;
    const rawId = property(candidate, 'id');
    const id = nonEmptyString(rawId)
      ? rawId
      : typeof rawId === 'number' && Number.isSafeInteger(rawId)
        ? String(rawId)
        : `${source}-${index}`;
    const key = `${source}:${id}:${baseUrl}`;
    if (seen.has(key)) return;
    seen.add(key);
    const rawBackup = property(candidate, 'backupUrl') ?? property(candidate, 'backup_url');
    result.push({
      id,
      source,
      codecs,
      mimeType: stringValue(property(candidate, 'mimeType'), property(candidate, 'mime_type')),
      bandwidth: typeof property(candidate, 'bandwidth') === 'number' && Number.isFinite(property(candidate, 'bandwidth')) ? property(candidate, 'bandwidth') as number : null,
      baseUrl,
      backupUrls: arrayValue(rawBackup).filter((url): url is string => typeof url === 'string'),
    });
  });
}

function isCurrentManifestUrl(value: string, identity: MainBridgePageState): boolean {
  try {
    const url = new URL(value);
    const bvid = url.searchParams.get('bvid');
    const aid = url.searchParams.get('avid') ?? url.searchParams.get('aid');
    return isManifestResourceUrl(value)
      && url.searchParams.get('cid') === identity.cid
      && (bvid === null || bvid === identity.bvid)
      && (aid === null || aid === identity.aid);
  } catch {
    return false;
  }
}

function isAllowedMediaRangeMessage(value: Record<string, unknown>): boolean {
  if (resolvedManifest === null || !isCurrentManifest(resolvedManifest)) return false;
  if (value.source !== 'openjoc-content' || value.type !== 'fetch-media-range' || !nonEmptyString(value.requestId) || !nonEmptyString(value.url) || !Number.isSafeInteger(value.start) || !Number.isSafeInteger(value.end)) return false;
  const start = value.start as number;
  const end = value.end as number;
  try {
    const url = new URL(value.url as string);
    return knownMediaUrls.has(value.url as string) && url.protocol === 'https:' && url.username === '' && url.password === ''
      && (url.hostname === 'bilivideo.com' || url.hostname.endsWith('.bilivideo.com') || AKAMAI_HOST_PATTERN.test(url.hostname))
      && url.pathname.toLowerCase().endsWith('.m4s') && start >= 0 && end >= start && end - start + 1 <= 4 * 1024 * 1024;
  } catch {
    return false;
  }
}

async function fetchManifest(url: string, identity: MainBridgePageState): Promise<void> {
  if (pendingManifest?.url === url || !isCurrentManifestUrl(url, identity)) return;
  pendingManifest?.abort.abort();
  const request = {url, abort: new AbortController()};
  const routeKey = pageRouteKey();
  pendingManifest = request;
  updateBridgeDebug('manifest-requested', {url, identity: mediaKey(identity), requestRouteKey: routeKey});
  const isCurrentRequest = (): boolean => pendingManifest === request && !request.abort.signal.aborted
    && routeKey === pageRouteKey() && mediaKey(identity) === mediaKey(pageState());
  try {
    const response = await fetch(url, {credentials: 'include', signal: request.abort.signal});
    if (!response.ok) throw new Error(`playback manifest returned status ${response.status}`);
    const payload: unknown = await response.json();
    if (!isCurrentRequest()) return;
    // A successful AAC-only response is authoritative; never fall back to old JOC globals.
    resolvedManifest = {identity, routeKey, candidates: candidatesFromPayload(payload)};
    updateBridgeDebug('manifest-response', {url, identity: mediaKey(identity), candidateCount: resolvedManifest.candidates.length});
    if (canCaptureBootstrap && routeKey === initialRouteKey && bootstrapManifest === null) bootstrapManifest = resolvedManifest;
    publishManifest(resolvedManifest, true);
  } catch (error: unknown) {
    if (!isCurrentRequest()) return;
    updateBridgeDebug('manifest-error', {url, identity: mediaKey(identity), reason: error instanceof Error ? error.message : String(error)});
    const fallback = resolvedManifest ?? currentBootstrap(identity);
    if (fallback !== null && isCurrentManifest(fallback)) {
      resolvedManifest = fallback;
      publishManifest(fallback, true);
    } else emitUnavailable(error instanceof Error ? error.message : 'failed to read the current Bilibili playback manifest');
  } finally {
    if (pendingManifest === request) pendingManifest = null;
  }
}

function scan(force = false): void {
  const routeKey = pageRouteKey();
  const identity = pageState();
  const identityKey = mediaKey(identity);
  if (routeKey !== observedRouteKey || identityKey !== observedMediaKey) {
    const previousRouteKey = observedRouteKey;
    const previousMediaKey = observedMediaKey;
    const hadMedia = previousMediaKey !== null || routeKey !== previousRouteKey;
    if (hadMedia) canCaptureBootstrap = false;
    observedRouteKey = routeKey;
    observedMediaKey = identityKey;
    pendingManifest?.abort.abort();
    pendingManifest = null;
    resolvedManifest = null;
    lastManifestUrl = null;
    lastPageManifestFingerprint = null;
    knownMediaUrls.clear();
    updateBridgeDebug('media-identity-changed', {previousRouteKey, previousMediaKey, nextRouteKey: routeKey, nextMediaKey: identityKey});
    if (hadMedia) emitUnavailable('waiting for the current Bilibili media identity');
  }
  if (identity === null) {
    updateBridgeDebug('scan-without-identity', {force});
    return;
  }
  const bootstrap = currentBootstrap(identity);
  const next = manifestUrl(identity);
  if (next !== null) claimObservedManifestResource(next, routeKey, routeVideoFromUrl(new URL(location.href)));
  const alreadyResolvedCurrentUrl = next !== null && next === lastManifestUrl && resolvedManifest !== null && isCurrentManifest(resolvedManifest);
  if (next !== null && !alreadyResolvedCurrentUrl && (force || next !== lastManifestUrl)) {
    lastManifestUrl = next;
    updateBridgeDebug('scan-found-playurl', {force, url: next, identity: identityKey});
    void fetchManifest(next, identity);
    return;
  }
  if (pendingManifest !== null) {
    updateBridgeDebug('scan-awaiting-manifest', {force});
    return;
  }
  const manifest = resolvedManifest ?? bootstrap ?? currentEmbeddedManifest(identity, routeKey);
  if (manifest !== null) {
    resolvedManifest = manifest;
    publishManifest(manifest, force);
  }
  updateBridgeDebug('scan', {force});
}

window.addEventListener('message', (event: MessageEvent<unknown>): void => {
  if (event.source !== window || !isRecord(event.data)) return;
  if (event.data.source === 'openjoc-content' && event.data.type === 'request-manifest') {
    scan(true);
    return;
  }
  if (!isAllowedMediaRangeMessage(event.data)) return;
  const requestId = event.data.requestId as string;
  const url = event.data.url as string;
  const start = event.data.start as number;
  const end = event.data.end as number;
  void (async (): Promise<void> => {
    try {
      const response = await fetch(url, {credentials: 'omit', headers: {Range: `bytes=${start}-${end}`}, referrer: location.href, referrerPolicy: 'no-referrer-when-downgrade'});
      const contentRange = response.headers.get('content-range');
      const buffer = response.status === 206 ? await response.arrayBuffer() : new ArrayBuffer(0);
      const message = {source: BRIDGE_SOURCE, type: 'media-range-response', pageOrigin: PAGE_ORIGIN, pageUrl: location.href, requestId, status: response.status, contentRange, error: null, buffer};
      window.postMessage(message, PAGE_ORIGIN, buffer.byteLength === 0 ? [] : [buffer]);
    } catch (error: unknown) {
      const message = {source: BRIDGE_SOURCE, type: 'media-range-response', pageOrigin: PAGE_ORIGIN, pageUrl: location.href, requestId, status: 0, contentRange: null, error: error instanceof Error ? error.message : 'page-context CMAF range fetch failed', buffer: new ArrayBuffer(0)};
      window.postMessage(message, PAGE_ORIGIN);
    }
  })();
});

observeManifestResources();
window.setInterval((): void => scan(), 1_000);
scan();
})();
