// @vitest-environment jsdom
import { act, cleanup, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// Deterministic render-cost probe: every committed caption row formats its timestamp once,
// so counting calls tells us exactly how many rows React re-rendered.
const mocked = vi.hoisted(() => ({ formatCalls: 0 }));
vi.mock('../history/export', async (importOriginal) => {
  const mod = await importOriginal<typeof import('../history/export')>();
  return {
    ...mod,
    formatTimestamp: (...args: Parameters<typeof mod.formatTimestamp>) => {
      mocked.formatCalls += 1;
      return mod.formatTimestamp(...args);
    },
  };
});

import { CaptionPanel } from './CaptionPanel';
import { useAppStore } from '../store/useAppStore';
import type { CaptionRow } from '../caption/captionEngine';

function row(id: number): CaptionRow {
  return {
    id: `s:${id}`,
    sessionId: 's',
    segmentId: id,
    sourceText: `line ${id}`,
    translatedText: `dòng ${id}`,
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

/** More than the ring ever holds: the panel must cost the same anyway. */
const HUNDREDS = Array.from({ length: 400 }, (_, index) => row(index));

beforeEach(() => {
  mocked.formatCalls = 0;
  useAppStore.setState({ rows: HUNDREDS, interimText: '' });
});

afterEach(() => {
  cleanup();
  useAppStore.setState({ rows: [], interimText: '' });
});

describe('CaptionPanel render cost', () => {
  it('a live partial does not re-render the committed rows', () => {
    const started = performance.now();
    render(<CaptionPanel />);
    const firstRenderMs = performance.now() - started;

    // The panel shows a bounded window, never the whole ring.
    const committed = mocked.formatCalls;
    expect(committed).toBe(60);

    const partialStarted = performance.now();
    act(() => {
      useAppStore.setState({ interimText: 'đang nói' });
    });
    const partialMs = performance.now() - partialStarted;

    // eslint-disable-next-line no-console -- the measurement IS the evidence
    console.log(
      `[perf] 400 rows: first render ${firstRenderMs.toFixed(1)} ms · partial update ${partialMs.toFixed(1)} ms · row formats ${committed} -> ${mocked.formatCalls}`,
    );
    // A partial arrives several times per second: it must not repaint the list.
    expect(mocked.formatCalls).toBe(committed);
  });
});
