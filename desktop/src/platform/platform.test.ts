import { describe, expect, it } from 'vitest';
import { bridgeBinaryCandidates } from './bridgeBinary';
import {
  SOURCE_LANGUAGES,
  declaredLanguagesFor,
  isLanguageSupported,
  supportedLanguagesFor,
} from './asrLanguageRegistry';
import { capabilitiesFor, defaultFamilyFor, detectHostOS } from './os';

describe('host capabilities', () => {
  it('picks the lightest family that can transcribe the language', () => {
    // Apple Speech only when the host AND the person's language can actually use it.
    expect(defaultFamilyFor('macos', 'en-US')).toBe('apple-speech');
    expect(defaultFamilyFor('macos', 'ja-JP')).toBe('apple-speech');
    // Measured: SpeechTranscriber has no Vietnamese locale (vi_VN throws), so a Vietnamese
    // Mac must start on the multilingual Whisper instead of failing its first session.
    expect(defaultFamilyFor('macos', 'vi-VN')).toBe('whisper-medium');
    expect(defaultFamilyFor('macos', 'es-ES')).toBe('whisper-medium');
    // Off macOS, a language SenseVoice covers must not force a 900 MB Whisper download.
    expect(defaultFamilyFor('windows', 'en-US')).toBe('sense-voice');
    expect(defaultFamilyFor('linux', 'en-US')).toBe('sense-voice');
    expect(defaultFamilyFor('windows', 'vi-VN')).toBe('whisper-medium');
  });

  it('reports system-audio support honestly per host', () => {
    expect(capabilitiesFor('macos').systemAudioCapture).toBe(true);
    expect(capabilitiesFor('windows').systemAudioCapture).toBe(true);
    expect(capabilitiesFor('linux').systemAudioCapture).toBe(false);
    expect(capabilitiesFor('unknown').permissionPane).toBe(false);
  });

  it('trusts the bridge platform report over the browser UA', () => {
    expect(detectHostOS('windows', 'Mozilla Mac OS X')).toBe('windows');
    expect(detectHostOS(null, 'Mozilla/5.0 (Windows NT 10.0)')).toBe('windows');
    expect(detectHostOS('', 'Mozilla/5.0 (X11; Linux x86_64)')).toBe('linux');
    expect(detectHostOS(null, '')).toBe('unknown');
  });
});

describe('ASR language capability', () => {
  it('declares the bridge contract per family', () => {
    expect(declaredLanguagesFor('apple-speech')).toEqual(['en', 'zh', 'ja', 'ko', 'yue']);
    expect(declaredLanguagesFor('sense-voice')).not.toContain('vi');
    expect(declaredLanguagesFor('whisper-medium')).toContain('vi');
    expect(declaredLanguagesFor('whisper-large-v3')).toContain('vi');
    // Unknown family = unknown capability: the UI must not disable anything.
    expect(declaredLanguagesFor('mystery-model')).toBeNull();
  });

  it('lets the bridge live report win for the selected family', () => {
    const health = { family: 'sense-voice', supported_languages: ['auto', 'en', 'ja'] };
    expect(supportedLanguagesFor('sense-voice', health)).toEqual(new Set(['en', 'ja']));
    // A report for ANOTHER family is stale for this selection: the declared registry answers.
    expect(supportedLanguagesFor('apple-speech', health)).toEqual(new Set(['en', 'zh', 'ja', 'ko', 'yue']));
  });

  it('never blocks when capability is unknown, and always allows auto', () => {
    expect(supportedLanguagesFor('mystery-model', null)).toBeNull();
    expect(isLanguageSupported('mystery-model', 'vi', null)).toBe(true);
    expect(isLanguageSupported('apple-speech', 'auto', null)).toBe(true);
    expect(isLanguageSupported('apple-speech', 'vi', null)).toBe(false);
    expect(isLanguageSupported('whisper-medium', 'vi', null)).toBe(true);
  });

  it('offers every supported language in the dropdown union, without duplicates', () => {
    const codes = new Set(SOURCE_LANGUAGES.map((item) => item.code));
    expect(codes.size).toBe(SOURCE_LANGUAGES.length);
    for (const code of declaredLanguagesFor('whisper-medium') ?? []) {
      expect(codes.has(code)).toBe(true);
    }
  });
});

describe('bridge binary resolution', () => {
  it('uses .exe and LOCALAPPDATA on Windows', () => {
    const paths = bridgeBinaryCandidates('windows', { home: 'C:/Users/Ada', appDataDir: 'C:/Data' });
    expect(paths).toContain('C:/Data/duosub-bridge.exe');
    expect(paths).toContain('C:/Users/Ada/AppData/Local/duosub/duosub-bridge.exe');
    expect(paths.some((p) => p.includes('/opt/homebrew'))).toBe(false);
  });

  it('uses ~/.local/bin on Linux and never an Apple path', () => {
    const paths = bridgeBinaryCandidates('linux', { home: '/home/ada' });
    expect(paths).toContain('/home/ada/.local/bin/duosub-bridge');
    expect(paths).toContain('/usr/local/bin/duosub-bridge');
    expect(paths.some((p) => p.toLowerCase().includes('mac'))).toBe(false);
  });

  it('honours the explicit override first and de-duplicates', () => {
    const paths = bridgeBinaryCandidates('macos', {
      envBinary: '/custom/bridge',
      appDataDir: '/custom',
    });
    expect(paths[0]).toBe('/custom/bridge');
    expect(new Set(paths).size).toBe(paths.length);
  });
});
