import type { BridgeEvent } from '@duosub/caption-contract';
import { beforeEach, describe, expect, it } from 'vitest';

import { useAppStore } from './useAppStore';

/**
 * A caption pushed by an external producer (the phone page / companion app) arrives on the
 * same `/events` stream as local ASR. `handleEvent` must treat it identically: no capture
 * session is required for it to become a CaptionRow.
 */
const phoneSegment = (patch: Partial<BridgeEvent> = {}): BridgeEvent =>
  ({
    seq: 42,
    ts: 1_700_000_000_000,
    kind: 'segment',
    session_id: 'phone',
    segment_id: 1_000_000,
    text: 'hello from the phone',
    final: true,
    source: 'phone',
    language: 'en-US',
    t0_ms: 0,
    t1_ms: 0,
    ...patch,
  }) as BridgeEvent;

describe('useAppStore external caption ingest', () => {
  beforeEach(() => {
    useAppStore.setState({ lastSeq: 0, rows: [], interimText: '', sessionActive: false, lastPhoneAt: 0 });
  });

  it('records when the phone producer last sent a caption', () => {
    useAppStore.getState().handleEvent(phoneSegment());
    expect(useAppStore.getState().lastPhoneAt).toBeGreaterThan(0);
  });

  it('turns a phone-sourced final segment into a caption row', () => {
    useAppStore.getState().handleEvent(phoneSegment());

    const row = useAppStore.getState().rows.at(-1);
    expect(row?.sourceText).toBe('hello from the phone');
    expect(row?.source).toBe('phone');
    expect(row?.sessionId).toBe('phone');
    expect(row?.final).toBe(true);
    expect(useAppStore.getState().lastSeq).toBe(42);
  });

  it('keeps partials in interimText and upserts one row on the final', () => {
    useAppStore.getState().handleEvent(phoneSegment({ seq: 1, final: false, text: 'hello' }));
    expect(useAppStore.getState().interimText).toBe('hello');
    expect(useAppStore.getState().rows).toHaveLength(0);

    useAppStore.getState().handleEvent(phoneSegment({ seq: 2, final: true }));
    const rows = useAppStore.getState().rows.filter((row) => row.id === 'phone:1000000');
    expect(rows).toHaveLength(1);
    expect(rows[0].sourceText).toBe('hello from the phone');
    expect(useAppStore.getState().interimText).toBe('');
  });

  it('ignores replayed events at or below the last seq', () => {
    useAppStore.getState().handleEvent(phoneSegment({ seq: 10 }));
    useAppStore.getState().handleEvent(phoneSegment({ seq: 10, text: 'duplicate' }));
    expect(useAppStore.getState().rows).toHaveLength(1);
    expect(useAppStore.getState().rows[0].sourceText).toBe('hello from the phone');
  });
});
