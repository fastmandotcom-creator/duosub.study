import { describe, expect, it } from 'vitest';

import { DEFAULT_SETTINGS } from '../store/useAppStore';
import { DESKTOP_SOURCES, enabledSources, formatElapsed } from './liveModel';

describe('desktop live view model', () => {
  it('is the single source of truth for the device x signal matrix', () => {
    expect(DESKTOP_SOURCES.map((source) => source.id)).toEqual([
      'system',
      'microphone',
      'phone',
      'phone-mic',
    ]);
    expect(DESKTOP_SOURCES.filter((source) => source.device === 'machine')).toHaveLength(2);
    expect(DESKTOP_SOURCES.filter((source) => source.device === 'phone')).toHaveLength(2);
  });

  it('lists only the enabled signals, in stable device order', () => {
    const base = { ...DEFAULT_SETTINGS, includeSystem: true, includePhone: true };
    expect(enabledSources(base).map((source) => source.id)).toEqual(['system', 'phone']);

    const all = {
      ...base,
      includeMicrophone: true,
      includePhoneMic: true,
    };
    expect(enabledSources(all).map((source) => source.id)).toEqual([
      'system',
      'microphone',
      'phone',
      'phone-mic',
    ]);
  });

  it('formats elapsed time as mm:ss and never goes negative', () => {
    expect(formatElapsed(0)).toBe('00:00');
    expect(formatElapsed(12_400)).toBe('00:12');
    expect(formatElapsed(61_000)).toBe('01:01');
    expect(formatElapsed(-5_000)).toBe('00:00');
  });
});
