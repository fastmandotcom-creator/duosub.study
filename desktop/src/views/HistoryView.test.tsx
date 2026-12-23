// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { HistoryView } from './HistoryView';
import { useAppStore, type SessionRecord } from '../store/useAppStore';
import type { CaptionRow } from '../caption/captionEngine';

function row(id: number, text: string): CaptionRow {
  return {
    id: `s:${id}`,
    sessionId: 's',
    segmentId: id,
    sourceText: text,
    translatedText: `dịch ${text}`,
    translationState: 'done',
    final: true,
    source: 'system',
    language: 'en',
    t0Ms: id * 1000,
    t1Ms: id * 1000 + 900,
    seq: id,
    vocabularyApplied: false,
  };
}

const SESSION: SessionRecord = {
  id: 'session-1',
  startedAt: 1_700_000_000_000,
  endedAt: 1_700_000_060_000,
  language: 'en',
  family: 'sense-voice',
  rows: [row(1, 'hello'), row(2, 'again')],
};

afterEach(() => {
  cleanup();
  useAppStore.setState({ sessions: [], rows: [] });
});

describe('HistoryView', () => {
  it('shows the empty state and disables export when nothing was captured', () => {
    useAppStore.setState({ sessions: [], rows: [] });
    render(<HistoryView />);

    expect(screen.getByRole('heading', { level: 1, name: 'Lịch sử phiên' })).toBeTruthy();
    expect(screen.getByText('0 phiên đã lưu trên máy này.')).toBeTruthy();
    expect(screen.getByRole('heading', { level: 2, name: 'Phiên hiện tại' })).toBeTruthy();
    expect(screen.getByRole('heading', { level: 2, name: 'Chưa có phiên nào được lưu.' })).toBeTruthy();
    for (const label of ['SRT', 'VTT', 'TXT']) {
      expect(screen.getByRole('button', { name: label }).matches(':disabled')).toBe(true);
    }
  });

  it('lists a saved session and opens its transcript', () => {
    useAppStore.setState({ sessions: [SESSION], rows: [] });
    render(<HistoryView />);

    expect(screen.getByText('1 phiên đã lưu trên máy này.')).toBeTruthy();
    expect(screen.getByText(/sense-voice/)).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: '▾' }));
    expect(screen.getByText('hello')).toBeTruthy();
    expect(screen.getByText('again')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: '▴' }));
    expect(screen.queryByText('hello')).toBeNull();
  });
});
