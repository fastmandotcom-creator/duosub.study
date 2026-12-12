import { useEffect, useState, type MouseEvent } from 'react';
import { SourceChip } from '../components/SourceChip';
import { emitSafe, listenSafe } from '../platform/tauri';
import { clampGeometry, type CaptionGeometry } from './geometry';

const GEOMETRY_KEY = 'duosub:caption-geometry';
const SETTINGS_KEY = 'duosub.desktop.v1';
const TARGET_LANGUAGES: Array<[code: string, label: string]> = [
  ['vi', 'VI'],
  ['en', 'EN'],
  ['ja', 'JA'],
  ['zh', 'ZH'],
  ['ko', 'KO'],
];

/** The main window owns settings; the caption window reads the persisted value once. */
function savedTargetLanguage(): string {
  try {
    const raw = localStorage.getItem(SETTINGS_KEY);
    const saved = raw === null ? null : (JSON.parse(raw) as { state?: { settings?: { targetLanguage?: string } } });
    return saved?.state?.settings?.targetLanguage ?? 'vi';
  } catch {
    return 'vi';
  }
}

interface OverlayCaption {
  rows: Array<{
    translatedText: string;
    sourceText: string;
    final: boolean;
    source?: string;
    origin?: string;
  }>;
  visible: boolean;
  showSource: boolean;
  fontSize: number;
}



const EMPTY: OverlayCaption = { rows: [], visible: false, showSource: true, fontSize: 18 };

export function OverlayApp() {
  const [caption, setCaption] = useState<OverlayCaption>(EMPTY);
  const [faded, setFaded] = useState(false);
  const [target, setTarget] = useState(savedTargetLanguage);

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
      style={{ fontSize: caption.fontSize }}
    >
      <button className="overlay-hide" onMouseDown={(e) => e.stopPropagation()} onClick={hide} title="Ẩn phụ đề (hiện lại: ⌥⇧O hoặc click tray)">×</button>
      <select
        className="overlay-lang"
        value={target}
        title="Ngôn ngữ dịch"
        onMouseDown={(e) => e.stopPropagation()}
        onChange={(e) => changeTarget(e.target.value)}
      >
        {TARGET_LANGUAGES.map(([code, label]) => (
          <option key={code} value={code}>{label}</option>
        ))}
      </select>
      {hasCaption && <SourceChip origin={latest.origin ?? latest.source} className="overlay-origin" />}
      <div className="overlay-grip" title="Kéo để di chuyển">⠿</div>
      {hasCaption ? (
        <>
          <div className="overlay-line">{latest.translatedText || latest.sourceText}</div>
          {caption.showSource && latest.translatedText !== '' && (
            <div className="overlay-source">{latest.sourceText}</div>
          )}
        </>
      ) : (
        <div className="overlay-empty">Chưa có phụ đề — bấm Bắt đầu phụ đề</div>
      )}
    </div>
  );
}
