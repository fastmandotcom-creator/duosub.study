import { useEffect, useState, type MouseEvent } from 'react';
import { listenSafe } from '../platform/tauri';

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

/** Short chip label for where the caption came from. */
function originLabel(origin: string | undefined): string {
  switch (origin) {
    case 'phone':
      return 'Phone';
    case 'microphone':
      return 'Mic';
    case 'system':
      return 'System';
    case 'extension':
      return 'Extension';
    case 'cloud':
      return 'Cloud';
    default:
      return origin ?? '';
  }
}

const EMPTY: OverlayCaption = { rows: [], visible: false, showSource: true, fontSize: 18 };

export function OverlayApp() {
  const [caption, setCaption] = useState<OverlayCaption>(EMPTY);
  const [faded, setFaded] = useState(false);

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
    return () => {
      unlistenA();
      unlistenB();
      if (idle !== null) clearTimeout(idle);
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
      {hasCaption && originLabel(latest.origin ?? latest.source) !== '' && (
        <span className="overlay-origin">{originLabel(latest.origin ?? latest.source)}</span>
      )}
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
