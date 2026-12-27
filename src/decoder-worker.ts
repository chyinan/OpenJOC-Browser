// pattern: Imperative Shell

import {loadOpenJocWasm, WasmDecoderClient, type WasmDecoderStatus} from './wasm-bindings.js';
import {isCurrentGeneration} from './generation.js';
import {DecoderGenerationSlot} from './decoder-generation.js';
import {cmafDecodeQueueBudgetMs, shouldWaitForCmafAudioBudget} from './decode-backpressure.js';
import {MAX_INPUT_FILE_BYTES, type WorkerCommand, type WorkerMessage} from './worker-protocol.js';
import {type RendererMode} from './extension-protocol.js';
import {DEFAULT_HRTF_PRESET, hrtfRendererCacheKey, type HrtfSelection} from './hrtf-presets.js';

const workerScope: DedicatedWorkerGlobalScope = self as unknown as DedicatedWorkerGlobalScope;
const CHUNK_BYTES = 64 * 1024;
const MAX_DECODE_QUEUE_MS = 1_000;

const decoderSlot = new DecoderGenerationSlot<WasmDecoderClient>(
  async (signal: AbortSignal, loadingGeneration: number): Promise<WasmDecoderClient> => loadOpenJocWasm(
    new URL('./wasm/openjoc_wasm.wasm', import.meta.url),
    {dialnormMode, renderer: rendererMode, hrtf: hrtfPreset, hrtfRevision},
    {
      signal,
      onHrtfLoadStage: (stage): void => postMessage({type: 'hrtf-load-state', generation: loadingGeneration, stage}),
    },
  ),
  (decoder): void => decoder.destroy(),
);
let isPaused = false;
let queuedAudioMs = 0;
let minOutputPtsSamples = 0;
let playbackRate = 1;
let generation = 0;
let pcmSequence = 0;
let acceptedSequence = 0;
let wakeResolver: (() => void) | null = null;
let decoderMode: string | null = null;
let dialnormMode: 'calibrated' | 'unity' = 'calibrated';
let rendererMode: RendererMode = 'stereo';
let hrtfPreset: HrtfSelection = DEFAULT_HRTF_PRESET;
let hrtfRevision: string | null = null;
let cmafCommandTail: Promise<void> = Promise.resolve();

function postMessage(message: WorkerMessage, transfer: Array<ArrayBuffer> = []): void {
  workerScope.postMessage(message, transfer);
}

function signalWake(): void {
  const resolve = wakeResolver;
  wakeResolver = null;
  resolve?.();
}

function waitForWake(): Promise<void> {
  return new Promise<void>((resolve) => {
    wakeResolver = resolve;
  });
}

let yieldChannel: MessageChannel | null = null;
let yieldResolvers: Array<() => void> = [];

function yieldToWorkerEventLoop(): Promise<void> {
  if (typeof MessageChannel === 'undefined') {
    return new Promise<void>((resolve) => {
      workerScope.setTimeout(resolve, 0);
    });
  }
  if (yieldChannel === null) {
    yieldChannel = new MessageChannel();
    yieldChannel.port1.onmessage = (): void => {
      const pending = yieldResolvers;
      yieldResolvers = [];
      for (const resolve of pending) resolve();
    };
  }
  return new Promise<void>((resolve) => {
    yieldResolvers.push(resolve);
    yieldChannel?.port2.postMessage(null);
  });
}

async function waitForPlaybackBudget(): Promise<void> {
  while (isPaused || queuedAudioMs > MAX_DECODE_QUEUE_MS) {
    await waitForWake();
  }
}

async function waitForPcmAcceptance(sequence: number, currentGeneration: number): Promise<boolean> {
  while (currentGeneration === generation && acceptedSequence < sequence) {
    await waitForWake();
  }
  return currentGeneration === generation;
}

function requireDecoder(): WasmDecoderClient {
  const decoder = decoderSlot.current();
  if (decoder === null) {
    throw new Error('OpenJOC WASM decoder is not initialized');
  }
  return decoder;
}

function postDecoderStatus(): void {
  const currentDecoder = requireDecoder();
  postMessage({type: 'decoder-status', generation, status: currentDecoder.status()});
}

async function postAvailablePcm(currentGeneration: number): Promise<void> {
  const currentDecoder = requireDecoder();
  while (true) {
    if (!isCurrentGeneration(currentGeneration, generation)) {
      return;
    }
    const pcm = currentDecoder.receivePcm();
    if (pcm === null) {
      break;
    }
    const frameCount = pcm.samples.length / 2;
    if (minOutputPtsSamples > 0 && pcm.ptsSamples !== null && pcm.ptsSamples + frameCount <= minOutputPtsSamples) {
      continue;
    }
    const buffer = new ArrayBuffer(pcm.samples.byteLength);
    new Float32Array(buffer).set(pcm.samples);
    pcmSequence += 1;
    const sequence = pcmSequence;
    postMessage({type: 'pcm', generation, sequence, buffer, samples: pcm.samples.length / 2, ptsSamples: pcm.ptsSamples}, [buffer]);
    await yieldToWorkerEventLoop();
    if (!isCurrentGeneration(currentGeneration, generation)) {
      return;
    }
    if (!(await waitForPcmAcceptance(sequence, currentGeneration))) {
      return;
    }
    if (decoderMode?.startsWith('cmaf-') === true) {
      await waitForCmafPlaybackBudget();
    } else {
      await waitForPlaybackBudget();
    }
  }
  postDecoderStatus();
}

function throwIfError(status: WasmDecoderStatus): void {
  if (status === -1) {
    const detail = requireDecoder().errorDetail();
    throw new Error(detail ?? 'OpenJOC WASM decoder failed');
  }
}

async function pumpAfterOutput(status: WasmDecoderStatus, currentGeneration: number): Promise<WasmDecoderStatus> {
  let nextStatus = status;
  while (nextStatus === 1 || nextStatus === 2) {
    await postAvailablePcm(currentGeneration);
    if (!isCurrentGeneration(currentGeneration, generation)) {
      return -1;
    }
    nextStatus = requireDecoder().pushBytes(new Uint8Array(0));
    throwIfError(nextStatus);
  }
  return nextStatus;
}

async function decodeBytes(bytes: ArrayBuffer, currentGeneration: number): Promise<void> {
  const currentDecoder = requireDecoder();
  const input = new Uint8Array(bytes);
  for (let offset = 0; offset < input.length; offset += CHUNK_BYTES) {
    if (!isCurrentGeneration(currentGeneration, generation)) {
      return;
    }
    await waitForPlaybackBudget();
    if (!isCurrentGeneration(currentGeneration, generation)) {
      return;
    }
    const end = Math.min(offset + CHUNK_BYTES, input.length);
    let status = currentDecoder.pushBytes(input.subarray(offset, end));
    throwIfError(status);
    await postAvailablePcm(currentGeneration);
    status = await pumpAfterOutput(status, currentGeneration);
    if (!isCurrentGeneration(currentGeneration, generation)) {
      return;
    }
    postDecoderStatus();
    await yieldToWorkerEventLoop();
  }

  while (isCurrentGeneration(currentGeneration, generation)) {
    await waitForPlaybackBudget();
    if (!isCurrentGeneration(currentGeneration, generation)) {
      return;
    }
    const status = currentDecoder.flush();
    throwIfError(status);
    await postAvailablePcm(currentGeneration);
    if (!isCurrentGeneration(currentGeneration, generation)) {
      return;
    }
    postDecoderStatus();
    if (status === 3) {
      break;
    }
    await yieldToWorkerEventLoop();
  }
  if (isCurrentGeneration(currentGeneration, generation)) {
    postMessage({type: 'decode-complete', generation});
  }
}

async function handleDecode(bytes: ArrayBuffer, requestedGeneration: number, requestedRenderer: RendererMode, requestedHrtf: HrtfSelection, requestedHrtfRevision: string | null): Promise<void> {
  if (bytes.byteLength > MAX_INPUT_FILE_BYTES) {
    throw new Error(`input file exceeds the ${MAX_INPUT_FILE_BYTES} byte Phase-0 limit`);
  }
  if (requestedGeneration < generation) {
    return;
  }
  generation = requestedGeneration;
  const currentGeneration = generation;
  try {
    dialnormMode = 'calibrated';
    rendererMode = requestedRenderer;
    hrtfPreset = requestedHrtf;
    hrtfRevision = requestedHrtf === 'custom-sofa' ? requestedHrtfRevision : null;
    const loadedDecoder = await decoderSlot.start(currentGeneration);
    if (!isCurrentGeneration(currentGeneration, generation) || loadedDecoder === null) {
      return;
    }
    isPaused = false;
    queuedAudioMs = 0;
    pcmSequence = 0;
    acceptedSequence = 0;
    decoderMode = 'raw';
    postDecoderStatus();
    await decodeBytes(bytes, currentGeneration);
  } finally {
    decoderSlot.finish(currentGeneration);
  }
}

async function ensureCmafDecoder(currentGeneration: number, requestedDialnorm: 'calibrated' | 'unity', requestedRenderer: RendererMode, requestedHrtf: HrtfSelection, requestedHrtfRevision: string | null): Promise<boolean> {
  const requestedMode = `cmaf-${requestedRenderer}-${requestedDialnorm}-${hrtfRendererCacheKey(requestedHrtf, requestedHrtfRevision)}`;
  dialnormMode = requestedDialnorm;
  rendererMode = requestedRenderer;
  hrtfPreset = requestedHrtf;
  hrtfRevision = requestedHrtf === 'custom-sofa' ? requestedHrtfRevision : null;
  if (decoderMode === requestedMode && decoderSlot.current() !== null) {
    return isCurrentGeneration(currentGeneration, generation);
  }
  const loadedDecoder = await decoderSlot.start(currentGeneration);
  if (!isCurrentGeneration(currentGeneration, generation) || loadedDecoder === null) {
    return false;
  }
  decoderMode = requestedMode;
  isPaused = false;
  queuedAudioMs = 0;
  minOutputPtsSamples = 0;
  pcmSequence = 0;
  acceptedSequence = 0;
  postDecoderStatus();
  return true;
}

async function waitForCmafPlaybackBudget(): Promise<void> {
  while (shouldWaitForCmafAudioBudget(queuedAudioMs, cmafDecodeQueueBudgetMs(playbackRate))) {
    await waitForWake();
  }
}

async function handleCmafSample(command: Extract<WorkerCommand, {type: 'decode-cmaf-sample'}>): Promise<void> {
  if (command.generation < generation) return;
  generation = Math.max(generation, command.generation);
  const currentGeneration = command.generation;
  if (!(await ensureCmafDecoder(currentGeneration, command.dialnorm, command.renderer, command.hrtf ?? DEFAULT_HRTF_PRESET, command.hrtfRevision ?? null))) return;
  await waitForCmafPlaybackBudget();
  if (!isCurrentGeneration(currentGeneration, generation)) return;
  if (command.discontinuity) {
    minOutputPtsSamples = command.discardBeforePtsSamples ?? 0;
  }
  const status = requireDecoder().pushPacket(new Uint8Array(command.bytes), {
    ptsSamples: command.ptsSamples,
    discontinuity: command.discontinuity,
    preroll: command.preroll,
  });
  throwIfError(status);
  await postAvailablePcm(currentGeneration);
  if (isCurrentGeneration(currentGeneration, generation)) {
    postDecoderStatus();
  }
}

async function handleCmafEnd(command: Extract<WorkerCommand, {type: 'end-cmaf'}>): Promise<void> {
  if (command.generation !== generation || decoderMode?.startsWith('cmaf-') !== true) return;
  const currentGeneration = command.generation;
  while (isCurrentGeneration(currentGeneration, generation)) {
    await waitForCmafPlaybackBudget();
    if (!isCurrentGeneration(currentGeneration, generation)) return;
    const status = requireDecoder().flush();
    throwIfError(status);
    await postAvailablePcm(currentGeneration);
    if (status === 3) break;
    await yieldToWorkerEventLoop();
  }
  if (isCurrentGeneration(currentGeneration, generation)) {
    postMessage({type: 'decode-complete', generation: currentGeneration});
  }
}

async function handleCommand(command: WorkerCommand): Promise<void> {
  switch (command.type) {
      case 'decode':
        await handleDecode(command.bytes, command.generation, command.renderer ?? 'stereo', command.hrtf ?? DEFAULT_HRTF_PRESET, command.hrtfRevision ?? null);
        return;
      case 'prepare-cmaf-decoder':
        if (!isCurrentGeneration(command.generation, generation)) return;
        await ensureCmafDecoder(command.generation, command.dialnorm, command.renderer, command.hrtf ?? DEFAULT_HRTF_PRESET, command.hrtfRevision ?? null);
        return;
      case 'decode-cmaf-sample':
        await handleCmafSample(command);
        return;
      case 'end-cmaf':
        await handleCmafEnd(command);
        return;
    case 'pause':
      if (!isCurrentGeneration(command.generation, generation)) return;
      isPaused = true;
      return;
    case 'resume':
      if (!isCurrentGeneration(command.generation, generation)) return;
      isPaused = false;
      signalWake();
      return;
    case 'reset':
      if (command.generation < generation) return;
      generation = command.generation;
      decoderSlot.reset(command.generation, (decoder): void => decoder.reset());
      if (decoderSlot.current() === null) decoderMode = null;
      isPaused = false;
      queuedAudioMs = 0;
      minOutputPtsSamples = 0;
      playbackRate = 1;
      acceptedSequence = 0;
      if (decoderSlot.current() !== null) {
        postDecoderStatus();
      }
      signalWake();
      return;
    case 'queue-stats':
      if (!isCurrentGeneration(command.generation, generation)) return;
      queuedAudioMs = command.queuedAudioMs;
      if (command.playbackRate !== undefined) playbackRate = command.playbackRate;
      acceptedSequence = Math.max(acceptedSequence, command.acceptedSequence);
      signalWake();
      return;
  }
}

function handleCommandError(command: WorkerCommand, error: unknown): void {
  if (!isCurrentGeneration(command.generation, generation)) {
      return;
  }
  const status = decoderSlot.current()?.status();
  const errorMessage = error instanceof Error ? error.message : 'OpenJOC worker failed';
  const hrtfLoadFailed = rendererMode === 'binaural'
    && (status?.hrtf !== hrtfPreset || status?.hrtfRevision !== hrtfRevision);
  const message = hrtfLoadFailed ? `HRTF selection failed (${hrtfPreset}): ${errorMessage}` : errorMessage;
  postMessage({
    type: 'error',
    generation,
    message,
    category: status?.errorCategory ?? 'internal',
    detail: status?.errorDetail ?? message,
  });
}

workerScope.onmessage = (event: MessageEvent<WorkerCommand>): void => {
  const command = event.data;
  if (command.type === 'prepare-cmaf-decoder' || command.type === 'decode-cmaf-sample' || command.type === 'end-cmaf') {
    if (command.type === 'decode-cmaf-sample' && command.generation > generation) {
      generation = command.generation;
      decoderSlot.cancelPendingLoad();
      signalWake();
    }
    cmafCommandTail = cmafCommandTail
      .then(() => handleCommand(command))
      .catch((error: unknown) => handleCommandError(command, error));
    return;
  }
  void handleCommand(command).catch((error: unknown) => handleCommandError(command, error));
};
