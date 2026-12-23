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
          { translatedText: '', sourceText: 'dòng cũ', final: true },
          { translatedText: '', sourceText: 'dòng mới', final: false },
        ],
        visible: true,
        showSource: true,
        fontSize: 18,
      }),
    );

    const entries = document.querySelectorAll('.overlay-entry');
    expect(entries).toHaveLength(2);
    expect(entries[1]?.getAttribute('data-overlay-newest')).toBe('true');
    expect(entries[0]?.getAttribute('data-overlay-newest')).toBeNull();
  });
});
