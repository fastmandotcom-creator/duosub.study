import type { TranslationKey } from '../i18n';
import type { Settings } from '../store/useAppStore';

/**
 * Pure view model for the Live screen. The four audio signals are defined ONCE here so the
 * source matrix, the honest status line and the tests all agree on order and labelling —
 * no hand-listed arrays in components (the source of "one pill says X, status says Y" bugs).
 */
export interface DesktopSource {
  /** Bridge signal name sent in `/sessions/start`. */
  id: 'system' | 'microphone' | 'phone' | 'phone-mic';
  /** i18n key used in the status line ("Đang nghe: …"). */
  labelKey: TranslationKey;
  /** i18n key on the pill itself (the signal, not the device). */
  pillKey: TranslationKey;
  /** Group the pill belongs to in the device × signal matrix. */
  device: 'machine' | 'phone';
  enabled: (settings: Settings) => boolean;
}

export const DESKTOP_SOURCES: readonly DesktopSource[] = [
  {
    id: 'system',
    labelKey: 'sourceSystem',
    pillKey: 'audio',
    device: 'machine',
    enabled: (s) => s.includeSystem,
  },
  {
    id: 'microphone',
    labelKey: 'sourceMic',
    pillKey: 'mic',
    device: 'machine',
    enabled: (s) => s.includeMicrophone,
  },
  {
    id: 'phone',
    labelKey: 'sourcePhone',
    pillKey: 'audio',
    device: 'phone',
    enabled: (s) => s.includePhone,
  },
  {
    id: 'phone-mic',
    labelKey: 'sourcePhoneMic',
    pillKey: 'mic',
    device: 'phone',
    enabled: (s) => s.includePhoneMic,
  },
];

export function enabledSources(settings: Settings): DesktopSource[] {
  return DESKTOP_SOURCES.filter((source) => source.enabled(settings));
}

/** `mm:ss`, clamped at zero. A clock is honest: never show a negative elapsed time. */
export function formatElapsed(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  const minutes = Math.floor(seconds / 60);
  return `${String(minutes).padStart(2, '0')}:${String(seconds % 60).padStart(2, '0')}`;
}
