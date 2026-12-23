import { useEffect, useRef, useState, type MouseEvent } from 'react';
import { SourceChip } from '../components/SourceChip';
import { translate, type Locale } from '../i18n';
import { emitSafe, listenSafe } from '../platform/tauri';
import { overlayScrollAnchor, type OverlayCaption } from '../caption/captionEngine';
import { clampGeometry, type CaptionGeometry } from './geometry';

const GEOMETRY_KEY = 'duosub:caption-geometry:v2';
const SETTINGS_KEY = 'duosub.desktop.v1';
const TARGET_LANGUAGES: Array<[code: string, label: string]> = [
  ['vi', 'VI'],
  ['en', 'EN'],
  ['ja', 'JA'],
  ['zh', 'ZH'],
  ['ko', 'KO'],
];

interface PersistedSettingsSlice {
  targetLanguage?: string;
  locale?: string;
}

/** The main window owns settings; the caption window reads the persisted values once. */
function savedSettings(): PersistedSettingsSlice {
  try {
    const raw = localStorage.getItem(SETTINGS_KEY);
    const saved = raw === null ? null : (JSON.parse(raw) as { state?: { settings?: PersistedSettingsSlice } });
    return saved?.state?.settings ?? {};
  } catch {
    return {};
  }
}

function isLocale(value: string | undefined): value is Locale {
  return value === 'en' || value === 'vi';
}

// Read once: this window only mirrors the settings the main window owns.
const persisted = savedSettings();

const EMPTY: OverlayCaption = { rows: [], visible: false, showSource: true, fontSize: 18 };

export function OverlayApp() {
  const locale: Locale = isLocale(persisted.locale) ? persisted.locale : 'vi';
  const t = (key: Parameters<typeof translate>[1]) => translate(locale, key);
  const [caption, setCaption] = useState<OverlayCaption>(EMPTY);
  const [faded, setFaded] = useState(false);
  const [target, setTarget] = useState(persisted.targetLanguage ?? 'vi');
  // Local echo of quick-control changes: the main window persists them, but it only pushes
  // a new caption payload on the next caption, which may be seconds away.
  const [fontOverride, setFontOverride] = useState<number | null>(null);
  const [sourceOverride, setSourceOverride] = useState<boolean | null>(null);
  const bodyRef = useRef<HTMLDivElement>(null);
  const lastPayloadFont = useRef(EMPTY.fontSize);
  const lastPayloadSource = useRef(EMPTY.showSource);
  const fontSize = fontOverride ?? caption.fontSize;
  const showSource = sourceOverride ?? caption.showSource;

  useEffect(() => {
    let unlistenA: () => void = () => undefined;
    let unlistenB: () => void = () => undefined;
    let idle: ReturnType<typeof setTimeout> | null = null;
    const armIdle = () => {
      if (idle !== null) clearTimeout(idle);
      setFaded(false);
      idle = setTimeout(() => setFaded(true), 8_000);
    };
    void listenSafe<OverlayCaption>('duosub:caption', (payload) => {
      setCaption(payload);
      armIdle();
    }).then((fn) => { unlistenA = fn; });
    void listenSafe<{ visible: boolean }>('duosub:overlay-visibility', (payload) =>
      setCaption((current) => ({ ...current, visible: payload.visible })),
    ).then((fn) => { unlistenB = fn; });
    // Keep the picker honest when the language is changed from the settings window.
    void listenSafe<string>('duosub:target-language-changed', (language) => {
      if (typeof language === 'string' && language !== '') setTarget(language);
    });
    return () => {
      unlistenA();
      unlistenB();
      if (idle !== null) clearTimeout(idle);
    };
  }, []);

  // Remember where the user put the caption window (and how big), across launches.
  useEffect(() => {
    if (!('__TAURI_INTERNALS__' in window)) return;
    let disposed = false;
    const unlisten: Array<() => void> = [];
    void (async () => {
      const { getCurrentWindow, LogicalPosition, LogicalSize } = await import('@tauri-apps/api/window');
      const win = getCurrentWindow();
      if (disposed) return;
      const saved = localStorage.getItem(GEOMETRY_KEY);
      if (saved !== null) {
        try {
          const geometry = clampGeometry(JSON.parse(saved) as Partial<CaptionGeometry>, window.screen);
          await win.setSize(new LogicalSize(geometry.width, geometry.height));
          await win.setPosition(new LogicalPosition(geometry.x, geometry.y));
        } catch {
          localStorage.removeItem(GEOMETRY_KEY);
        }
      }
      const save = async () => {
        if (disposed) return;
        const [position, size, scale] = await Promise.all([
          win.outerPosition(),
          win.outerSize(),
          win.scaleFactor(),
        ]);
        localStorage.setItem(
          GEOMETRY_KEY,
          JSON.stringify({
            x: Math.round(position.x / scale),
            y: Math.round(position.y / scale),
            width: Math.round(size.width / scale),
            height: Math.round(size.height / scale),
          }),
        );
      };
      unlisten.push(await win.onMoved(save));
      unlisten.push(await win.onResized(save));
    })();
    return () => {
      disposed = true;
      for (const stop of unlisten) stop();
    };
  }, []);

  // A change coming from the settings window wins over a stale local echo.
  useEffect(() => {
    if (caption.fontSize !== lastPayloadFont.current) {
      lastPayloadFont.current = caption.fontSize;
      setFontOverride(null);
    }
  }, [caption.fontSize]);
  useEffect(() => {
    if (caption.showSource !== lastPayloadSource.current) {
      lastPayloadSource.current = caption.showSource;
      setSourceOverride(null);
    }
  }, [caption.showSource]);

  // Long captions: keep the newest line in view inside the scrollable body. A partial is
  // followed at its tail; a completed final is anchored at its start, because its tail was
  // already followed live and a long line would otherwise hide where it began.
  const latestText = caption.rows.at(-1);
  const scrollAnchor = overlayScrollAnchor(caption.rows);
  useEffect(() => {
    const el = bodyRef.current;
    if (el === null) return;
    if (scrollAnchor === 'start') {
      const newest = el.querySelector<HTMLElement>('[data-overlay-newest="true"]');
      if (newest !== null) {
        el.scrollTop = newest.offsetTop;
        return;
      }
    }
    el.scrollTop = el.scrollHeight;
  }, [latestText?.sourceText, latestText?.translatedText, latestText?.final, scrollAnchor]);

  const changeFont = (delta: number) => {
    const next = Math.min(32, Math.max(12, fontSize + delta));
    setFontOverride(next);
    void emitSafe('duosub:font-size', next);
  };

  const toggleSource = () => {
    const next = !showSource;
    setSourceOverride(next);
    void emitSafe('duosub:show-source', next);
  };

  const startDrag = (event: MouseEvent) => {
    if (event.button !== 0) return;
    if ('__TAURI_INTERNALS__' in window) {
      void import('@tauri-apps/api/window').then(({ getCurrentWindow }) => getCurrentWindow().startDragging());
    }
  };

  /** Quick hide — big-tech pattern: a visible close affordance, no hotkey memorisation required. */
  const hide = (event: MouseEvent) => {
    event.stopPropagation(); // never start a drag when clicking the close button
    if ('__TAURI_INTERNALS__' in window) {
      void import('@tauri-apps/api/core').then(({ invoke }) => invoke('toggle_caption_window'));
    }
  };

  /** Ask the main window to change the translation language, right from the captions. */
  const changeTarget = (language: string) => {
    setTarget(language);
    void emitSafe('duosub:target-language', language);
  };

  const latest = caption.rows.at(-1);
  // Never gate on caption.visible: the OS window itself is the visibility authority (the tray
  // toggles it natively), so gating here left the window empty and black when it was opened
  // from the tray. Render the hint instead; dragging and hiding stay available.
  const hasCaption = latest !== undefined && (latest.translatedText !== '' || latest.sourceText !== '');

  return (
    <div
      className={`overlay-root ${faded && hasCaption ? 'faded' : ''}`}
      onMouseDown={startDrag}
      style={{ fontSize }}
    >
      <div className="overlay-bar">
        <button
          className="overlay-hide"
          onMouseDown={(e) => e.stopPropagation()}
          onClick={hide}
          title={`${t('hideOverlay')} (⌥⇧O)`}
          aria-label={t('hideOverlay')}
        >
          ×
        </button>
        {hasCaption && <SourceChip origin={latest.origin ?? latest.source} className="overlay-origin" />}
        <span className="overlay-spacer" />
        <div className="overlay-controls" onMouseDown={(e) => e.stopPropagation()}>
          <button
            type="button"
            onClick={() => changeFont(-2)}
            title={`${t('fontSize')} −`}
            aria-label={`${t('fontSize')} −`}
          >
            A−
          </button>
          <button
            type="button"
            onClick={() => changeFont(2)}
            title={`${t('fontSize')} +`}
            aria-label={`${t('fontSize')} +`}
          >
            A+
          </button>
          <button
            type="button"
            onClick={toggleSource}
            title={t('showSource')}
            aria-label={t('showSource')}
            aria-pressed={showSource}
          >
            {/* An eye, not a word: the overlay bar stays compact in every locale. */}
            <svg className="h-3.5 w-3.5" fill="none" stroke="currentColor" strokeWidth={2} viewBox="0 0 24 24" aria-hidden="true">
              <path d="M1 12s4-7 11-7 11 7 11 7-4 7-11 7S1 12 1 12z" />
              <circle cx="12" cy="12" r="3" />
              {!showSource && <path d="M3 3l18 18" />}
            </svg>
          </button>
          <select
            className="overlay-lang"
            value={target}
            title={t('targetLanguage')}
            aria-label={t('targetLanguage')}
            onChange={(e) => changeTarget(e.target.value)}
          >
            {TARGET_LANGUAGES.map(([code, label]) => (
              <option key={code} value={code}>{label}</option>
            ))}
          </select>
        </div>
        <div className="overlay-grip" title={t('moveWindow')}>⠿</div>
      </div>
      <div className="overlay-body" ref={bodyRef}>
        {hasCaption ? (
          // A rolling window: the previous line stays readable while the newest one (or the live
          // partial) grows below it, so a multi-sentence turn is never one line at a time.
          caption.rows.map((row, index) => {
            const newest = index === caption.rows.length - 1;
            const newestAttr = newest ? { 'data-overlay-newest': 'true' } : {};
            // The translation owns the big line as soon as one is coming: showing the
            // source there and replacing it a moment later is what made the window
            // flip between languages. Source stays in its own small line.
            const translated =
              row.translatedText !== '' ||
              row.translationState === 'pending' ||
              row.translationState === 'streaming';
            if (!row.final) {
              // Live speech is the source language by definition (it is not translated
              // yet): a quiet line at the bottom, with the voice meter.
              return (
                <div className="overlay-entry live" key={`${index}-live`} {...newestAttr}>
                  <div className="overlay-live">
                    {row.sourceText}
                    {/* Trailing meter: it marks the end of what is being said right now. */}
                    <span className="overlay-eq" aria-hidden="true">
                      <i />
                      <i />
                      <i />
                    </span>
                  </div>
                </div>
              );
            }
            // A failed translation must never pose as the translation: the source is
            // shown as the source, marked, instead of silently taking the big line.
            const failed = row.translationState === 'error';
            return (
              <div
                className={`overlay-entry${newest ? '' : ' previous'}`}
                key={`${index}-final`}
                {...newestAttr}
              >
                <div className={`overlay-line${failed ? ' overlay-untranslated' : ''}`}>
                  {failed ? (
                    <>
                      <span className="overlay-warn" title={t('error')}>
                        ⚠
                      </span>{' '}
                      {row.sourceText}
                    </>
                  ) : translated ? (
                    row.translatedText || '…'
                  ) : (
                    row.sourceText
                  )}
                </div>
                {showSource &&
                  translated &&
                  !failed &&
                  row.sourceText !== '' &&
                  row.sourceText !== row.translatedText && (
                    <div className="overlay-source">{row.sourceText}</div>
                  )}
              </div>
            );
          })
        ) : (
          <div className="overlay-empty">
            {t('captionEmpty')} · {t('captionEmptyHint')}
          </div>
        )}
      </div>
    </div>
  );
}
