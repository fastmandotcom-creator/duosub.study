import { afterEach, describe, expect, it, vi } from 'vitest';

import { GoogleTranslator, parseGoogleResponse } from './googleTranslator';

const jsonResponse = (value: unknown, ok = true) =>
  ({ ok, json: async () => value }) as unknown as Response;

describe('GoogleTranslator', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('parses the clients5 shape and reports the whole text as one delta', async () => {
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse([['xin chào', 'en']]));
    vi.stubGlobal('fetch', fetchMock);
    const deltas: string[] = [];

    const text = await new GoogleTranslator().translate(
      { text: 'hello', sourceLanguage: 'en', targetLanguage: 'vi' },
      (delta) => deltas.push(delta),
    );

    expect(text).toBe('xin chào');
    expect(deltas).toEqual(['xin chào']);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(String(fetchMock.mock.calls[0][0])).toContain('clients5.google.com');
  });

  it('falls back to the gtx endpoint when the first host fails', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse(null, false))
      .mockResolvedValueOnce(jsonResponse([[['xin chào', 'hello', null, null, 10]], null, 'en']));
    vi.stubGlobal('fetch', fetchMock);

    const text = await new GoogleTranslator().translate(
      { text: 'hello', sourceLanguage: 'en', targetLanguage: 'vi' },
      () => undefined,
    );

    expect(text).toBe('xin chào');
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(String(fetchMock.mock.calls[1][0])).toContain('translate.googleapis.com');
  });

  it('caches per target language: the same line is fetched once', async () => {
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse([['xin chào', 'en']]));
    vi.stubGlobal('fetch', fetchMock);
    const translator = new GoogleTranslator();

    await translator.translate({ text: 'hello', sourceLanguage: 'en', targetLanguage: 'vi' }, () => undefined);
    await translator.translate({ text: 'hello', sourceLanguage: 'en', targetLanguage: 'vi' }, () => undefined);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    await translator.translate({ text: 'hello', sourceLanguage: 'en', targetLanguage: 'ja' }, () => undefined);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('throws when both endpoints fail', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('offline')));
    await expect(
      new GoogleTranslator().translate(
        { text: 'x', sourceLanguage: 'en', targetLanguage: 'vi' },
        () => undefined,
      ),
    ).rejects.toThrow();
  });

  it('parses both response shapes', () => {
    expect(parseGoogleResponse([['vi', 'en']])).toBe('vi');
    expect(parseGoogleResponse([[['a', 'x'], ['b', 'y']]])).toBe('ab');
    expect(parseGoogleResponse(null)).toBeNull();
    expect(parseGoogleResponse([])).toBeNull();
  });
});
