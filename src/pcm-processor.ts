// pattern: Imperative Shell

import {PcmQueue} from './audio-queue.js';
import {TimestampedPcmQueue, type TimestampedReadResult} from './timestamped-pcm-queue.js';
import {StereoWsolaStretcher} from './wsola-stretcher.js';
import {advanceMediaTimeSamples} from './video-clock-estimate.js';
import {accumulateAudioLevel, averageAudioLevelDb, createAudioLevelAccumulator, type AudioLevelAccumulator} from './audio-level.js';
import {OUTPUT_GAIN_MAX_AMPLITUDE} from './output-gain.js';

const DECLICK_RAMP_FRAMES = 128;

type ProcessorMessage =
  | Readonly<{type: 'pcm'; generation: number; sequence: number; buffer: ArrayBuffer; ptsSamples: number | null}>
  | Readonly<{type: 'end'; generation: number}>
  | Readonly<{type: 'reset'; generation: number}>
  | Readonly<{type: 'clock'; generation: number; mediaTimeSamples: number; paused: boolean; buffering: boolean; playbackRate?: number}>
  | Readonly<{type: 'arm'; generation: number}>;

export type ProcessorStats = Readonly<{
  readonly type: 'stats';
  readonly generation: number;
  readonly queuedAudioMs: number;
  readonly underrunCount: number;
  readonly sampleRate: number;
  readonly averageDb: number | null;
  readonly isEndOfStream: boolean;
  readonly acceptedSequence: number;
  readonly currentAudioMediaSamples: number | null;
  readonly driftMs: number | null;
  readonly resyncCount: number;
  readonly processGapMaxMs: number;
  readonly processGapOver20MsCount: number;
  readonly playedQuantumCount: number;
  readonly silentQuantumCount: number;
  readonly lastTimestampedReadType: 'played' | 'wait' | 'trim' | 'underrun' | null;
}>;

class OpenJocPcmProcessor extends AudioWorkletProcessor {
  public static get parameterDescriptors(): Array<{name: string; defaultValue: number; minValue: number; maxValue: number; automationRate: 'a-rate'}> {
    return [{name: 'outputGain', defaultValue: 1, minValue: 0, maxValue: OUTPUT_GAIN_MAX_AMPLITUDE, automationRate: 'a-rate'}];
  }

  private readonly queue: PcmQueue;
  private readonly timestampedQueue: TimestampedPcmQueue;
  private readonly wsola = new StereoWsolaStretcher();
  private previewFrames = 0;
  private fractionalFrames = 0;

  private resetStretch(): void {
    this.wsola.reset();
    this.previewFrames = 0;
    this.fractionalFrames = 0;
    this.needsDiscontinuityRamp = true;
  }

  private readonly wsolaTransferBuffer = new Float32Array(2048 * 2);
  private audioLevelAccumulator: AudioLevelAccumulator = createAudioLevelAccumulator();
  private averageDb: number | null = null;
  private processCount = 0;
  private isEndOfStream = false;
  private isArmed = false;
  private isPaused = false;
  private isBuffering = false;
  private playbackRate = 1;
  private generation = 0;
  private acceptedSequence = 0;
  private masterMediaSamples: number | null = null;
  private masterMediaSamplesFloat: number | null = null;
  private resyncCount = 0;
  private lastProcessWallTimeMs: number | null = null;
  private processGapMaxMs = 0;
  private processGapOver20MsCount = 0;
  private playedQuantumCount = 0;
  private silentQuantumCount = 0;
  private lastTimestampedReadType: ProcessorStats['lastTimestampedReadType'] = null;
  private lastTimestampedSamples = new Float32Array(2);
  private wasTimestampedAudible = false;
  private needsDiscontinuityRamp = false;

  public constructor(options?: AudioWorkletNodeOptions) {
    super(options);
    this.queue = new PcmQueue({sampleRate, channels: 2, maxQueuedMs: 2000});
    this.timestampedQueue = new TimestampedPcmQueue({sampleRate, channels: 2, maxQueuedMs: 10_000});
    this.port.onmessage = (event: MessageEvent<ProcessorMessage>): void => {
      if (event.data.type === 'reset') {
        if (event.data.generation < this.generation) {
          return;
        }
        this.generation = event.data.generation;
        this.queue.reset();
        this.timestampedQueue.reset();
        this.resetStretch();
        this.audioLevelAccumulator = createAudioLevelAccumulator();
        this.averageDb = null;
        this.acceptedSequence = 0;
        this.isEndOfStream = false;
        this.isArmed = false;
        this.isPaused = false;
        this.isBuffering = false;
        this.playbackRate = 1;
        this.masterMediaSamples = null;
        this.masterMediaSamplesFloat = null;
        this.resyncCount = 0;
        this.lastProcessWallTimeMs = null;
        this.processGapMaxMs = 0;
        this.processGapOver20MsCount = 0;
        this.playedQuantumCount = 0;
        this.silentQuantumCount = 0;
        this.lastTimestampedReadType = null;
        this.needsDiscontinuityRamp = true;
        this.postStats();
        return;
      }
      if (event.data.type === 'end') {
        if (event.data.generation !== this.generation) {
          return;
        }
        this.isEndOfStream = true;
        this.postStats();
        return;
      }
      if (event.data.type === 'arm') {
        if (event.data.generation !== this.generation) return;
        this.isArmed = true;
        this.postStats();
        return;
      }
      if (event.data.type === 'clock') {
        if (event.data.generation !== this.generation) return;
        this.masterMediaSamples = event.data.mediaTimeSamples;
        this.masterMediaSamplesFloat = event.data.mediaTimeSamples;
        this.isPaused = event.data.paused;
        this.isBuffering = event.data.buffering;
        if (event.data.playbackRate !== undefined && event.data.playbackRate !== this.playbackRate) {
          this.playbackRate = event.data.playbackRate;
          this.resetStretch();
        }
        this.postStats();
        return;
      }
      if (event.data.generation !== this.generation) {
        return;
      }
      try {
        if (event.data.ptsSamples === null) {
          this.isArmed = true;
          if (this.timestampedQueue.currentMediaSamples() !== null) {
            throw new Error('timestamped and untimestamped PCM cannot share one queue');
          }
          this.queue.enqueue(new Float32Array(event.data.buffer));
        } else {
          if (this.queue.queuedAudioMs() > 0) {
            throw new Error('timestamped and untimestamped PCM cannot share one queue');
          }
          this.timestampedQueue.enqueue({ptsSamples: event.data.ptsSamples, samples: new Float32Array(event.data.buffer)});
        }
        this.acceptedSequence = event.data.sequence;
        this.postStats();
      } catch (error: unknown) {
        const message = error instanceof Error ? error.message : 'AudioWorklet PCM queue failed';
        this.port.postMessage({type: 'error', generation: this.generation, message});
      }
    };
  }

  public process(
    _inputs: Array<Array<Float32Array>>,
    outputs: Array<Array<Float32Array>>,
    parameters: Readonly<Record<string, Float32Array>> = {},
  ): boolean {
    const processWallTimeMs = typeof performance === 'undefined' ? this.processCount * 128 * 1_000 / sampleRate : performance.now();
    if (this.lastProcessWallTimeMs !== null) {
      const processGapMs = Math.max(0, processWallTimeMs - this.lastProcessWallTimeMs);
      this.processGapMaxMs = Math.max(this.processGapMaxMs, processGapMs);
      if (processGapMs >= 20) this.processGapOver20MsCount += 1;
    }
    this.lastProcessWallTimeMs = processWallTimeMs;
    const output = outputs[0];
    let audibleRead: TimestampedReadResult['type'] | null = null;
    const hasTimestampedPcm = this.timestampedQueue.currentMediaSamples() !== null || this.masterMediaSamples !== null;
    const isTimestampedPath = hasTimestampedPcm || this.wasTimestampedAudible;
    if (output !== undefined && this.isArmed && !this.isPaused && !this.isBuffering) {
      if (!hasTimestampedPcm && this.isEndOfStream && this.queue.queuedAudioMs() === 0) {
        output.forEach((channel) => channel.fill(0));
      } else if (hasTimestampedPcm) {
        if (this.playbackRate === 1) {
          const result = this.timestampedQueue.readForMasterClock(output, this.masterMediaSamples ?? 0, 2_400, this.isEndOfStream);
          if (result.mediaSamples !== null && result.type !== 'wait') audibleRead = result.type;
          if (result.type === 'trim') this.resyncCount += 1;
          this.lastTimestampedReadType = result.type;
          if (result.mediaSamples !== null && result.type !== 'wait') audibleRead = result.type;
          if (result.type === 'wait' || result.mediaSamples === null) this.silentQuantumCount += 1;
          else this.playedQuantumCount += 1;
        } else {
          audibleRead = this.processVariableRate(output);
        }
      } else {
        this.queue.read(output, this.isEndOfStream);
      }
    } else if (output !== undefined) {
      output.forEach((channel) => channel.fill(0));
    }
    if (output !== undefined && this.isArmed && !this.isPaused && !this.isBuffering) {
      const gain = parameters.outputGain;
      if (gain !== undefined && (gain.length !== 1 || gain[0] !== 1)) {
        for (const channel of output) {
          for (let index = 0; index < channel.length; index += 1) {
            channel[index] = (channel[index] ?? 0) * (gain[gain.length === 1 ? 0 : index] ?? 1);
          }
        }
      }
    }
    if (output !== undefined && isTimestampedPath) {
      this.applyTimestampedDeclick(output, audibleRead);
    }
    if (output !== undefined && this.isArmed && !this.isPaused && !this.isBuffering) {
      this.audioLevelAccumulator = accumulateAudioLevel(this.audioLevelAccumulator, output);
      const channelCount = Math.max(1, output.length);
      if (this.audioLevelAccumulator.sampleCount >= sampleRate * channelCount) {
        this.averageDb = averageAudioLevelDb(this.audioLevelAccumulator);
        this.audioLevelAccumulator = createAudioLevelAccumulator();
      }
    }
    const isRunning = output !== undefined && !this.isPaused && !this.isBuffering;
    this.masterMediaSamplesFloat = advanceMediaTimeSamples(this.masterMediaSamplesFloat, output?.[0]?.length ?? 0, isRunning, this.playbackRate);
    this.masterMediaSamples = this.masterMediaSamplesFloat === null ? null : Math.round(this.masterMediaSamplesFloat);
    this.processCount += 1;
    if (this.processCount % 32 === 0) {
      this.postStats();
    }
    return true;
  }

  private applyTimestampedDeclick(output: Array<Float32Array>, readResult: TimestampedReadResult['type'] | null): void {
    if (readResult !== null) {
      if (!this.wasTimestampedAudible || readResult === 'trim' || this.needsDiscontinuityRamp) {
        for (let ch = 0; ch < output.length; ch += 1) {
          const channel = output[ch];
          if (channel === undefined) continue;
          const ramp = Math.min(DECLICK_RAMP_FRAMES, channel.length);
          const prev = this.lastTimestampedSamples[ch] ?? 0;
          for (let i = 0; i < ramp; i += 1) {
            const alpha = 0.5 * (1 - Math.cos(Math.PI * i / ramp));
            channel[i] = prev * (1 - alpha) + (channel[i] ?? 0) * alpha;
          }
        }
      }
      this.needsDiscontinuityRamp = false;
      if (this.lastTimestampedSamples.length < output.length) {
        this.lastTimestampedSamples = new Float32Array(output.length);
      }
      for (let ch = 0; ch < output.length; ch += 1) {
        const channel = output[ch];
        this.lastTimestampedSamples[ch] = channel === undefined ? 0 : (channel[channel.length - 1] ?? 0);
      }
      this.wasTimestampedAudible = true;
      return;
    }
    if (this.wasTimestampedAudible) {
      for (let ch = 0; ch < output.length; ch += 1) {
        const channel = output[ch];
        if (channel === undefined) continue;
        const ramp = Math.min(DECLICK_RAMP_FRAMES, channel.length);
        const prev = this.lastTimestampedSamples[ch] ?? 0;
        for (let i = 0; i < ramp; i += 1) {
          channel[i] = prev * 0.5 * (1 + Math.cos(Math.PI * (i + 1) / (ramp + 1)));
        }
      }
    }
    this.lastTimestampedSamples.fill(0);
    this.wasTimestampedAudible = false;
    this.needsDiscontinuityRamp = false;
  }

  private processVariableRate(output: ReadonlyArray<Float32Array>): TimestampedReadResult['type'] | null {
    const frameCount = output[0]?.length ?? 0;
    const targetMediaSamples = this.masterMediaSamples ?? 0;
    const toleranceSamples = Math.round(2_400 * Math.max(1, this.playbackRate));
    const discarded = this.timestampedQueue.trimBefore(Math.max(0, targetMediaSamples - toleranceSamples));
    if (discarded > 0) {
      this.resyncCount += 1;
      this.resetStretch();
    }
    const headMediaSamples = this.wsola.currentMediaSamples() ?? this.timestampedQueue.currentMediaSamples();
    if (headMediaSamples !== null && headMediaSamples > targetMediaSamples + toleranceSamples) {
      output.forEach((channel) => channel.fill(0));
      this.lastTimestampedReadType = 'wait';
      this.silentQuantumCount += 1;
      return null;
    }
    const remaining = this.timestampedQueue.queuedFrames();
    if (this.isEndOfStream && remaining === 0) {
      output.forEach(channel => channel.fill(0));
      this.silentQuantumCount += 1;
      this.lastTimestampedReadType = null;
      return null;
    }
    while (this.wsola.bufferedOutputFrames() < frameCount) {
      const maxFrames = Math.min(this.wsolaTransferBuffer.length / 2, this.wsola.availableInputCapacityFrames());
      if (maxFrames > 0) {
        const pulled = this.timestampedQueue.peekInterleaved(this.wsolaTransferBuffer, maxFrames, this.previewFrames);
        if (pulled > 0) {
          const pts = (this.timestampedQueue.currentMediaSamples() ?? 0) + this.previewFrames;
          this.previewFrames += this.wsola.pushInterleaved(this.wsolaTransferBuffer, pulled, pts);
        }
        this.wsola.synthesize(this.playbackRate, frameCount);
        if (pulled === 0) {
          // Complete the final analysis window without committing synthetic media.
          if (this.isEndOfStream && this.previewFrames >= remaining && this.wsola.bufferedOutputFrames() < frameCount) {
            this.wsolaTransferBuffer.fill(0);
            const pts = (this.timestampedQueue.currentMediaSamples() ?? 0) + this.previewFrames;
            this.wsola.pushInterleaved(this.wsolaTransferBuffer, maxFrames, pts);
            this.wsola.synthesize(this.playbackRate, frameCount);
          }
          break;
        }
      } else {
        this.wsola.synthesize(this.playbackRate, frameCount);
        break;
      }
    }
    let written = this.wsola.readPlanar(output, this.playbackRate);
    if (this.isEndOfStream) {
      written = Math.min(written, Math.ceil((remaining - this.fractionalFrames) / this.playbackRate));
      if (written < frameCount) output.forEach(channel => channel.fill(0, written));
    }
    const exact = written * this.playbackRate + this.fractionalFrames;
    const frames = Math.floor(exact);
    this.fractionalFrames = exact - frames;
    this.previewFrames -= this.timestampedQueue.consumeRendered(frames);
    if (this.previewFrames < 0) this.resetStretch();
    if (written < frameCount && !this.isEndOfStream) {
      this.timestampedQueue.recordUnderrun();
    }
    this.lastTimestampedReadType = discarded > 0 ? 'trim' : written === 0 ? 'underrun' : 'played';
    if (written === 0) this.silentQuantumCount += 1;
    else this.playedQuantumCount += 1;
    return written === 0 ? null : this.lastTimestampedReadType;
  }

  private postStats(): void {
    const currentAudioMediaSamples = this.playbackRate !== 1
      ? (this.wsola.currentMediaSamples() ?? this.timestampedQueue.currentMediaSamples())
      : this.timestampedQueue.currentMediaSamples();
    const hasTimestampedPcm = currentAudioMediaSamples !== null || this.masterMediaSamples !== null;
    const driftMs = this.masterMediaSamples === null || currentAudioMediaSamples === null
      ? null
      : (currentAudioMediaSamples - this.masterMediaSamples) * 1000 / sampleRate;
    const stats: ProcessorStats = {
      type: 'stats',
      generation: this.generation,
      queuedAudioMs: hasTimestampedPcm ? this.timestampedQueue.queuedAudioMs() : this.queue.queuedAudioMs(),
      underrunCount: hasTimestampedPcm ? this.timestampedQueue.underrunCount() : this.queue.underrunCount(),
      sampleRate,
      averageDb: this.averageDb,
      isEndOfStream: this.isEndOfStream,
      acceptedSequence: this.acceptedSequence,
      currentAudioMediaSamples,
      driftMs,
      resyncCount: this.resyncCount,
      processGapMaxMs: this.processGapMaxMs,
      processGapOver20MsCount: this.processGapOver20MsCount,
      playedQuantumCount: this.playedQuantumCount,
      silentQuantumCount: this.silentQuantumCount,
      lastTimestampedReadType: this.lastTimestampedReadType,
    };
    this.port.postMessage(stats);
  }
}

registerProcessor('openjoc-pcm', OpenJocPcmProcessor);
