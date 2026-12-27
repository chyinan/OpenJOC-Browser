// pattern: Functional Core

import {type RendererMode} from './extension-protocol.js';
import {type HrtfSelection} from './hrtf-presets.js';
import {type HrtfAssetLoadStage} from './hrtf-assets.js';

export const MAX_INPUT_FILE_BYTES = 128 * 1024 * 1024;

export type WorkerCommand =
  | Readonly<{type: 'decode'; generation: number; bytes: ArrayBuffer; renderer?: RendererMode; hrtf?: HrtfSelection; hrtfRevision?: string | null}>
  | Readonly<{type: 'prepare-cmaf-decoder'; generation: number; dialnorm: 'calibrated' | 'unity'; renderer: RendererMode; hrtf?: HrtfSelection; hrtfRevision?: string | null}>
  | Readonly<{type: 'decode-cmaf-sample'; generation: number; bytes: ArrayBuffer; ptsSamples: number; discontinuity: boolean; preroll: boolean; discardBeforePtsSamples?: number; dialnorm: 'calibrated' | 'unity'; renderer: RendererMode; hrtf?: HrtfSelection; hrtfRevision?: string | null}>
  | Readonly<{type: 'end-cmaf'; generation: number}>
  | Readonly<{type: 'pause'; generation: number}>
  | Readonly<{type: 'resume'; generation: number}>
  | Readonly<{type: 'reset'; generation: number}>
  | Readonly<{type: 'queue-stats'; generation: number; queuedAudioMs: number; acceptedSequence: number; playbackRate?: number}>;

export type DecoderWorkerStatus = Readonly<{
  readonly renderer: RendererMode;
  readonly virtualLayout: '7.1.4' | null;
  readonly hrtf: HrtfSelection | null;
  readonly hrtfRevision: string | null;
  readonly latencySamples: number;
  readonly sampleRate: number | null;
  readonly outputChannels: number;
  readonly queuedAudioMs: number;
  readonly underrunCount: number;
  readonly prerollMs: number;
  readonly decodedAccessUnits: number;
  readonly outputFrames: number;
  readonly outputSamples: number;
  readonly decodeMeanMs: number;
  readonly decodeP95Ms: number;
  readonly decodeMaxMs: number;
  readonly renderMeanMs: number;
  readonly renderP95Ms: number;
  readonly renderMaxMs: number;
  readonly binauralMeanMs: number;
  readonly binauralP95Ms: number;
  readonly binauralMaxMs: number;
  readonly totalMeanMs: number;
  readonly totalP95Ms: number;
  readonly totalMaxMs: number;
  readonly realtimeFactor: number | null;
  readonly wasmMemoryBytes: number;
  readonly wasmMemoryPeakBytes: number;
  readonly wasmMemoryGrowthBytes: number;
  readonly profile: string | null;
  readonly downmixIndex: number | null;
  readonly objectCount: number | null;
  readonly complexityIndex: number | null;
  readonly nativeDolbyDecoderUsed: false;
  readonly errorCategory: string | null;
  readonly errorDetail: string | null;
}>;

export type WorkerMessage =
  | Readonly<{type: 'pcm'; generation: number; sequence: number; buffer: ArrayBuffer; samples: number; ptsSamples: number | null}>
  | Readonly<{type: 'hrtf-load-state'; generation: number; stage: HrtfAssetLoadStage}>
  | Readonly<{type: 'decoder-status'; generation: number; status: DecoderWorkerStatus}>
  | Readonly<{type: 'decode-complete'; generation: number}>
  | Readonly<{type: 'error'; generation: number; message: string; category: string | null; detail: string | null}>;
