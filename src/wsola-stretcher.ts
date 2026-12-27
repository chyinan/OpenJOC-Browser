// pattern: Functional Core

const WINDOW_FRAMES = 1024;
const OVERLAP_FRAMES = 512;
const SEARCH_RADIUS_FRAMES = 384;
const CORRELATION_DECIMATION = 4;
const INPUT_CAPACITY_FRAMES = 8192;
const OUTPUT_CAPACITY_FRAMES = 2048;
const CHANNELS = 2;
const MIN_REFERENCE_ENERGY = 1e-10;
const ENERGY_EPSILON = 1e-12;

/**
 * Real-time stereo-linked WSOLA time-scale modifier (48 kHz interleaved stereo).
 * Preserves inter-channel phase and ITD by sharing one correlation lag across L/R.
 * Performs zero heap allocations inside pushInterleaved, synthesize, and readPlanar.
 */
export class StereoWsolaStretcher {
  private readonly input = new Float32Array(INPUT_CAPACITY_FRAMES * CHANNELS);
  private readonly overlapTail = new Float32Array(OVERLAP_FRAMES * CHANNELS);
  private readonly output = new Float32Array(OUTPUT_CAPACITY_FRAMES * CHANNELS);
  private readonly halfWindow = new Float32Array(OVERLAP_FRAMES);

  private inputStartPts: number | null = null;
  private inputLength = 0;
  private nextAnalysisPos = 0;
  private hasPreviousFrame = false;
  private outputReadOffset = 0;
  private outputLength = 0;
  private outputCurrentPts: number | null = null;

  public constructor() {
    for (let i = 0; i < OVERLAP_FRAMES; i += 1) {
      this.halfWindow[i] = 0.5 * (1 - Math.cos(Math.PI * i / OVERLAP_FRAMES));
    }
  }

  public reset(): void {
    this.inputStartPts = null;
    this.inputLength = 0;
    this.nextAnalysisPos = 0;
    this.hasPreviousFrame = false;
    this.outputReadOffset = 0;
    this.outputLength = 0;
    this.outputCurrentPts = null;
  }

  public availableInputCapacityFrames(): number {
    return INPUT_CAPACITY_FRAMES - this.inputLength;
  }

  public bufferedOutputFrames(): number {
    return this.outputLength;
  }

  public currentMediaSamples(): number | null {
    return this.outputCurrentPts === null ? null : Math.round(this.outputCurrentPts);
  }

  public pushInterleaved(samples: Float32Array, frameCount: number, startPts: number): number {
    if (frameCount <= 0) return 0;
    if (this.inputLength === 0) {
      this.inputStartPts = startPts;
      this.nextAnalysisPos = 0;
    }
    const maxFrames = Math.min(frameCount, INPUT_CAPACITY_FRAMES - this.inputLength, Math.floor(samples.length / CHANNELS));
    if (maxFrames <= 0) return 0;
    const dstStart = this.inputLength * CHANNELS;
    const sampleCount = maxFrames * CHANNELS;
    for (let i = 0; i < sampleCount; i += 1) {
      this.input[dstStart + i] = samples[i] ?? 0;
    }
    this.inputLength += maxFrames;
    return maxFrames;
  }

  public synthesize(playbackRate: number, minOutputFrames: number): void {
    if (!Number.isFinite(playbackRate) || playbackRate <= 0) return;
    while (this.outputLength < minOutputFrames) {
      const ideal = Math.max(0, Math.round(this.nextAnalysisPos));
      if (!this.hasPreviousFrame) {
        if (this.inputLength < WINDOW_FRAMES) break;
        if (!this.ensureOutputSpace()) break;
        const writeBase = (this.outputReadOffset + this.outputLength) * CHANNELS;
        const halfSamples = OVERLAP_FRAMES * CHANNELS;
        for (let i = 0; i < halfSamples; i += 1) {
          this.output[writeBase + i] = this.input[i] ?? 0;
        }
        const tailSrcBase = OVERLAP_FRAMES * CHANNELS;
        for (let i = 0; i < halfSamples; i += 1) {
          this.overlapTail[i] = this.input[tailSrcBase + i] ?? 0;
        }
        if (this.outputLength === 0 && this.inputStartPts !== null) {
          this.outputCurrentPts = this.inputStartPts;
        }
        this.outputLength += OVERLAP_FRAMES;
        this.hasPreviousFrame = true;
        this.nextAnalysisPos += OVERLAP_FRAMES * playbackRate;
        this.compactInput();
        continue;
      }

      if (this.inputLength < ideal + SEARCH_RADIUS_FRAMES + WINDOW_FRAMES) break;
      if (!this.ensureOutputSpace()) break;

      const bestPos = this.findBestPosition(ideal);
      const writeBase = (this.outputReadOffset + this.outputLength) * CHANNELS;
      const srcBase = bestPos * CHANNELS;
      for (let i = 0; i < OVERLAP_FRAMES; i += 1) {
        const wIn = this.halfWindow[i] ?? 0;
        const wOut = 1 - wIn;
        const outIdx = writeBase + i * CHANNELS;
        const tailIdx = i * CHANNELS;
        const srcIdx = srcBase + i * CHANNELS;
        this.output[outIdx] = (this.overlapTail[tailIdx] ?? 0) * wOut + (this.input[srcIdx] ?? 0) * wIn;
        this.output[outIdx + 1] = (this.overlapTail[tailIdx + 1] ?? 0) * wOut + (this.input[srcIdx + 1] ?? 0) * wIn;
      }

      const tailSrcBase = (bestPos + OVERLAP_FRAMES) * CHANNELS;
      const halfSamples = OVERLAP_FRAMES * CHANNELS;
      for (let i = 0; i < halfSamples; i += 1) {
        this.overlapTail[i] = this.input[tailSrcBase + i] ?? 0;
      }

      if (this.outputLength === 0 && this.inputStartPts !== null) {
        this.outputCurrentPts = this.inputStartPts + bestPos;
      }
      this.outputLength += OVERLAP_FRAMES;
      this.nextAnalysisPos += OVERLAP_FRAMES * playbackRate;
      this.compactInput();
    }
  }

  public readPlanar(outputs: ReadonlyArray<Float32Array>, playbackRate: number): number {
    const left = outputs[0];
    const right = outputs[1];
    if (left === undefined || right === undefined) return 0;
    const frameCount = left.length;
    const copied = Math.min(frameCount, this.outputLength);
    const readBase = this.outputReadOffset * CHANNELS;
    for (let i = 0; i < copied; i += 1) {
      const idx = readBase + i * CHANNELS;
      left[i] = this.output[idx] ?? 0;
      right[i] = this.output[idx + 1] ?? 0;
    }
    for (let i = copied; i < frameCount; i += 1) {
      left[i] = 0;
      right[i] = 0;
    }
    this.outputReadOffset += copied;
    this.outputLength -= copied;
    if (this.outputLength === 0) {
      this.outputReadOffset = 0;
    }
    if (copied > 0 && this.outputCurrentPts !== null) {
      this.outputCurrentPts += copied * playbackRate;
    }
    return copied;
  }

  private findBestPosition(ideal: number): number {
    const minPos = Math.max(0, ideal - SEARCH_RADIUS_FRAMES);
    const maxPos = Math.min(this.inputLength - WINDOW_FRAMES, ideal + SEARCH_RADIUS_FRAMES);
    if (maxPos <= minPos) return minPos;

    let refEnergy = 0;
    for (let i = 0; i < OVERLAP_FRAMES; i += CORRELATION_DECIMATION) {
      const idx = i * CHANNELS;
      const rL = this.overlapTail[idx] ?? 0;
      const rR = this.overlapTail[idx + 1] ?? 0;
      refEnergy += rL * rL + rR * rR;
    }
    if (refEnergy < MIN_REFERENCE_ENERGY) return ideal;

    let coarseBestPos = ideal;
    let coarseBestScore = -Infinity;
    for (let pos = minPos; pos <= maxPos; pos += CORRELATION_DECIMATION) {
      const score = this.correlationScore(pos, CORRELATION_DECIMATION);
      if (score > coarseBestScore) {
        coarseBestScore = score;
        coarseBestPos = pos;
      }
    }

    const fineMin = Math.max(minPos, coarseBestPos - (CORRELATION_DECIMATION - 1));
    const fineMax = Math.min(maxPos, coarseBestPos + (CORRELATION_DECIMATION - 1));
    let fineBestPos = coarseBestPos;
    let fineBestScore = -Infinity;
    for (let pos = fineMin; pos <= fineMax; pos += 1) {
      const score = this.correlationScore(pos, 1);
      if (score > fineBestScore) {
        fineBestScore = score;
        fineBestPos = pos;
      }
    }
    return fineBestPos;
  }

  private correlationScore(pos: number, stride: number): number {
    const srcBase = pos * CHANNELS;
    let dot = 0;
    let energy = 0;
    for (let i = 0; i < OVERLAP_FRAMES; i += stride) {
      const refIdx = i * CHANNELS;
      const srcIdx = srcBase + refIdx;
      const rL = this.overlapTail[refIdx] ?? 0;
      const rR = this.overlapTail[refIdx + 1] ?? 0;
      const sL = this.input[srcIdx] ?? 0;
      const sR = this.input[srcIdx + 1] ?? 0;
      dot += rL * sL + rR * sR;
      energy += sL * sL + sR * sR;
    }
    return dot / Math.sqrt(energy + ENERGY_EPSILON);
  }

  private ensureOutputSpace(): boolean {
    if (this.outputReadOffset + this.outputLength + OVERLAP_FRAMES <= OUTPUT_CAPACITY_FRAMES) {
      return true;
    }
    if (this.outputLength > 0 && this.outputReadOffset > 0) {
      this.output.copyWithin(0, this.outputReadOffset * CHANNELS, (this.outputReadOffset + this.outputLength) * CHANNELS);
    }
    this.outputReadOffset = 0;
    return this.outputLength + OVERLAP_FRAMES <= OUTPUT_CAPACITY_FRAMES;
  }

  private compactInput(): void {
    const discard = Math.min(this.inputLength, Math.max(0, Math.floor(this.nextAnalysisPos) - SEARCH_RADIUS_FRAMES));
    if (discard <= 0) return;
    if (discard < this.inputLength) {
      this.input.copyWithin(0, discard * CHANNELS, this.inputLength * CHANNELS);
    }
    this.inputLength -= discard;
    this.nextAnalysisPos -= discard;
    if (this.inputStartPts !== null) {
      this.inputStartPts += discard;
    }
  }
}
