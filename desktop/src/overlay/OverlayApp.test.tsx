// @vitest-environment jsdom
import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { OverlayApp } from './OverlayApp';

const mocked = vi.hoisted(() => ({
  captionListener: undefined as ((payload: unknown) => void) | undefined,
}));

vi.mock('../platform/tauri', () => ({
  emitSafe: vi.fn(() => Promise.resolve()),
  listenSafe: vi.fn((event: string, callback: (payload: unknown) => void) => {
    if (event === 'duosub:caption') mocked.captionListener = callback;
    return Promise.resolve(() => undefined);
  }),
}));

beforeEach(() => {
  mocked.captionListener = undefined;
});

afterEach(() => {
  // No vitest globals here, so @testing-library cannot install its automatic cleanup.
  cleanup();
});

describe('OverlayApp', () => {
  it('takes its labels from the i18n table instead of hardcoded copy', () => {
    render(<OverlayApp />);

    // These are the table's Vietnamese values - the old hardcoded copy differed.
    expect(screen.getByLabelText('Ẩn overlay')).toBeTruthy();
    expect(screen.getByLabelText('Dịch sang')).toBeTruthy();
    expect(screen.getByTitle('Kéo để di chuyển')).toBeTruthy();
    expect(screen.getByText(/Chưa có phụ đề/)).toBeTruthy();
  });

  it('renders the rolling window with the newest entry marked', () => {
    render(<OverlayApp />);

    act(() =>
      mocked.captionListener?.({
        rows: [
          { translatedText: 'dòng cũ đã dịch', sourceText: 'old line', final: true, translationState: 'done' },
          { translatedText: '', sourceText: 'dòng mới', final: false, translationState: 'none' },
        ],
        visible: true,
        showSource: true,
        fontSize: 18,
      }),
    );

    const entries = document.querySelectorAll('.overlay-entry');
    expect(entries).toHaveLength(2);
    // Newest first in the DOM: the column-reverse body paints it at the BOTTOM, and
    // overflow clips the oldest instead of the line being spoken.
    expect(entries[0]?.getAttribute('data-overlay-newest')).toBe('true');
    expect(entries[1]?.getAttribute('data-overlay-newest')).toBeNull();
  });

  it('reserves the big line for the translation instead of flipping languages', () => {
    render(<OverlayApp />);
    const push = (row: Record<string, unknown>) =>
      act(() =>
        mocked.captionListener?.({
          rows: [row],
          visible: true,
          showSource: true,
          fontSize: 18,
        }),
      );

    // Translation still coming: the source must NOT occupy (and then leave) the big slot.
    push({ translatedText: '', sourceText: 'hello there', final: true, translationState: 'pending' });
    expect(document.querySelector('.overlay-line')?.textContent).toBe('…');
    expect(document.querySelector('.overlay-source')?.textContent).toBe('hello there');

    // Translation landed: same slots, only the big line changes.
    push({ translatedText: 'xin chào', sourceText: 'hello', final: true, translationState: 'done' });
    expect(document.querySelector('.overlay-line')?.textContent).toBe('xin chào');
    expect(document.querySelector('.overlay-source')?.textContent).toBe('hello');
  });

  it('marks a failed translation instead of passing the source off as the translation', () => {
    render(<OverlayApp />);
    act(() =>
      mocked.captionListener?.({
        rows: [{ translatedText: '', sourceText: 'hello there', final: true, translationState: 'error' }],
        visible: true,
        showSource: true,
        fontSize: 18,
      }),
    );

    const line = document.querySelector('.overlay-line');
    // The text is not lost, but it is clearly the source (marked + styled as such).
    expect(line?.textContent).toContain('hello there');
    expect(line?.textContent).toContain('⚠');
    expect(line?.className).toContain('overlay-untranslated');
    expect(document.querySelector('.overlay-source')).toBeNull();
  });

  it('shows live speech as its own source line with the voice meter', () => {
    render(<OverlayApp />);
    act(() =>
      mocked.captionListener?.({
        rows: [{ translatedText: 'hello wor', sourceText: 'hello wor', final: false, translationState: 'none' }],
        visible: true,
        showSource: true,
        fontSize: 18,
      }),
    );

    // Never in the translation slot: the big line only ever holds the target language.
    expect(document.querySelector('.overlay-line')).toBeNull();
    const live = document.querySelector('.overlay-live');
    expect(live?.textContent).toContain('hello wor');
    // The meter trails the text: it marks the end of what is being said right now.
    expect(live?.lastElementChild?.className).toContain('overlay-eq');
  });
});
