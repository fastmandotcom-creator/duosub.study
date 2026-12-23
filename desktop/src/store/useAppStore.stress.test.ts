// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useAppStore } from './useAppStore';
import type { BridgeEvent } from '@duosub/caption-contract';

function finalSegment(index: number): BridgeEvent {
  return {
    seq: index + 1,
    ts: 1_700_000_000_000 + index,
    kind: 'segment',
    session_id: 'session-1',
    segment_id: index,
    text: `line ${index}`,
    final: true,
    source: 'system',
    language: 'en',
    t0_ms: index * 1000,
    t1_ms: index * 1000 + 900,
  };
}

/** A long meeting: far more lines than the UI ring holds. */
const N = 500;

beforeEach(() => {
  useAppStore.setState({
    lastSeq: 0,
    rows: [],
    interimText: '',
    sessionActive: false,
    sessionId: '',
    // No translation pipeline in this test: measure the event path itself.
    settings: { ...useAppStore.getState().settings, translationProvider: 'none' },
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  useAppStore.setState({ lastSeq: 0, rows: [], interimText: '' });
});

describe('useAppStore live event stress', () => {
  it('keeps the row ring bounded and commits once per event', () => {
    vi.spyOn(Date, 'now').mockReturnValue(1_700_000_000_000);
    const writes = vi.spyOn(Storage.prototype, 'setItem');
    const events = Array.from({ length: N }, (_, index) => finalSegment(index));

    const started = performance.now();
    for (const event of events) {
      useAppStore.getState().handleEvent(event);
    }
    const elapsed = performance.now() - started;

    const state = useAppStore.getState();
    // eslint-disable-next-line no-console -- the measurement IS the evidence
    console.log(
      `[stress] ${N} finals in ${elapsed.toFixed(1)} ms (${((elapsed * 1000) / N).toFixed(1)} µs/event) · persisted writes ${writes.mock.calls.length} · rows ring ${state.rows.length}`,
    );

    expect(state.rows).toHaveLength(80);
    expect(state.lastSeq).toBe(N);
    // Every extra set() is another storage write and another subscriber render.
    expect(writes.mock.calls.length).toBe(N);
  });
});
