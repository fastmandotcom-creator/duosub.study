import { describe, expect, it } from 'vitest';

import { DEFAULT_SETTINGS } from '../store/useAppStore';
import { DESKTOP_SOURCES, enabledSources, formatElapsed } from './liveModel';

describe('desktop live view model', () => {
  it('is the single source of truth for the source pills', () => {
    expect(DESKTOP_SOURCES.map((source) => source.id)).toEqual(['system', 'microphone']);
  });

  it('lists only the enabled signals, in stable order', () => {
    const none = { ...DEFAULT_SETTINGS, includeSystem: false, includeMicrophone: false };
    expect(enabledSources(none)).toEqual([]);

    const all = { ...none, includeSystem: true, includeMicrophone: true };
    expect(enabledSources(all).map((source) => source.id)).toEqual(['system', 'microphone']);
  });

  it('formats elapsed time as mm:ss and never goes negative', () => {
    expect(formatElapsed(0)).toBe('00:00');
    expect(formatElapsed(12_400)).toBe('00:12');
    expect(formatElapsed(61_000)).toBe('01:01');
    expect(formatElapsed(-5_000)).toBe('00:00');
  });
});
