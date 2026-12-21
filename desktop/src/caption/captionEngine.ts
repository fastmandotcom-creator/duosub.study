import type { SegmentPayload } from '@duosub/caption-contract';

export type TranslationState = 'none' | 'pending' | 'streaming' | 'done' | 'error';

export interface CaptionRow {
  /** `${sessionId}:${segmentId}` — stable across partial → final. */
  id: string;
  sessionId: string;
  segmentId: number;
  sourceText: string;
  translatedText: string;
  translationState: TranslationState;
  final: boolean;
  source: string;
  /** External producer origin (`phone`, `extension`…); absent for local capture. */
  origin?: string;
  language: string;
  speaker?: number;
  /** Speaker turn assigned by the bridge: consecutive finals by one voice share it. */
  turn?: number;
  t0Ms: number;
  t1Ms: number;
  seq: number;
  /** Set when a vocabulary rule changed the displayed source text. */
  vocabularyApplied: boolean;
}

/** Small ring: the UI only shows the last few utterances and RAM stays flat on long meetings. */
export const MAX_ROWS = 80;

export function rowId(sessionId: string, segmentId: number): string {
  return `${sessionId}:${segmentId}`;
}

/**
 * Upsert one ASR segment. Pure: the same input always yields the same rows, which makes the
 * partial/final rewrite behaviour trivial to pin with a test.
 */
export function applySegment(
  rows: readonly CaptionRow[],
  segment: SegmentPayload,
  seq: number,
  applyText: (text: string) => string = (text) => text,
): CaptionRow[] {
  const id = rowId(segment.session_id, segment.segment_id);
  const text = applyText(segment.text);
  const index = rows.findIndex((row) => row.id === id);
  const sourceChanged = index === -1 || rows[index].sourceText !== text;

  const next: CaptionRow = {
    id,
    sessionId: segment.session_id,
    segmentId: segment.segment_id,
    sourceText: text,
    translatedText: index === -1 ? '' : rows[index].translatedText,
    translationState: index === -1 || sourceChanged ? 'pending' : (rows[index].translationState ?? 'none'),
    final: segment.final,
    source: segment.source,
    origin: segment.origin,
    language: segment.language,
    t0Ms: segment.t0_ms,
    t1Ms: segment.t1_ms,
    seq,
    vocabularyApplied: text !== segment.text,
  };
  if (segment.speaker !== undefined) next.speaker = segment.speaker;
  if (segment.turn !== undefined) next.turn = segment.turn;

  const updated = index === -1 ? [...rows, next] : rows.map((row, i) => (i === index ? next : row));
  return updated.length > MAX_ROWS ? updated.slice(updated.length - MAX_ROWS) : updated;
}

/** What a row's speaker chip should say. The mic is always the local user; diarized meeting
 * audio is a 1-based anonymized index (the bridge's raw id is 0-based). */
export type SpeakerBadge = { kind: 'speaker'; index: number } | { kind: 'you' } | null;

export function speakerBadge(row: Pick<CaptionRow, 'speaker' | 'source'>): SpeakerBadge {
  if (row.speaker !== undefined) return { kind: 'speaker', index: row.speaker + 1 };
  if (row.source === 'microphone') return { kind: 'you' };
  return null;
}

/** Consecutive rows of one turn, so the UI can show the speaker once for a whole block. */
export interface CaptionTurnGroup {
  key: string;
  turn?: number;
  rows: CaptionRow[];
}

/**
 * Groups the visible rows by turn WITHOUT dropping or reordering anything: a row with no
 * turn (partial, external producer, old bridge) is its own group. Only adjacent rows merge,
 * because a speaker who returns later is a new turn by definition.
 */
export function groupByTurn(rows: readonly CaptionRow[]): CaptionTurnGroup[] {
  const groups: CaptionTurnGroup[] = [];
  for (const row of rows) {
    const last = groups.at(-1);
    if (row.turn !== undefined && last?.turn === row.turn) {
      last.rows.push(row);
    } else {
      groups.push({ key: row.turn !== undefined ? `turn:${row.turn}` : row.id, turn: row.turn, rows: [row] });
    }
  }
  return groups;
}

/** A line read from macOS Live Captions becomes a normal, final caption row. */
export function appendSystemLine(
  rows: readonly CaptionRow[],
  text: string,
  seq: number,
  nowMs: number,
): CaptionRow[] {
  const next: CaptionRow = {
    id: `system-live:${seq}`,
    sessionId: 'system-live',
    segmentId: seq,
    sourceText: text,
    translatedText: '',
    translationState: 'none',
    final: true,
    source: 'system-live',
    language: 'auto',
    t0Ms: nowMs,
    t1Ms: nowMs,
    seq,
    vocabularyApplied: false,
  };
  const updated = [...rows, next];
  return updated.length > MAX_ROWS ? updated.slice(updated.length - MAX_ROWS) : updated;
}

export function setTranslation(
  rows: readonly CaptionRow[],
  id: string,
  translatedText: string,
  state: TranslationState,
): CaptionRow[] {
  return rows.map((row) =>
    row.id === id ? { ...row, translatedText, translationState: state } : row,
  );
}

export function clearSessionRows(rows: readonly CaptionRow[], sessionId?: string): CaptionRow[] {
  return sessionId === undefined ? [] : rows.filter((row) => row.sessionId !== sessionId);
}

export function visibleRows(rows: readonly CaptionRow[], limit = 20): CaptionRow[] {
  return rows.slice(-limit);
}
