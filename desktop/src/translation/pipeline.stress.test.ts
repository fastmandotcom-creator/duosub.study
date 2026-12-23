// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { TranslationPipeline } from './pipeline';
import type { CaptionRow, TranslationState } from '../caption/captionEngine';
import type { TranslateRequest, Translator } from './types';

function row(id: number, final = true): CaptionRow {
  return {
    id: `s1:${id}`,
    sessionId: 's1',
    segmentId: id,
    sourceText: `line ${id}`,
    translatedText: '',
    translationState: 'pending',
    final,
    source: 'system',
    language: 'en',
    t0Ms: id * 1000,
    t1Ms: id * 1000 + 900,
    seq: id,
    vocabularyApplied: false,
  };
}

/** Translator whose attempts stay in flight until resolved or aborted. */
class CountingTranslator implements Translator {
  readonly id = 'gemini';
  readonly label = 'test';
  readonly requiresKey = true;
  calls = 0;
  aborted = 0;
  private resolvers: Array<(text: string) => void> = [];

  translate(req: TranslateRequest): Promise<string> {
    this.calls += 1;
    return new Promise<string>((resolve, reject) => {
      this.resolvers.push(resolve);
      req.signal?.addEventListener('abort', () => {
        this.aborted += 1;
        reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
      });
    });
  }

  resolveAll(text: string): void {
    for (const resolve of this.resolvers.splice(0)) resolve(text);
  }
}

/** The in-flight index is private by design; the test reads it as a typed view. */
const pendingOf = (pipeline: TranslationPipeline): Map<string, unknown> =>
  (pipeline as unknown as { pending: Map<string, unknown> }).pending;

/** Lets every queued microtask (translation chains) drain. */
const flush = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

afterEach(() => {
  vi.useRealTimers();
});

describe('translation pipeline stress', () => {
  it('settles 500 translations and leaves no entry behind', async () => {
    const translator: Translator = {
      id: 'gemini',
      label: 'test',
      requiresKey: true,
      translate: () => Promise.resolve('ok'),
    };
    const updates: Array<[string, TranslationState]> = [];
    const pipeline = new TranslationPipeline(translator, 'vi', {
      onUpdate: (id, _text, state) => {
        updates.push([id, state]);
      },
    });

    const started = performance.now();
    for (let index = 0; index < 500; index += 1) {
      pipeline.schedule(row(index));
    }
    await flush();
    const elapsed = performance.now() - started;

    // eslint-disable-next-line no-console -- the measurement IS the evidence
    console.log(
      `[stress] 500 finals: ${elapsed.toFixed(1)} ms · updates ${updates.length} · pending entries ${pendingOf(pipeline).size}`,
    );
    expect(updates.filter(([, state]) => state === 'done')).toHaveLength(500);
    // The map indexes IN-FLIGHT work: a finished row must not stay in it forever.
    expect(pendingOf(pipeline).size).toBe(0);
  });

  it('a rescheduled row aborts the old attempt and only the newest writes', async () => {
    const translator = new CountingTranslator();
    const updates: Array<[string, string, TranslationState]> = [];
    const pipeline = new TranslationPipeline(translator, 'vi', {
      onUpdate: (id, text, state) => {
        updates.push([id, text, state]);
      },
    });

    pipeline.schedule(row(1));
    pipeline.schedule(row(1)); // a newer revision of the same row
    expect(translator.calls).toBe(2);
    expect(translator.aborted).toBe(1);

    translator.resolveAll('newest');
    await flush();

    // The aborted generation never lands a "done".
    expect(updates.filter(([, , state]) => state === 'done')).toHaveLength(1);
    expect(pendingOf(pipeline).size).toBe(0);
  });

  it('coalesces a burst of partials into one debounced translation', () => {
    vi.useFakeTimers();
    let calls = 0;
    const translator: Translator = {
      id: 'gemini',
      label: 'test',
      requiresKey: true,
      translate: () => {
        calls += 1;
        return Promise.resolve('ok');
      },
    };
    const pipeline = new TranslationPipeline(translator, 'vi', { onUpdate: () => undefined });

    for (let index = 0; index < 20; index += 1) {
      pipeline.schedule(row(1, false));
    }
    vi.advanceTimersByTime(349);
    expect(calls).toBe(0);
    vi.advanceTimersByTime(1);
    expect(calls).toBe(1);
  });
});
