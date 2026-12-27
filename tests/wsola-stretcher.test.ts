// pattern: Functional Core

import {StereoWsolaStretcher} from '../src/wsola-stretcher.js';

const SAMPLE_RATE = 48_000;
const TEST_FREQ_HZ = 440;
const QUANTUM_FRAMES = 128;

function assert(condition: boolean, message: string): void {
  if (!condition) throw new Error(message);
}

function makeStereoSine(frameCount: number, freqHz: number, phaseOffsetRad: number, amplitude = 0.5): Float32Array {
  const samples = new Float32Array(frameCount * 2);
  for (let i = 0; i < frameCount; i += 1) {
    const theta = (2 * Math.PI * freqHz * i) / SAMPLE_RATE;
    samples[i * 2] = amplitude * Math.sin(theta);
    samples[i * 2 + 1] = amplitude * Math.sin(theta + phaseOffsetRad);
  }
  return samples;
}

function runStretcher(input: Float32Array, totalInputFrames: number, playbackRate: number): Readonly<{
  readonly left: Float32Array;
  readonly right: Float32Array;
  readonly outputFrames: number;
  readonly finalPts: number | null;
}> {
  const stretcher = new StereoWsolaStretcher();
  const outLeftChunks: Array<Float32Array> = [];
  const outRightChunks: Array<Float32Array> = [];
  const leftQ = new Float32Array(QUANTUM_FRAMES);
  const rightQ = new Float32Array(QUANTUM_FRAMES);
  const chunkFrames = 1024;
  let readOffset = 0;
  let totalOutputFrames = 0;

  // Feed input incrementally and drain until synthesize cannot produce another quantum.
  while (true) {
    while (readOffset < totalInputFrames && stretcher.availableInputCapacityFrames() >= chunkFrames) {
      const count = Math.min(chunkFrames, totalInputFrames - readOffset);
      const slice = input.subarray(readOffset * 2, (readOffset + count) * 2);
      const pushed = stretcher.pushInterleaved(slice, count, readOffset);
      readOffset += pushed;
      if (pushed === 0) break;
    }
    stretcher.synthesize(playbackRate, QUANTUM_FRAMES);
    if (stretcher.bufferedOutputFrames() < QUANTUM_FRAMES) break;
    const copied = stretcher.readPlanar([leftQ, rightQ], playbackRate);
    if (copied === 0) break;
    outLeftChunks.push(leftQ.slice(0, copied));
    outRightChunks.push(rightQ.slice(0, copied));
    totalOutputFrames += copied;
  }

  const left = new Float32Array(totalOutputFrames);
  const right = new Float32Array(totalOutputFrames);
  let pos = 0;
  for (let i = 0; i < outLeftChunks.length; i += 1) {
    const l = outLeftChunks[i]!;
    const r = outRightChunks[i]!;
    left.set(l, pos);
    right.set(r, pos);
    pos += l.length;
  }
  return {left, right, outputFrames: totalOutputFrames, finalPts: stretcher.currentMediaSamples()};
}

function estimateFrequencyHz(signal: Float32Array, start: number, end: number): number {
  let crossings = 0;
  for (let i = start + 1; i < end; i += 1) {
    const prev = signal[i - 1] ?? 0;
    const curr = signal[i] ?? 0;
    if (prev <= 0 && curr > 0) crossings += 1;
  }
  const durationSec = (end - start) / SAMPLE_RATE;
  return crossings / durationSec;
}

function rms(signal: Float32Array, start: number, end: number): number {
  let sumSq = 0;
  for (let i = start; i < end; i += 1) {
    const v = signal[i] ?? 0;
    sumSq += v * v;
  }
  return Math.sqrt(sumSq / (end - start));
}

function meanPhaseOffsetRad(left: Float32Array, right: Float32Array, start: number, end: number, freqHz: number): number {
  // Complex cross-correlation at signal frequency gives exact inter-channel phase lag.
  let dot = 0;
  let cross = 0;
  let energy = 0;
  for (let i = start; i < end; i += 1) {
    const l = left[i] ?? 0;
    const r = right[i] ?? 0;
    energy += l * l + r * r;
  }
  // For pure sine waves, cos(phi) = 2 * sum(l*r) / sum(l^2 + r^2).
  // Estimate sign via R - L shifted by quarter period.
  const quarterPeriod = Math.round(SAMPLE_RATE / (4 * freqHz));
  for (let i = start; i < end - quarterPeriod; i += 1) {
    const l = left[i] ?? 0;
    const r = right[i] ?? 0;
    const lQuad = left[i + quarterPeriod] ?? 0;
    dot += l * r;
    cross += lQuad * r;
  }
  void energy;
  return Math.atan2(cross, dot);
}

function run(): void {
  const inputSeconds = 1.5;
  const inputFrames = Math.round(SAMPLE_RATE * inputSeconds);
  const phaseOffset = Math.PI / 3; // +60 deg on R channel
  const input = makeStereoSine(inputFrames, TEST_FREQ_HZ, phaseOffset, 0.5);
  const inputRms = 0.5 / Math.SQRT2;

  const rates = [0.5, 0.75, 1.25, 1.5, 2.0, 3.0];
  for (const rate of rates) {
    const result = runStretcher(input, inputFrames, rate);
    const expectedFrames = inputFrames / rate;
    const ratioError = Math.abs(result.outputFrames - expectedFrames) / expectedFrames;
    assert(
      ratioError < 0.08,
      `rate ${rate}x duration mismatch: got ${result.outputFrames}, expected ~${Math.round(expectedFrames)} (err ${(ratioError * 100).toFixed(1)}%)`,
    );

    const trimStart = Math.min(2048, Math.floor(result.outputFrames * 0.1));
    const trimEnd = Math.max(trimStart + 4096, Math.floor(result.outputFrames * 0.9));

    const freqL = estimateFrequencyHz(result.left, trimStart, trimEnd);
    const freqErr = Math.abs(freqL - TEST_FREQ_HZ) / TEST_FREQ_HZ;
    assert(
      freqErr < 0.05,
      `rate ${rate}x pitch drift: got ${freqL.toFixed(1)} Hz, expected ${TEST_FREQ_HZ} Hz`,
    );

    const outRmsL = rms(result.left, trimStart, trimEnd);
    const outRmsR = rms(result.right, trimStart, trimEnd);
    assert(
      Math.abs(outRmsL - inputRms) / inputRms < 0.15 && Math.abs(outRmsR - inputRms) / inputRms < 0.15,
      `rate ${rate}x RMS drift: L=${outRmsL.toFixed(3)} R=${outRmsR.toFixed(3)} expected=${inputRms.toFixed(3)}`,
    );

    const measuredPhase = meanPhaseOffsetRad(result.left, result.right, trimStart, trimEnd, TEST_FREQ_HZ);
    const phaseDiff = Math.abs(measuredPhase - phaseOffset);
    assert(
      phaseDiff < 0.15,
      `rate ${rate}x stereo phase distorted: got ${measuredPhase.toFixed(3)} rad, expected ${phaseOffset.toFixed(3)} rad`,
    );

    assert(result.finalPts !== null && result.finalPts > 0, `rate ${rate}x tracks media PTS`);
  }

  // Silence fallback must stay finite and not throw.
  const silence = new Float32Array(4096 * 2);
  const stretcher = new StereoWsolaStretcher();
  stretcher.pushInterleaved(silence, 4096, 0);
  stretcher.synthesize(2.0, 512);
  const l = new Float32Array(512);
  const r = new Float32Array(512);
  const copied = stretcher.readPlanar([l, r], 2.0);
  assert(copied === 512, 'silence input synthesizes cleanly at 2.0x');
  assert(l.every((v) => v === 0) && r.every((v) => v === 0), 'silence stays zero');

  stretcher.reset();
  assert(stretcher.bufferedOutputFrames() === 0, 'reset clears output buffer');
  assert(stretcher.currentMediaSamples() === null, 'reset clears PTS');
  assert(stretcher.availableInputCapacityFrames() === 8192, 'reset restores full input capacity');
}

run();
