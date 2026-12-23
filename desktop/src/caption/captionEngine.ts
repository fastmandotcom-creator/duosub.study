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
  /** External producer origin (`extension`, `cloud`…); absent for local capture. */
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

/** Consecutive rows read as one block, so the UI can show the speaker once for a whole turn. */
export interface CaptionTurnGroup {
  key: string;
  turn?: number;
  rows: CaptionRow[];
}

/**
 * Reading cap for rows the bridge did not group. Apple Speech cannot derive turns (its utterance
 * ranges are a cursor over the fed audio), and external producers may not group at all; without a
 * cap a whole meeting would become one visual block.
 */
export const MAX_UNGROUPED_BLOCK_MS = 15_000;

/**
 * Groups the visible rows into reading blocks WITHOUT dropping or reordering anything.
 *
 * A bridge turn is authoritative: adjacent rows sharing it form one block. Rows with no turn
 * fall back to a block keyed by session + source + speaker, capped at
 * {@link MAX_UNGROUPED_BLOCK_MS}. Only adjacent rows merge, because a speaker who returns later
 * is a new turn by definition.
 */
export function groupForReading(rows: readonly CaptionRow[]): CaptionTurnGroup[] {
  const groups: CaptionTurnGroup[] = [];
  for (const row of rows) {
    const last = groups.at(-1);
    if (row.turn !== undefined) {
      if (last?.turn === row.turn) last.rows.push(row);
      else groups.push({ key: `turn:${row.turn}`, turn: row.turn, rows: [row] });
      continue;
    }
    const head = last?.rows[0];
    const continues =
      last !== undefined &&
      last.turn === undefined &&
      head !== undefined &&
      head.sessionId === row.sessionId &&
      head.source === row.source &&
      head.speaker === row.speaker &&
      row.t1Ms - head.t0Ms <= MAX_UNGROUPED_BLOCK_MS;
    if (continues) last.rows.push(row);
    else groups.push({ key: row.id, turn: undefined, rows: [row] });
  }
  return groups;
}

/** How many lines the floating caption window shows at once (big-tech rolling window). */
export const OVERLAY_ROWS = 2;

/** One line of the floating caption window's payload (cross-window, so it stays plain data). */
export interface OverlayRow {
  translatedText: string;
  sourceText: string;
  final: boolean;
  /** Whether the translation is still coming: the overlay reserves its slot. */
  translationState: TranslationState;
  source?: string;
  origin?: string;
}

/** The whole payload the main window pushes to the caption window. */
export interface OverlayCaption {
  rows: OverlayRow[];
  visible: boolean;
  showSource: boolean;
  fontSize: number;
}

/**
 * Where the floating caption window anchors after a payload.
 *
 * A growing partial is followed at its tail: the newest words are what the reader is waiting
 * for. A completed final is read from its START: the tail was already followed live, and
 * anchoring to the bottom hides the beginning of a long multi-sentence line.
 */
export function overlayScrollAnchor(rows: readonly OverlayRow[]): 'start' | 'end' {
  const newest = rows.at(-1);
  return newest !== undefined && newest.final ? 'start' : 'end';
}

/** Interaction state of the caption list that must freeze automatic following. */
export interface CaptionFollowContext {
  /** Pointer button is down inside the list (drag-select in progress). */
  pointerDown: boolean;
  /** Text inside the list is selected (the reader is copying). */
  hasSelection: boolean;
}

/**
 * Whether the caption list must stop following the newest line.
 *
 * The rows keep streaming while the reader copies text; auto-scrolling under a live
 * selection moves the content out from under the drag and loses the selection's anchor.
 */
export function shouldHoldCaptionFollow(context: CaptionFollowContext): boolean {
  return context.pointerDown || context.hasSelection;
}

/**
 * The rolling window the caption overlay shows: the newest finalized rows, with the live partial
 * taking the last slot while it grows. Keeping the previous line on screen is what makes a
 * multi-sentence turn readable instead of each sentence erasing the one before it.
 */
export function overlayRows(rows: readonly CaptionRow[], partialText = ''): OverlayRow[] {
  const toOverlay = (row: CaptionRow): OverlayRow => ({
    translatedText: row.translatedText,
    sourceText: row.sourceText,
    final: row.final,
    translationState: row.translationState,
    ...(row.source !== undefined ? { source: row.source } : {}),
    ...(row.origin !== undefined ? { origin: row.origin } : {}),
  });
  const window = rows.slice(-OVERLAY_ROWS).map(toOverlay);
  if (partialText.trim() === '') return window;
  // In-progress speech has no translation yet: it stays the source line.
  const partial: OverlayRow = {
    translatedText: partialText,
    sourceText: partialText,
    final: false,
    translationState: 'none',
  };
  return [...window.slice(-(OVERLAY_ROWS - 1)), partial];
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
