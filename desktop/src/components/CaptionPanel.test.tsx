// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { CaptionPanel } from './CaptionPanel';
import { useAppStore } from '../store/useAppStore';
import type { CaptionRow } from '../caption/captionEngine';

function row(id: number, text: string): CaptionRow {
  return {
    id: `s:${id}`,
    sessionId: 's',
    segmentId: id,
    sourceText: text,
    translatedText: '',
    translationState: 'none',
    final: true,
    source: 'system',
    language: 'en',
    t0Ms: id * 1000,
    t1Ms: id * 1000 + 900,
    seq: id,
    vocabularyApplied: false,
  };
}

beforeEach(() => {
  useAppStore.setState({ rows: [row(1, 'one')], interimText: '' });
});

afterEach(() => {
  cleanup();
  useAppStore.setState({ rows: [], interimText: '' });
});

describe('CaptionPanel auto-follow hold', () => {
  it('holds while the reader is selecting text, counts what waits, then resumes', () => {
    const { container } = render(<CaptionPanel />);
    const list = container.querySelector('.caption-list') as HTMLDivElement;
    Object.defineProperty(list, 'scrollHeight', { configurable: true, value: 1000 });
    Object.defineProperty(list, 'clientHeight', { configurable: true, value: 100 });
    list.scrollTop = 900;

    fireEvent.pointerDown(list);
    act(() => {
      useAppStore.setState({ rows: [row(1, 'one'), row(2, 'two')] });
    });

    // No yank: the row under the selection does not move.
    expect(list.scrollTop).toBe(900);
    // …but the reader is told the stream is alive.
    expect(screen.getByRole('button', { name: /Mới nhất/ }).textContent).toContain('(1)');

    fireEvent.pointerUp(list);
    expect(list.scrollTop).toBe(1000);
  });

  it('follows new lines normally when nobody is interacting', () => {
    const { container } = render(<CaptionPanel />);
    const list = container.querySelector('.caption-list') as HTMLDivElement;
    Object.defineProperty(list, 'scrollHeight', { configurable: true, value: 800 });
    Object.defineProperty(list, 'clientHeight', { configurable: true, value: 100 });

    act(() => {
      useAppStore.setState({ rows: [row(1, 'one'), row(2, 'two')] });
    });

    expect(list.scrollTop).toBe(800);
    expect(screen.queryByRole('button', { name: /Mới nhất/ })).toBeNull();
  });
});
