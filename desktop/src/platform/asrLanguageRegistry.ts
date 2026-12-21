/**
 * ASR language capability registry - the desktop's single declaration of which spoken
 * languages each model family can transcribe.
 *
 * Mirrors the bridge contract (`bridge/src/session.rs::supported_languages`) and the extension
 * registry (`frontend-extension/src/services/caption/asrLanguageRegistry.ts`). The bridge's
 * `/health` is the runtime authority: when it reports a list for the family the user selected,
 * that list wins over anything declared here (a bridge that gained a language must not be
 * blocked by a stale desktop build).
 */
export interface SourceLanguageOption {
  code: string;
  /** Native name - identical in every UI locale (people recognise their own language). */
  label: string;
}

/**
 * Union of every language any family supports (Whisper is the superset). The settings dropdown
 * renders this whole list and disables what the selected family cannot do - a language that
 * silently disappears is how users conclude the app "does not support" their language.
 */
export const SOURCE_LANGUAGES: readonly SourceLanguageOption[] = [
  { code: 'en', label: 'English' },
  { code: 'vi', label: 'Tiếng Việt' },
  { code: 'ja', label: '日本語' },
  { code: 'zh', label: '中文' },
  { code: 'ko', label: '한국어' },
  { code: 'yue', label: '粵語' },
  { code: 'es', label: 'Español' },
  { code: 'fr', label: 'Français' },
  { code: 'de', label: 'Deutsch' },
  { code: 'ru', label: 'Русский' },
];

/**
 * The bridge's fast five (Apple Speech's on-device locales measured on macOS 26 - `vi_VN`
 * throws "unsupported configuration" - and SenseVoice's multilingual set).
 */
export const APPLE_SPEECH_LANGUAGES: readonly string[] = ['en', 'zh', 'ja', 'ko', 'yue'];
export const SENSE_VOICE_LANGUAGES: readonly string[] = ['en', 'zh', 'ja', 'ko', 'yue'];

/** Whisper is the multilingual family (Vietnamese included - live-verified). */
export const WHISPER_LANGUAGES: readonly string[] = [
  'vi',
  'en',
  'zh',
  'ja',
  'ko',
  'yue',
  'es',
  'fr',
  'de',
  'ru',
];

const FAMILY_LANGUAGES: Record<string, readonly string[]> = {
  'apple-speech': APPLE_SPEECH_LANGUAGES,
  'sense-voice': SENSE_VOICE_LANGUAGES,
  'whisper-medium': WHISPER_LANGUAGES,
  'whisper-large-v3': WHISPER_LANGUAGES,
  // The bridge resolves `auto` to its headless default (SenseVoice).
  auto: SENSE_VOICE_LANGUAGES,
};

/** Declared languages for a family, or null for an unknown family (no gate - stay honest). */
export function declaredLanguagesFor(family: string): readonly string[] | null {
  return FAMILY_LANGUAGES[family] ?? null;
}

/**
 * What the selected family can actually transcribe.
 *
 * - The bridge's live report wins when it is for THIS family (`/health` or the
 *   `POST /models/select` response the store already keeps in `health`).
 * - Otherwise the declared registry answers (bridge offline, or a family the bridge resolves
 *   differently, e.g. `auto` -> `sense-voice`).
 * - `null` = capability unknown: callers must NOT disable anything.
 */
export function supportedLanguagesFor(
  family: string,
  health?: { family?: string; supported_languages?: string[] } | null,
): ReadonlySet<string> | null {
  if (
    health?.family === family &&
    Array.isArray(health.supported_languages) &&
    health.supported_languages.length > 0
  ) {
    return new Set(health.supported_languages.filter((code) => code !== 'auto'));
  }
  const declared = declaredLanguagesFor(family);
  return declared === null ? null : new Set(declared);
}

/** `auto` is always allowed: it follows the system/model language. */
export function isLanguageSupported(
  family: string,
  language: string,
  health?: { family?: string; supported_languages?: string[] } | null,
): boolean {
  if (language === 'auto') return true;
  const supported = supportedLanguagesFor(family, health);
  return supported === null || supported.has(language);
}
