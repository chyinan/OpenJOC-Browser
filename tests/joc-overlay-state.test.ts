// pattern: Functional Core

import {advanceOverlayState, createOverlayState, needsOverlayMarkupRebuild, overlayRendererLabel, resetOverlayState, type OverlayEvent} from '../src/joc-overlay-state.js';
import {normalizeHrtfSelection} from '../src/hrtf-presets.js';

function assert(condition: boolean, message: string): void {
  if (!condition) throw new Error(message);
}

function apply(state: ReturnType<typeof createOverlayState>, event: OverlayEvent): ReturnType<typeof createOverlayState> {
  return advanceOverlayState(state, event);
}

function run(): void {
  let state = createOverlayState();
  assert(state.mode === 'hidden', 'the controller is hidden before detection');

  state = apply(state, {type: 'manifest', hasJoc: true});
  assert(state.mode === 'detected', 'a JOC manifest opens the detection notice');
  state = apply(state, {type: 'enable'});
  assert(state.mode === 'active', 'enable enters the active control panel');
  state = apply(state, {type: 'collapse'});
  assert(state.mode === 'collapsed', 'collapse leaves the minimum status capsule');
  state = apply(state, {type: 'expand'});
  assert(state.mode === 'active', 'expand returns to the active panel');
  state = apply(state, {type: 'open-diagnostics'});
  assert(state.mode === 'diagnostics', 'advanced diagnostics are a separate layer');
  state = apply(state, {type: 'open-raw'});
  assert(state.mode === 'raw', 'raw JSON is nested below advanced diagnostics');
  state = apply(state, {type: 'close-diagnostics'});
  assert(state.mode === 'active', 'closing diagnostics returns to the normal panel');

  state = apply(state, {type: 'error'});
  assert(state.mode === 'error' && !state.errorDetailsOpen, 'errors close technical details by default');
  state = apply(state, {type: 'toggle-error-details'});
  assert(state.errorDetailsOpen, 'error details can be expanded');
  state = apply(state, {type: 'return-native'});
  assert(state.mode === 'hidden', 'returning to native audio hides the controller');

  state = apply(state, {type: 'manifest', hasJoc: true});
  assert(state.mode === 'hidden', 'dismissed detection does not reappear for the same page');
  state = apply(state, {type: 'manual-open'});
  assert(state.mode === 'detected', 'manual open can revisit the JOC detection notice');
  state = apply(state, {type: 'disable'});
  assert(state.mode === 'detected', 'disabling OpenJOC returns to the JOC detection notice');

  state = apply(createOverlayState(), {type: 'manual-open'});
  assert(state.mode === 'nonjoc', 'manual open on a non-JOC page shows only the minimal notice');
  state = apply(state, {type: 'close-nonjoc'});
  assert(state.mode === 'hidden', 'closing the non-JOC notice hides the controller');

  state = apply(createOverlayState(), {type: 'set-renderer', renderer: 'binaural-headphones'});
  assert(state.renderer === 'binaural-headphones', 'available Binaural renderer can be explicitly selected');
  state = apply(state, {type: 'set-hrtf', hrtf: 'sadie-ii-d2-kemar'});
  assert(state.hrtf === 'sadie-ii-d2-kemar', 'built-in HRTF selection is retained in controller state');
  state = apply(state, {type: 'set-hrtf', hrtf: normalizeHrtfSelection('custom-sofa')});
  assert(state.hrtf === 'custom-sofa', 'custom SOFA selection is retained in controller state');
  state = apply(state, {type: 'set-dialnorm', mode: 'unity'});
  assert(state.dialnorm === 'unity', 'dialnorm selection is retained in controller state');
  state = apply(state, {type: 'set-always-enabled', enabled: true});
  assert(state.alwaysEnabled, 'always-enable preference can be enabled');
  assert(createOverlayState().language === 'zh-CN', 'the controller starts in the default Chinese interface');
  state = apply(state, {type: 'set-language', language: 'en'});
  assert(state.language === 'en', 'the advanced panel can switch the interface to English');
  const reset = resetOverlayState(state);
  assert(reset.mode === 'hidden', 'reset clears the display lifecycle');
  assert(reset.renderer === 'binaural-headphones', 'reset preserves the selected renderer');
  assert(reset.hrtf === 'custom-sofa', 'reset preserves the selected Custom SOFA source');
  assert(reset.dialnorm === 'unity', 'reset preserves the selected Dialnorm mode');
  assert(reset.alwaysEnabled, 'reset preserves the always-enable preference');
  assert(reset.language === 'en', 'reset preserves the selected interface language');
  assert(overlayRendererLabel(reset.renderer) === 'Binaural (Headphones)', 'renderer label describes the active renderer');

  let collapsedState = createOverlayState();
  assert(!collapsedState.collapsed, 'the controller starts expanded by default');
  collapsedState = apply(collapsedState, {type: 'manifest', hasJoc: true});
  collapsedState = apply(collapsedState, {type: 'enable'});
  collapsedState = apply(collapsedState, {type: 'collapse'});
  assert(collapsedState.mode === 'collapsed' && collapsedState.collapsed, 'collapsing persists the minimized preference');
  const afterReset = resetOverlayState(collapsedState);
  assert(afterReset.mode === 'hidden' && afterReset.collapsed, 'reset preserves the minimized preference');
  let reenabled = apply(apply(afterReset, {type: 'manifest', hasJoc: true}), {type: 'enable'});
  assert(reenabled.mode === 'collapsed' && reenabled.collapsed, 'enabling with a remembered minimized preference enters collapsed mode');
  reenabled = apply(reenabled, {type: 'error'});
  assert(reenabled.mode === 'error' && reenabled.collapsed, 'errors still force the error panel open without clearing the preference');
  reenabled = apply(apply(reenabled, {type: 'close-error'}), {type: 'enable'});
  assert(reenabled.mode === 'collapsed', 're-enabling after closing an error restores collapsed mode');
  reenabled = apply(reenabled, {type: 'expand'});
  assert(reenabled.mode === 'active' && !reenabled.collapsed, 'expanding clears the minimized preference');
  assert(apply(apply(resetOverlayState(reenabled), {type: 'manifest', hasJoc: true}), {type: 'enable'}).mode === 'active', 'subsequent enable enters active mode after expanding');
  const synced = apply(reenabled, {type: 'set-collapsed', collapsed: true});
  assert(synced.mode === 'collapsed' && synced.collapsed, 'set-collapsed collapses an active panel');
  const unsynced = apply(synced, {type: 'set-collapsed', collapsed: false});
  assert(unsynced.mode === 'active' && !unsynced.collapsed, 'set-collapsed expands a collapsed panel');

  assert(!needsOverlayMarkupRebuild('active', 'active'), 'repeated active status updates preserve interactive DOM');
  assert(!needsOverlayMarkupRebuild('active', 'buffering'), 'buffering status updates preserve interactive DOM');
  assert(needsOverlayMarkupRebuild('active', 'error'), 'entering the error state changes the overlay structure');
  assert(!needsOverlayMarkupRebuild('error', 'error'), 'repeated error updates preserve error controls');
}

run();
