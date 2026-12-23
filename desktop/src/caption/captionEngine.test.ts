import { describe, expect, it } from 'vitest';
import type { SegmentPayload } from '@duosub/caption-contract';
import {
  applySegment,
  groupForReading,
  MAX_UNGROUPED_BLOCK_MS,
  overlayRows,
  overlayScrollAnchor,
  shouldHoldCaptionFollow,
  rowId,
  setTranslation,
  speakerBadge,
  visibleRows,
  type CaptionRow,
} from './captionEngine';
import { applyVocabulary } from '../vocabulary/vocabulary';

const segment = (overrides: Partial<SegmentPayload> = {}): SegmentPayload => ({
  session_id: 's1',
  segment_id: 1,
  text: 'hello',
  final: false,
  source: 'system',
  language: 'en',
  t0_ms: 100,
  t1_ms: 500,
  ...overrides,
});

describe('caption engine', () => {
  it('upserts a partial into its final utterance instead of appending a second row', () => {
    let rows: readonly CaptionRow[] = [];
    rows = applySegment(rows, segment({ text: 'hel' }), 1);
    rows = applySegment(rows, segment({ text: 'hello world', final: true }), 2);
    expect(rows).toHaveLength(1);
    expect(rows[0].id).toBe(rowId('s1', 1));
    expect(rows[0].sourceText).toBe('hello world');
    expect(rows[0].final).toBe(true);
    expect(rows[0].seq).toBe(2);
  });

  it('invalidates an existing translation when the source text changes', () => {
    let rows: readonly CaptionRow[] = [];
    rows = applySegment(rows, segment(), 1);
    rows = setTranslation(rows, rows[0].id, 'xin chào', 'done');
    rows = applySegment(rows, segment({ text: 'hello there' }), 2);
    expect(rows[0].translatedText).toBe('xin chào');
    expect(rows[0].translationState).toBe('pending');
  });

  it('keeps a translation when only the final flag flips', () => {
    let rows: readonly CaptionRow[] = applySegment([], segment(), 1);
    rows = setTranslation(rows, rows[0].id, 'xin chào', 'done');
    rows = applySegment(rows, segment({ final: true }), 2);
    expect(rows[0].translatedText).toBe('xin chào');
    expect(rows[0].translationState).toBe('done');
  });

  it('applies vocabulary and flags it on the row', () => {
    const rows = applySegment([], segment({ text: 'Fumihiko speaks' }), 1, (text) =>
      applyVocabulary(text, [{ id: '1', from: 'Fumihiko', to: 'Phu Hao', enabled: true }]),
    );
    expect(rows[0].sourceText).toBe('Phu Hao speaks');
    expect(rows[0].vocabularyApplied).toBe(true);
  });

  it('keeps the origin of an externally ingested caption on its row', () => {
    const rows = applySegment([], segment({ text: 'xin chào', source: 'extension', origin: 'extension' }), 1);
    expect(rows[0].origin).toBe('extension');
    expect(rows[0].source).toBe('extension');
  });

  it('caps the ring and returns only the newest rows for display', () => {
    let rows: readonly CaptionRow[] = [];
    for (let i = 0; i < 85; i += 1) rows = applySegment(rows, segment({ segment_id: i }), i);
    expect(rows).toHaveLength(80);
    expect(visibleRows(rows, 2).map((row) => row.segmentId)).toEqual([83, 84]);
  });

  it('carries the turn id from the wire onto the row', () => {
    const rows = applySegment([], segment({ final: true, turn: 4 }), 1);
    expect(rows[0].turn).toBe(4);
  });

  it('groups adjacent rows of one turn and never merges across another speaker', () => {
    let rows: readonly CaptionRow[] = [];
    rows = applySegment(rows, segment({ segment_id: 1, final: true, turn: 1 }), 1);
    rows = applySegment(rows, segment({ segment_id: 2, final: true, turn: 1 }), 2);
    rows = applySegment(rows, segment({ segment_id: 3, final: true, turn: 2 }), 3);
    rows = applySegment(rows, segment({ segment_id: 4, final: true, turn: 1 }), 4);

    expect(groupForReading(rows).map((group) => group.rows.map((row) => row.segmentId))).toEqual([
      [1, 2],
      [3],
      [4],
    ]);
  });

  it('groups rows without a turn by source, and splits on a source change or the reading cap', () => {
    let rows: readonly CaptionRow[] = [];
    rows = applySegment(rows, segment({ segment_id: 1, t0_ms: 0, t1_ms: 2_000 }), 1);
    rows = applySegment(rows, segment({ segment_id: 2, t0_ms: 2_100, t1_ms: 4_000 }), 2);
    expect(groupForReading(rows).map((group) => group.rows.map((row) => row.segmentId))).toEqual([[1, 2]]);

    // A different capture stream is a different block.
    rows = applySegment(rows, segment({ segment_id: 3, source: 'microphone', t0_ms: 4_100, t1_ms: 5_000 }), 3);
    expect(groupForReading(rows).map((group) => group.rows.length)).toEqual([2, 1]);

    // The cap bounds a monologue: a row past MAX_UNGROUPED_BLOCK_MS from the block head starts a new one.
    rows = applySegment(
      rows,
      segment({ segment_id: 4, source: 'microphone', t0_ms: 5_100, t1_ms: 4_100 + MAX_UNGROUPED_BLOCK_MS + 1 }),
      4,
    );
    expect(groupForReading(rows).map((group) => group.rows.map((row) => row.segmentId))).toEqual([
      [1, 2],
      [3],
      [4],
    ]);
  });

  it('follows a partial at its tail and a completed final from its start', () => {
    let rows: readonly CaptionRow[] = applySegment([], segment({ segment_id: 1, final: true }), 1);
    expect(overlayScrollAnchor(overlayRows(rows))).toBe('start');
    expect(overlayScrollAnchor(overlayRows(rows, 'still growing'))).toBe('end');
    expect(overlayScrollAnchor([])).toBe('end');
  });

  it('holds automatic following while the reader is selecting or copying', () => {
    expect(shouldHoldCaptionFollow({ pointerDown: false, hasSelection: false })).toBe(false);
    expect(shouldHoldCaptionFollow({ pointerDown: true, hasSelection: false })).toBe(true);
    expect(shouldHoldCaptionFollow({ pointerDown: false, hasSelection: true })).toBe(true);
  });

  it('carries the translation state into the overlay window', () => {
    let rows: readonly CaptionRow[] = applySegment([], segment({ segment_id: 1, final: true }), 1);
    rows = setTranslation(rows, rows[0]!.id, 'xin chào', 'done');
    const overlay = overlayRows(rows);
    expect(overlay[0]?.translatedText).toBe('xin chào');
    expect(overlay[0]?.translationState).toBe('done');
  });

  it('keeps the previous line in the overlay window while a partial grows', () => {
    let rows: readonly CaptionRow[] = applySegment([], segment({ segment_id: 1, final: true, text: 'one' }), 1);
    expect(overlayRows(rows).map((row) => row.sourceText)).toEqual(['one']);
    expect(overlayRows(rows, 'two').map((row) => row.sourceText)).toEqual(['one', 'two']);

    rows = applySegment(rows, segment({ segment_id: 2, final: true, text: 'two' }), 2);
    expect(overlayRows(rows).map((row) => row.sourceText)).toEqual(['one', 'two']);

    // Never more than two lines: the window rolls.
    rows = applySegment(rows, segment({ segment_id: 3, final: true, text: 'three' }), 3);
    expect(overlayRows(rows).map((row) => row.sourceText)).toEqual(['two', 'three']);
    expect(overlayRows(rows, 'four').map((row) => row.sourceText)).toEqual(['three', 'four']);
  });

  it('labels the mic as you and diarized speakers 1-based', () => {
    expect(speakerBadge({ source: 'microphone' })).toEqual({ kind: 'you' });
    expect(speakerBadge({ source: 'system', speaker: 0 })).toEqual({ kind: 'speaker', index: 1 });
    expect(speakerBadge({ source: 'system', speaker: 2 })).toEqual({ kind: 'speaker', index: 3 });
    expect(speakerBadge({ source: 'system' })).toBeNull();
    expect(speakerBadge({ source: 'extension' })).toBeNull();
  });
});
