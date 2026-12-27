// pattern: Functional Core

import type {CmafSample, CmafSegmentIndex, CmafSegmentReference} from './cmaf-transport.js';

export const CMAF_SEEK_PREROLL_SAMPLES = 4 * 1_536;

export type SlicedCmafSamples = Readonly<{
  readonly samples: ReadonlyArray<CmafSample>;
  readonly prerollCount: number;
}>;

type CmafWindowOptions = Readonly<{
  readonly timescale: number;
  readonly earliestPresentationTime: number;
  readonly references: ReadonlyArray<CmafSegmentReference>;
}>;

/** Selects a bounded segment window containing the video-master target time. */
export function selectCmafSegmentWindow(
  index: Readonly<CmafSegmentIndex> & CmafWindowOptions,
  targetMediaSamples: number,
  maxSegments: number,
): ReadonlyArray<CmafSegmentReference> {
  if (!Number.isSafeInteger(targetMediaSamples) || targetMediaSamples < 0) {
    throw new Error('CMAF target media time is invalid');
  }
  if (!Number.isSafeInteger(maxSegments) || maxSegments <= 0) {
    throw new Error('CMAF segment window size is invalid');
  }
  const first = index.references[0];
  if (first === undefined || targetMediaSamples < first.ptsSamples) {
    return index.references.slice(0, maxSegments);
  }
  const start = index.references.findIndex((reference) => targetMediaSamples >= reference.ptsSamples && targetMediaSamples < reference.ptsSamples + reference.durationSamples);
  return start < 0 ? [] : index.references.slice(start, start + maxSegments);
}

/** Keeps only the target sample and a short preroll lead-in when seeking inside a segment. */
export function sliceCmafSamplesForTarget(
  samples: ReadonlyArray<CmafSample>,
  targetMediaSamples: number,
  prerollSamples = CMAF_SEEK_PREROLL_SAMPLES,
): SlicedCmafSamples {
  if (!Number.isSafeInteger(targetMediaSamples) || targetMediaSamples < 0) {
    throw new Error('CMAF target media time is invalid');
  }
  if (!Number.isSafeInteger(prerollSamples) || prerollSamples < 0) {
    throw new Error('CMAF preroll duration is invalid');
  }
  if (samples.length === 0 || targetMediaSamples <= 0) {
    return {samples, prerollCount: 0};
  }
  const targetIndex = samples.findIndex((sample) => sample.ptsSamples + sample.durationSamples > targetMediaSamples);
  if (targetIndex === 0) {
    return {samples, prerollCount: 0};
  }
  const prerollFloor = Math.max(0, targetMediaSamples - prerollSamples);
  if (targetIndex < 0) {
    let startIndex = samples.length - 1;
    while (startIndex > 0 && (samples[startIndex]?.ptsSamples ?? 0) > prerollFloor) {
      startIndex -= 1;
    }
    return {samples: samples.slice(startIndex), prerollCount: samples.length - startIndex};
  }
  let startIndex = samples.findIndex((sample) => sample.ptsSamples + sample.durationSamples > prerollFloor);
  if (startIndex < 0) startIndex = 0;
  startIndex = Math.min(startIndex, targetIndex - 1);
  return {samples: samples.slice(startIndex), prerollCount: targetIndex - startIndex};
}
