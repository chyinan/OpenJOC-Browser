// pattern: Imperative Shell

import assert from 'node:assert/strict';
import {test} from 'node:test';
import {createPlaybackRuntime, createSourceRuntime, waitFor} from './helpers/extension-runtime.mjs';

test('gain policy defaults to zero and constrains saved or typed values to half-dB steps', async () => {
  const gain = await createSourceRuntime().load('output-gain.js');
  for (const value of [null, undefined, '', '6', NaN, Infinity]) assert.equal(gain.normalizeOutputGainDb(value), 0);
  assert.equal(gain.normalizeOutputGainDb(-30), -20);
  assert.equal(gain.normalizeOutputGainDb(30), 20);
  assert.equal(gain.normalizeOutputGainDb(6.26), 6.5);
  assert.equal(gain.gainDbToAmplitude(0), 1);
  assert.ok(Math.abs(gain.gainDbToAmplitude(20) - 10) < 1e-9);
  assert.ok(Math.abs(gain.gainDbToAmplitude(-20) - 0.1) < 1e-9);
});

test('gain messages are bounded and tied to the current playback request', async () => {
  const {isRuntimeMessage} = await createSourceRuntime().load('extension-protocol.js');
  const message = {target: 'background', type: 'output-gain', requestId: 'current', generation: 1, gainDb: 6};
  assert.ok(isRuntimeMessage(message));
  assert.ok(isRuntimeMessage({...message, gainDb: -20}));
  assert.ok(isRuntimeMessage({...message, gainDb: 20}));
  assert.ok(isRuntimeMessage({...message, target: 'offscreen', tabId: 1}));
  assert.equal(isRuntimeMessage({...message, gainDb: 21}), false);
  assert.equal(isRuntimeMessage({...message, gainDb: -21}), false);
  assert.equal(isRuntimeMessage({...message, gainDb: NaN}), false);
  assert.equal(isRuntimeMessage({...message, requestId: ''}), false);
});

async function processorWithConstantPcm(frames = 128) {
  let Processor;
  const stats = [];
  const runtime = createSourceRuntime({
    sampleRate: 48000,
    AudioWorkletProcessor: class {constructor() {this.port = {onmessage: null, postMessage: message => stats.push(message)};}},
    registerProcessor(_name, constructor) {Processor = constructor;},
  });
  await runtime.load('pcm-processor.js');
  const processor = new Processor();
  const samples = new Float32Array(frames * 2).fill(0.25);
  processor.port.onmessage({data: {type: 'reset', generation: 1}});
  processor.port.onmessage({data: {type: 'pcm', generation: 1, sequence: 1, buffer: samples.buffer, ptsSamples: null}});
  return {processor, stats, Processor};
}

test('worklet applies the gain parameter to both channels without changing sample count', async () => {
  const {processor, Processor} = await processorWithConstantPcm();
  assert.equal(Processor.parameterDescriptors?.find(parameter => parameter.name === 'outputGain')?.defaultValue, 1);
  const output = [new Float32Array(128), new Float32Array(128)];
  processor.process([], [output], {outputGain: new Float32Array([2])});
  assert.ok(output.every(channel => channel.every(sample => sample === 0.5)));
});

test('worklet follows per-sample gain automation so browser smoothing is preserved', async () => {
  const {processor} = await processorWithConstantPcm();
  const output = [new Float32Array(128), new Float32Array(128)];
  const automation = Float32Array.from({length: 128}, (_, index) => 1 + index / 128);
  processor.process([], [output], {outputGain: automation});
  for (let index = 0; index < 128; index += 1) {
    assert.equal(output[0][index], Math.fround(0.25 * automation[index]));
    assert.equal(output[1][index], output[0][index]);
  }
});

test('zero-dB default preserves PCM and the loudness meter measures post-gain output', async () => {
  const first = await processorWithConstantPcm();
  const unchanged = [new Float32Array(128), new Float32Array(128)];
  first.processor.process([], [unchanged], {outputGain: new Float32Array([1])});
  assert.ok(unchanged.every(channel => channel.every(sample => sample === 0.25)));
  const {processor, stats} = await processorWithConstantPcm(48000);
  for (let index = 0; index < 384; index += 1) {
    processor.process([], [[new Float32Array(128), new Float32Array(128)]], {outputGain: new Float32Array([2])});
  }
  assert.ok(Math.abs(stats.at(-1).averageDb - 20 * Math.log10(0.5)) < 1e-5);
});

test('timestamped worklet applies raised-cosine de-click fades on start, reset, trim, buffering, and wait', async () => {
  let Processor;
  const runtime = createSourceRuntime({
    sampleRate: 48000,
    AudioWorkletProcessor: class {constructor() {this.port = {onmessage: null, postMessage() {}}; }},
    registerProcessor(_name, constructor) {Processor = constructor;},
  });
  await runtime.load('pcm-processor.js');

  const createArmed = (samples) => {
    const processor = new Processor();
    processor.port.onmessage({data: {type: 'reset', generation: 1}});
    processor.port.onmessage({data: {type: 'arm', generation: 1}});
    processor.port.onmessage({data: {type: 'clock', generation: 1, mediaTimeSamples: 0, paused: false, buffering: false}});
    processor.port.onmessage({data: {type: 'pcm', generation: 1, sequence: 1, buffer: samples.buffer, ptsSamples: 0}});
    return processor;
  };
  const render = (processor) => {
    const output = [new Float32Array(128), new Float32Array(128)];
    processor.process([], [output], {outputGain: new Float32Array([1])});
    return output;
  };

  // Initial start fades in from 0 with raised cosine; second quantum is exact 0.5.
  const startProc = createArmed(new Float32Array(256 * 2).fill(0.5));
  for (const ch of render(startProc)) {
    assert.equal(ch[0], 0);
    assert.ok(Math.abs(ch[64] - 0.25) < 1e-6);
    assert.ok(ch[127] > 0.499 && ch[127] <= 0.5);
  }
  assert.ok(render(startProc).every(ch => ch.every(sample => sample === 0.5)));

  // Seek reset -> silent quantum fades out smoothly, then next audible quantum fades in from 0.
  const resetSilentProc = createArmed(new Float32Array(256 * 2).fill(0.5));
  render(resetSilentProc);
  assert.equal(render(resetSilentProc)[0][127], 0.5);
  resetSilentProc.port.onmessage({data: {type: 'reset', generation: 2}});
  for (const ch of render(resetSilentProc)) {
    assert.ok(ch[0] > 0.499 && ch[0] <= 0.5);
    assert.ok(ch[63] > 0.2 && ch[63] < 0.3);
    assert.ok(ch[127] >= 0 && ch[127] < 0.001);
  }
  resetSilentProc.port.onmessage({data: {type: 'arm', generation: 2}});
  resetSilentProc.port.onmessage({data: {type: 'clock', generation: 2, mediaTimeSamples: 1000, paused: false, buffering: false}});
  resetSilentProc.port.onmessage({data: {type: 'pcm', generation: 2, sequence: 1, buffer: new Float32Array(128 * 2).fill(0.5).buffer, ptsSamples: 1000}});
  for (const ch of render(resetSilentProc)) {
    assert.equal(ch[0], 0);
    assert.ok(Math.abs(ch[64] - 0.25) < 1e-6);
  }

  // Instant seek reset -> immediate new PCM cross-fades directly from prev (~0.5) to -0.5.
  const instantResetProc = createArmed(new Float32Array(128 * 2).fill(0.5));
  const instantPrev = render(instantResetProc)[0][127];
  assert.ok(instantPrev > 0.499 && instantPrev <= 0.5);
  instantResetProc.port.onmessage({data: {type: 'reset', generation: 2}});
  instantResetProc.port.onmessage({data: {type: 'arm', generation: 2}});
  instantResetProc.port.onmessage({data: {type: 'clock', generation: 2, mediaTimeSamples: 5000, paused: false, buffering: false}});
  instantResetProc.port.onmessage({data: {type: 'pcm', generation: 2, sequence: 1, buffer: new Float32Array(128 * 2).fill(-0.5).buffer, ptsSamples: 5000}});
  for (const ch of render(instantResetProc)) {
    assert.equal(ch[0], instantPrev);
    assert.ok(Math.abs(ch[64]) < 1e-3);
    assert.ok(ch[127] < -0.499 && ch[127] >= -0.5);
  }

  // Trim discontinuity cross-fades from prev (~0.5) to -0.5, then buffering fades out to 0.
  const trimProc = createArmed(new Float32Array(128 * 2).fill(0.5));
  const trimPrev = render(trimProc)[0][127];
  assert.ok(trimPrev > 0.499 && trimPrev <= 0.5);
  trimProc.port.onmessage({data: {type: 'pcm', generation: 1, sequence: 2, buffer: new Float32Array(4096 * 2).fill(-0.5).buffer, ptsSamples: 128}});
  trimProc.port.onmessage({data: {type: 'clock', generation: 1, mediaTimeSamples: 3000, paused: false, buffering: false}});
  for (const ch of render(trimProc)) {
    assert.equal(ch[0], trimPrev);
    assert.ok(Math.abs(ch[64]) < 1e-3);
    assert.ok(ch[127] < -0.499 && ch[127] >= -0.5);
  }
  trimProc.port.onmessage({data: {type: 'clock', generation: 1, mediaTimeSamples: 3128, paused: false, buffering: true}});
  for (const ch of render(trimProc)) {
    assert.ok(ch[0] < -0.499 && ch[0] >= -0.5);
    assert.ok(ch[127] <= 0 && ch[127] > -0.001);
  }

  // Wait discontinuity fades out smoothly to 0.
  const waitProc = createArmed(new Float32Array(128 * 2).fill(0.5));
  assert.ok(render(waitProc)[0][127] > 0.499);
  waitProc.port.onmessage({data: {type: 'pcm', generation: 1, sequence: 2, buffer: new Float32Array(128 * 2).fill(0.5).buffer, ptsSamples: 5000}});
  waitProc.port.onmessage({data: {type: 'clock', generation: 1, mediaTimeSamples: 128, paused: false, buffering: false}});
  for (const ch of render(waitProc)) {
    assert.ok(ch[0] > 0.499 && ch[0] <= 0.5);
    assert.ok(ch[127] >= 0 && ch[127] < 0.001);
  }
});

test('gain changed during a queued startup is applied to that request and stale tab controls are ignored', async () => {
  const playback = await createPlaybackRuntime();
  try {
    playback.start(1, 'first'); await playback.active('first');
    playback.start(2, 'second');
    playback.dispatch({target: 'offscreen', type: 'output-gain', tabId: 1, generation: 2, requestId: 'second', gainDb: -6});
    await playback.active('second');
    assert.ok(Math.abs(playback.outputGain - 10 ** (-6 / 20)) < 1e-9);
    playback.dispatch({target: 'offscreen', type: 'output-gain', tabId: 2, generation: 2, requestId: 'second', gainDb: 6});
    playback.dispatch({target: 'offscreen', type: 'output-gain', tabId: 1, generation: 1, requestId: 'first', gainDb: 6});
    assert.ok(Math.abs(playback.outputGain - 10 ** (-6 / 20)) < 1e-9);
  } finally {playback.close();}
});

test('explicit reset saves zero even when the gain control still shows its initial zero', async () => {
  const elements = [];
  class Element {
    dataset = {};
    events = new Map();
    classList = {toggle() {}};
    append() {}
    setAttribute() {}
    attachShadow() {return new Element();}
    addEventListener(name, callback) {this.events.set(name, callback);}
    querySelectorAll() {return [];}
    querySelector() {return null;}
    closest() {return this;}
  }
  const document = {
    documentElement: new Element(),
    createElement() {const element = new Element(); elements.push(element); return element;},
  };
  const saved = [];
  const runtime = createSourceRuntime({document, Element});
  const {createJocOverlayController} = await runtime.load('joc-overlay-controller.js');
  const controller = createJocOverlayController({onGainChange: gainDb => saved.push(gainDb)});
  controller.setManifest(true); controller.setRequested(true);
  const panel = elements.find(element => element.className === 'panel');
  const action = new Element(); action.dataset.action = 'open-diagnostics';
  panel.events.get('click')({target: action});
  assert.match(panel.innerHTML, /data-action="reset-gain"/);
  assert.match(panel.innerHTML, /min="-20" max="20"/);
  assert.match(panel.innerHTML, /−20 dB.*\+20 dB/);
  action.dataset.action = 'reset-gain';
  panel.events.get('click')({target: action});
  assert.deepEqual(saved, [0], 'reset must notify persistence even before a delayed saved setting is restored');
});

for (const recovery of ['audio lead', 'video lag']) {
  for (const state of ['latest gain', 'muted player', 'pending gain']) {
    test(`${recovery} recovery preserves ${state} and player volume`, async () => {
      const playback = await createPlaybackRuntime({segments: 20});
      const requestId = `${recovery}-${state}`;
      const gainControl = {target: 'offscreen', type: 'output-gain', requestId, tabId: 1, generation: 1};
      const playerControl = {target: 'offscreen', type: 'player-volume', requestId, tabId: 1, generation: 1, volume: 0.25, muted: state === 'muted player', activate: false};
      try {
        playback.start(1, requestId);
        await playback.active(requestId);
        playback.dispatch({...gainControl, gainDb: 6});
        playback.dispatch({...gainControl, gainDb: -20});
        playback.dispatch(playerControl);
        assert.equal(playback.outputGain, playerControl.muted ? 0 : 0.025);

        const previousStats = playback.workletStats.at(-1);
        assert.ok(previousStats !== undefined);
        playback.emitWorkletStats({...previousStats, currentAudioMediaSamples: recovery === 'audio lead' ? 120_000 : 0});
        if (recovery === 'video lag') playback.elapseIdle(24_000);
        const preparingCount = () => playback.messages.filter(message => message.requestId === requestId && message.phase === 'preparing').length;
        const before = preparingCount();
        playback.dispatch({target: 'offscreen', type: 'clock', tabId: 1, generation: 1, mediaTimeSamples: recovery === 'audio lead' ? 0 : 24 * 48_000, paused: true, buffering: false, playbackRate: 1, expectedDisplayTimeMs: null});
        // The restart is serialized: a newer control must update its pending gain.
        if (state === 'pending gain') playback.dispatch({...gainControl, gainDb: 6});
        await waitFor(() => preparingCount() > before, `${recovery} restart`);
        const expectedGain = state === 'pending gain' ? 6 : -20;
        const expectedAmplitude = 0.25 * 10 ** (expectedGain / 20);
        assert.equal(playback.outputGain, playerControl.muted ? 0 : expectedAmplitude);

        // Unmuting exposes the retained gain, rather than hiding a reset at zero output.
        playback.dispatch({...playerControl, muted: false});
        assert.equal(playback.outputGain, expectedAmplitude);
        playback.dispatch({...gainControl, generation: 0, gainDb: 20});
        playback.dispatch({...gainControl, requestId: 'stale', gainDb: 20});
        assert.equal(playback.outputGain, expectedAmplitude);

        // A subsequent in-place restart must retain the recovered live value too.
        const beforeDialnorm = preparingCount();
        playback.dispatch({target: 'offscreen', type: 'dialnorm', tabId: 1, generation: 1, mode: 'calibrated'});
        await waitFor(() => preparingCount() > beforeDialnorm, 'dialnorm restart after resync');
        assert.equal(playback.outputGain, expectedAmplitude);
      } finally {playback.close();}
    });
  }
}

test('WSOLA commits only played media, ramps across seeks and rejects stale PCM', async () => {
  const {Processor} = await processorWithConstantPcm();
  for (const rate of [0.5, 0.75, 1.25, 1.5, 2, 3]) {
    const p = new Processor();
    const send = (generation, type, props = {}) => p.port.onmessage({data: {type, generation, ...props}});
    const clock = (gen, mediaTimeSamples, playbackRate, buffering = false) =>
      send(gen, 'clock', {mediaTimeSamples, playbackRate, paused: false, buffering});
    const render = () => {
      const out = [new Float32Array(128), new Float32Array(128)];
      p.process([], [out]);
      assert.deepEqual(out[0], out[1]);
      return out[0];
    };
    const start = (gen, pts, level) => {
      send(gen, 'reset');
      send(gen, 'arm');
      clock(gen, pts, rate);
      for (let n = 0; n < 20; n++) {
        send(gen, 'pcm', {sequence: n + 1, ptsSamples: pts + n * 1536, buffer: new Float32Array(3072).fill(level).buffer});
      }
    };
    start(1, 0, 0.5);
    const first = render();
    assert.equal(first[0], 0);
    assert.equal(first[64], 0.25);
    for (let n = 1; n < 32; n++) assert.ok(render().every(v => v === 0.5));
    const now = 4096 * rate;
    assert.equal(p.timestampedQueue.currentMediaSamples(), now);
    clock(1, now, 1);
    assert.ok(render().every(v => v === 0.5));
    send(2, 'reset');
    start(3, 96000, -0.5);
    send(2, 'pcm', {sequence: 99, ptsSamples: 0, buffer: new Float32Array(3072).fill(1).buffer});
    clock(2, 0, 1);
    const fade = render();
    assert.equal(fade[0], 0.5);
    assert.ok(Math.abs(fade[64]) < 1e-6 && fade[127] < -0.499);
    clock(3, 96000 + 128 * rate, rate, true);
    const tail = render();
    assert.ok(tail[0] < -0.499 && Math.abs(tail[127]) < 0.001);
    assert.ok(render().every(v => v === 0));
    clock(3, 96000 + 128 * rate, rate);
    assert.equal(render()[64], -0.25);
  }
});

test('stereo-linked stretching keeps the broadband interaural delay peak', async () => {
  const {Processor} = await processorWithConstantPcm();
  const samples = new Float32Array(96000);
  let seed = 123;
  for (let i = 0; i < 48000; i++) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    samples[2 * i] = seed / 4294967296 - 0.5;
    if (i >= 17) samples[2 * i + 1] = 0.6 * samples[2 * (i - 17)];
  }
  for (const playbackRate of [0.5, 1.5, 3]) {
    const p = new Processor();
    const send = (type, props = {}) => p.port.onmessage({data: {type, generation: 1, ...props}});
    send('reset');
    send('arm');
    send('clock', {mediaTimeSamples: 0, paused: false, buffering: false, playbackRate});
    send('pcm', {ptsSamples: 0, buffer: samples.buffer, sequence: 1});
    const l = new Float32Array(12800);
    const r = new Float32Array(l.length);
    for (let i = 0; i < l.length; i += 128) p.process([], [[l.subarray(i, i+128), r.subarray(i, i+128)]]);
    let peak = -Infinity;
    let lag = null;
    for (let d = -32; d <= 32; d++) {
      let xy = 0, xx = 0, yy = 0;
      for (let i = 512; i < l.length - 32; i++) {
        xy += l[i] * r[i+d];
        xx += l[i] ** 2;
        yy += r[i+d] ** 2;
      }
      const corr = xy / Math.sqrt(xx * yy);
      if (corr > peak) {peak = corr; lag = d;}
    }
    assert.equal(lag, 17);
    assert.ok(peak > 0.98);
  }
});

test('short terminal PCM drains at variable rate without a full WSOLA window', async () => {
  const {Processor} = await processorWithConstantPcm();
  for (const playbackRate of [0.5, 1.5, 3]) {
    const p = new Processor();
    const send = (type, props = {}) => p.port.onmessage({data: {type, generation: 1, ...props}});
    send('reset');
    send('arm');
    send('clock', {mediaTimeSamples: 0, paused: false, buffering: false, playbackRate});
    send('pcm', {ptsSamples: 0, sequence: 1, buffer: new Float32Array(768 * 2).fill(0.5).buffer});
    send('end');
    const quantum = () => {
      const left = new Float32Array(128);
      p.process([], [[left, new Float32Array(128)]]);
      return left;
    };
    assert.ok(quantum()[64] > 0.2);
    for (let n = 1; n < 768 / playbackRate / 128; n++) quantum();
    assert.equal(p.timestampedQueue.queuedAudioMs(), 0);
    quantum();
    assert.ok(quantum().every(v => v === 0));
  }
});
