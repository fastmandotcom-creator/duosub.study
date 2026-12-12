import { invokeSafe } from '../platform/tauri';
import type { TranslateRequest, Translator } from './types';

const CACHE_SIZE = 200;

/**
 * Free Google Translate endpoint (no key). Text only: audio never leaves the machine.
 * Results are cached per (target language, text) because the endpoint is rate-limited.
 */
export class GoogleTranslator implements Translator {
  readonly id = 'google' as const;
  readonly label = 'Google Translate (free)';
  readonly requiresKey = false;
  private readonly cache = new Map<string, string>();

  async translate(
    req: TranslateRequest,
    onDelta: (delta: string, accumulated: string) => void,
  ): Promise<string> {
    const key = `${req.targetLanguage}\u0000${req.text}`;
    const cached = this.cacheGet(key);
    if (cached !== undefined) {
      onDelta(cached, cached);
      return cached;
    }
    const translated = await googleTranslate(req.text, req.targetLanguage, req.signal);
    this.cachePut(key, translated);
    onDelta(translated, translated);
    return translated;
  }

  private cacheGet(key: string): string | undefined {
    const value = this.cache.get(key);
    if (value !== undefined) {
      this.cache.delete(key);
      this.cache.set(key, value);
    }
    return value;
  }

  private cachePut(key: string, value: string): void {
    this.cache.set(key, value);
    if (this.cache.size > CACHE_SIZE) {
      const oldest = this.cache.keys().next().value;
      if (oldest !== undefined) this.cache.delete(oldest);
    }
  }
}

/**
 * The gtx host is blocked on some networks (Google answers with a "Sorry" page), so the
 * lighter clients5 endpoint is tried first and the classic one is the fallback.
 */
export async function googleTranslate(
  text: string,
  targetLanguage: string,
  signal?: AbortSignal,
): Promise<string> {
  const encoded = encodeURIComponent(text);
  const primary =
    `https://clients5.google.com/translate_a/t?client=dict-chrome-ex&sl=auto&tl=${encodeURIComponent(targetLanguage)}&q=${encoded}`;
  const fallback =
    `https://translate.googleapis.com/translate_a/single?client=gtx&sl=auto&tl=${encodeURIComponent(targetLanguage)}&dt=t&q=${encoded}`;

  const first = await fetchOne(primary, signal);
  if (first !== null) return first;
  const second = await fetchOne(fallback, signal);
  if (second !== null) return second;
  throw new Error('Dịch thất bại: Google không trả kết quả.');
}

async function fetchOne(url: string, signal?: AbortSignal): Promise<string | null> {
  try {
    // In the desktop app the request must go through Rust: Google sends no CORS
    // header, so a webview fetch would always be blocked.
    const native = await invokeSafe<string>('http_text', { url });
    if (native !== null) return parseGoogleResponse(JSON.parse(native) as unknown);
    const response = await fetch(url, { signal });
    if (!response.ok) return null;
    return parseGoogleResponse((await response.json()) as unknown);
  } catch {
    return null;
  }
}

/** Parses both shapes: clients5 `[["vi text","en"]]`, gtx `[[["vi",...]],...]`. */
export function parseGoogleResponse(value: unknown): string | null {
  if (!Array.isArray(value) || !Array.isArray(value[0])) return null;
  const first = value[0] as unknown[];
  if (first.length === 0) return null;
  if (Array.isArray(first[0])) {
    const parts: string[] = [];
    for (const segment of first) {
      if (Array.isArray(segment) && typeof segment[0] === 'string') parts.push(segment[0]);
    }
    const joined = parts.join('').trim();
    return joined === '' ? null : joined;
  }
  return typeof first[0] === 'string' && first[0].trim() !== '' ? first[0].trim() : null;
}
