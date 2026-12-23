import { memo, useEffect, useMemo, useRef, useState } from 'react';
import { translate, type Locale } from '../i18n';
import { formatTimestamp } from '../history/export';
import { groupForReading, shouldHoldCaptionFollow, speakerBadge, type CaptionTurnGroup } from '../caption/captionEngine';
import { useAppStore } from '../store/useAppStore';
import { SourceChip } from './SourceChip';

/**
 * Layer 3 — output. These buttons only affect what you SEE (floating window / clipboard);
 * they never touch capture or the bridge session. That separation is the whole point: the
 * master switch in SessionPanel owns listening, this panel owns reading.
 */
/**
 * The committed caption rows, memoized as a component: a live partial repaints the panel
 * several times per second, but rows that did not change must not repaint with it.
 * Measured with 400 queued rows: one partial re-rendered all 60 visible rows before this.
 */
const CaptionRowList = memo(function CaptionRowList({
  groups,
  showSource,
  locale,
}: {
  groups: CaptionTurnGroup[];
  showSource: boolean;
  locale: Locale;
}) {
  const t = (key: Parameters<typeof translate>[1]) => translate(locale, key);
  return (
      groups.map((group) => (
        <div className="caption-turn" key={group.key}>
          {group.rows.map((row, index) => {
            const badge = index === 0 ? speakerBadge(row) : null;
            return (
              <article className={`caption-row ${row.final ? 'final' : 'partial'}`} key={row.id}>
                <div className="caption-meta">
                  <span className="caption-time">{formatTimestamp(row.t0Ms, '.')}</span>
                  <SourceChip origin={row.origin ?? row.source} />
                  {badge?.kind === 'speaker' && <span className="badge">Speaker {badge.index}</span>}
                  {badge?.kind === 'you' && <span className="badge you">{t('speakerYou')}</span>}
                  {!row.final && <span className="badge live">partial</span>}
                </div>
                {showSource && <div className="caption-source">{row.sourceText}</div>}
                <div className="caption-translated">
                  {row.translatedText !== '' ? (
                    <>
                      {showSource && <span className="arrow">→ </span>}
                      {row.translatedText}
                    </>
                  ) : row.translationState === 'pending' ? (
                    <span className="muted">…</span>
                  ) : row.translationState === 'error' ? (
                    <span className="muted small">{t('error')}</span>
                  ) : null}
                  {row.translationState === 'streaming' && <span className="typing-dot" />}
                </div>
              </article>
            );
          })}
        </div>
      ))
  );
});

export function CaptionPanel() {
  const rows = useAppStore((s) => s.rows);
  const interimText = useAppStore((s) => s.interimText);
  const settings = useAppStore((s) => s.settings);
  const overlayVisible = useAppStore((s) => s.overlayVisible);
  const toggleOverlay = useAppStore((s) => s.toggleOverlay);
  const copyTranscript = useAppStore((s) => s.copyTranscript);
  const setView = useAppStore((s) => s.setView);

  const t = (key: Parameters<typeof translate>[1]) => translate(settings.locale, key);
  const listRef = useRef<HTMLDivElement>(null);
  const stickRef = useRef(true);
  const [stickToBottom, setStickToBottom] = useState(true);
  // Copying the transcript is a first-class use of this list: a drag-select or a live
  // selection must never be scrolled out from under the reader by the next caption.
  const [pointerDown, setPointerDown] = useState(false);
  const [hasSelection, setHasSelection] = useState(false);

  useEffect(() => {
    const onSelectionChange = () => {
      const list = listRef.current;
      const selection = window.getSelection();
      setHasSelection(
        list !== null &&
          selection !== null &&
          !selection.isCollapsed &&
          selection.anchorNode !== null &&
          list.contains(selection.anchorNode),
      );
    };
    document.addEventListener('selectionchange', onSelectionChange);
    return () => document.removeEventListener('selectionchange', onSelectionChange);
  }, []);

  const holdFollow = shouldHoldCaptionFollow({ pointerDown, hasSelection });

  // Lines that arrived while following was held, counted from the hold's start: the list is
  // still live, the reader just must not be moved mid-selection.
  const holdStartRef = useRef<number | null>(null);
  const [newWhileHeld, setNewWhileHeld] = useState(0);
  useEffect(() => {
    if (!holdFollow) {
      holdStartRef.current = null;
      setNewWhileHeld(0);
      return;
    }
    holdStartRef.current ??= rows.length;
    setNewWhileHeld(Math.max(0, rows.length - holdStartRef.current));
  }, [holdFollow, rows.length]);

  // Follow the newest caption, but stop the moment the user scrolls up or interacts with the
  // list — never yank it out from under someone who is reading; offer "Mới nhất" to jump back.
  useEffect(() => {
    const list = listRef.current;
    if (list !== null && stickRef.current && !holdFollow) list.scrollTop = list.scrollHeight;
  }, [rows.length, interimText, holdFollow]);

  const onListScroll = () => {
    const list = listRef.current;
    if (list === null) return;
    const atBottom = list.scrollHeight - list.scrollTop - list.clientHeight < 48;
    stickRef.current = atBottom;
    if (atBottom !== stickToBottom) setStickToBottom(atBottom);
  };

  const jumpToLatest = () => {
    stickRef.current = true;
    setStickToBottom(true);
    holdStartRef.current = rows.length;
    setNewWhileHeld(0);
    const list = listRef.current;
    if (list !== null) list.scrollTop = list.scrollHeight;
  };

  const visible = useMemo(() => rows.slice(-60), [rows]);
  // One block per speaker turn (or per capped reading block when the bridge has no turns): the
  // speaker chip is shown once, not on every sentence. Identity is kept across partial
  // updates so the memoized row list can bail out.
  const groups = useMemo(() => groupForReading(visible), [visible]);

  return (
    <section className="control-card caption-panel" aria-label={t('outputSection')}>
      <div className="control-head">
        <h2>{t('outputSection')}</h2>
        <div className="output-actions">
          <button className="button tiny ghost" onClick={() => void toggleOverlay()}>
            {overlayVisible ? t('hideOverlay') : t('showOverlay')}
          </button>
          <button className="button tiny ghost" onClick={() => void copyTranscript()} disabled={rows.length === 0}>
            {t('copyTranscript')}
          </button>
        </div>
      </div>
      <div
        className="caption-list"
        ref={listRef}
        onScroll={onListScroll}
        onPointerDown={() => setPointerDown(true)}
        onPointerUp={() => setPointerDown(false)}
        onPointerLeave={() => setPointerDown(false)}
      >
        {visible.length === 0 && interimText === '' ? (
          <div className="empty-state">
            <div className="empty-icon">◉</div>
            <h2>{t('captionEmpty')}</h2>
            <p>{t('captionPlaceholder')}</p>
            <button className="button ghost" onClick={() => setView('settings')}>{t('settingsTitle')}</button>
          </div>
        ) : (
          <CaptionRowList groups={groups} showSource={settings.showSource} locale={settings.locale} />
        )}
        {/* The live partial stays at the BOTTOM, where the eye already is. */}
        {interimText !== '' && (
          <article className="caption-row interim">
            <div className="caption-meta"><span className="badge live">partial</span></div>
            <div className="caption-source">{interimText}</div>
          </article>
        )}
        {(!stickToBottom || newWhileHeld > 0) && (
          // While held the list does not move, so say how much is waiting instead of
          // letting a frozen list look like a dead source.
          <button className="caption-jump" onClick={jumpToLatest}>
            ↓ {t('latest')}
            {newWhileHeld > 0 ? ` (${newWhileHeld})` : ''}
          </button>
        )}
      </div>
    </section>
  );
}
