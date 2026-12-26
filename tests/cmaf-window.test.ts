// pattern: Functional Core

import {CMAF_SEEK_PREROLL_SAMPLES, selectCmafSegmentWindow, sliceCmafSamplesForTarget} from '../src/cmaf-window.js';

function assert(condition: boolean, message: string): void {
  if (!condition) throw new Error(message);
}

function run(): void {
  const references = Array.from({length: 6}, (_, index) => ({
    byteRangeStart: index * 100,
    byteRangeEnd: index * 100 + 99,
    ptsSamples: index * 240_000,
    durationSamples: 240_000,
  }));
  const selected = selectCmafSegmentWindow({timescale: 48_000, earliestPresentationTime: 0, references}, 480_000, 3);
  assert(selected.length === 3, 'CMAF fetch window is bounded');
  assert(selected[0]?.ptsSamples === 480_000, 'CMAF fetch window starts at target time');
  assert(selectCmafSegmentWindow({timescale: 48_000, earliestPresentationTime: 0, references}, 2_000_000, 3).length === 0, 'out of range target has no window');

  const sampleDuration = 1_536;
  const samples = Array.from({length: 156}, (_, index) => ({
    bytes: new Uint8Array([index & 0xff]),
    ptsSamples: index * sampleDuration,
    durationSamples: sampleDuration,
  }));

  const atStart = sliceCmafSamplesForTarget(samples, 0);
  assert(atStart.samples.length === samples.length && atStart.prerollCount === 0, 'zero target keeps full segment without preroll');

  const targetMid = 3 * 48_000;
  const mid = sliceCmafSamplesForTarget(samples, targetMid);
  assert(mid.samples.length < samples.length, 'mid-segment seek skips pre-preroll samples');
  assert(mid.prerollCount === 4, `mid-segment seek keeps 4 preroll samples, got ${mid.prerollCount}`);
  assert(mid.samples[0]?.ptsSamples === 89 * sampleDuration, `mid-segment seek starts at expected preroll sample, got ${mid.samples[0]?.ptsSamples}`);
  assert(CMAF_SEEK_PREROLL_SAMPLES === 4 * sampleDuration, 'default seek preroll matches 4 E-AC-3 frames');
  assert(
    (mid.samples[mid.prerollCount]?.ptsSamples ?? -1) <= targetMid
      && (mid.samples[mid.prerollCount]?.ptsSamples ?? 0) + sampleDuration > targetMid,
    'first non-preroll sample covers the seek target',
  );

  const nearStart = sliceCmafSamplesForTarget(samples, 2 * sampleDuration);
  assert(nearStart.samples[0]?.ptsSamples === 0 && nearStart.prerollCount === 2, 'near-start target clamps preroll to segment start');

  const pastEnd = sliceCmafSamplesForTarget(samples, 160 * sampleDuration);
  assert(pastEnd.samples.length > 0 && pastEnd.prerollCount === pastEnd.samples.length, 'past-end target keeps trailing preroll frames');
  assert(pastEnd.samples.at(-1)?.ptsSamples === 155 * sampleDuration, 'past-end target retains the final segment sample');
}

run();
