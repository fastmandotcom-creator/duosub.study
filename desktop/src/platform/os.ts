/**
 * OS-neutral capability layer. The bridge reports its real capabilities over /health; this module
 * only provides *defaults before the bridge is reachable* and the UI copy for each host. No file in
 * the views/store should hard-code macOS behaviour again.
 */
export type HostOS = 'macos' | 'windows' | 'linux' | 'unknown';

export interface HostCapabilities {
  /** Can the bridge capture meeting/system audio on this host? */
  systemAudioCapture: boolean;
  /** macOS 26+ SpeechAnalyzer. */
  appleSpeech: boolean;
  /** Always-on-top frameless caption window. */
  overlay: boolean;
  autostart: boolean;
  /** Native system-audio permission pane that the bridge can open. */
  permissionPane: boolean;
}

const CAPABILITIES: Record<HostOS, HostCapabilities> = {
  macos: {
    systemAudioCapture: true,
    appleSpeech: true,
    overlay: true,
    autostart: true,
    permissionPane: true,
  },
  windows: {
    systemAudioCapture: true, // WASAPI loopback in the bridge
    appleSpeech: false,
    overlay: true,
    autostart: true,
    permissionPane: false,
  },
  linux: {
    systemAudioCapture: false, // PulseAudio/PipeWire backend not ported yet
    appleSpeech: false,
    overlay: true,
    autostart: true,
    permissionPane: false,
  },
  unknown: {
    systemAudioCapture: false,
    appleSpeech: false,
    overlay: false,
    autostart: false,
    permissionPane: false,
  },
};

export function capabilitiesFor(os: HostOS): HostCapabilities {
  return CAPABILITIES[os];
}

/** Prefer the bridge's own report; fall back to the webview UA only while offline. */
export function detectHostOS(bridgePlatform?: string | null, userAgent?: string): HostOS {
  if (bridgePlatform === 'macos' || bridgePlatform === 'windows' || bridgePlatform === 'linux') {
    return bridgePlatform;
  }
  const ua = (userAgent ?? (typeof navigator === 'undefined' ? '' : navigator.userAgent)).toLowerCase();
  if (ua.includes('mac os') || ua.includes('macos')) return 'macos';
  if (ua.includes('windows')) return 'windows';
  if (ua.includes('linux') || ua.includes('x11')) return 'linux';
  return 'unknown';
}

/**
 * Languages Apple's on-device SpeechTranscriber covers in this product (the bridge's
 * `apple-speech` family). Measured on macOS 26: `SpeechTranscriber.supportedLocales` has no
 * Vietnamese, and asking for `vi_VN` throws "unsupported configuration" at session start.
 * Keep in sync with `ASR_FAMILY_CAPABILITY['apple-speech']` in the extension registry.
 */
const APPLE_SPEECH_LANGUAGES = new Set(['en', 'zh', 'ja', 'ko', 'yue']);

/**
 * Languages the bridge's fast multilingual SenseVoice covers. Outside them it garbles text,
 * so it is never a default there; inside them it beats a 900 MB Whisper download.
 */
const SENSE_VOICE_LANGUAGES = new Set(['en', 'zh', 'ja', 'ko', 'yue']);

/**
 * ASR family a fresh install should start on: the lightest family that can transcribe the
 * person's own language. Apple Speech is macOS-only and covers a small locale set, so defaulting
 * to it blindly makes a Vietnamese Mac fail on its first session; the multilingual Whisper
 * medium is the honest floor everywhere else. SenseVoice is the BRIDGE's headless default, never
 * a client default: it garbles any language outside its five.
 */
export function defaultFamilyFor(os: HostOS, preferredLanguage: string): string {
  const base = preferredLanguage.toLowerCase().split(/[-_]/)[0] ?? '';
  if (os === 'macos' && APPLE_SPEECH_LANGUAGES.has(base)) return 'apple-speech';
  // Off macOS (or outside Apple's locales) the fast multilingual engine is the better
  // default than making the user download Whisper medium first.
  if (SENSE_VOICE_LANGUAGES.has(base)) return 'sense-voice';
  return 'whisper-medium';
}

export const OS_LABEL: Record<HostOS, string> = {
  macos: 'macOS',
  windows: 'Windows',
  linux: 'Linux',
  unknown: 'Unknown',
};
