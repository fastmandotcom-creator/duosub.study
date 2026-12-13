import { useEffect, useRef, useState } from 'react';
import { useAppStore } from '../store/useAppStore';
import { translate } from '../i18n';
import { PairPhonePanel } from '../components/PairPhonePanel';
import { SourceChip } from '../components/SourceChip';
import { formatTimestamp } from '../history/export';
import { installHintFor } from '../bridge/install';
import { writeTextToClipboard } from '../platform/tauri';

const MODEL_LABELS: Record<string, string> = {
  'sense-voice': 'SenseVoice',
  'whisper-medium': 'Whisper medium',
  'whisper-large-v3': 'Whisper large-v3',
  'apple-speech': 'Apple Speech',
};

export function LiveView() {
  const rows = useAppStore((s) => s.rows);
  const sessionActive = useAppStore((s) => s.sessionActive);
  const starting = useAppStore((s) => s.starting);
  const interimText = useAppStore((s) => s.interimText);
  const connection = useAppStore((s) => s.connection);
  const health = useAppStore((s) => s.health);
  const lastError = useAppStore((s) => s.lastError);
  const warnings = useAppStore((s) => s.warnings);
  const overlayVisible = useAppStore((s) => s.overlayVisible);
  const lastPhoneAt = useAppStore((s) => s.lastPhoneAt);
  const phoneUsbAudio = useAppStore((s) => s.phoneUsbAudio);
  const micLevel = useAppStore((s) => s.micLevel);
  const micActive = useAppStore((s) => s.micActive);
  const refreshMicLevel = useAppStore((s) => s.refreshMicLevel);
  const toggleMicrophone = useAppStore((s) => s.toggleMicrophone);
  const setSettings = useAppStore((s) => s.setSettings);
  const settings = useAppStore((s) => s.settings);
  const host = useAppStore((s) => s.host);
  const capabilities = useAppStore((s) => s.capabilities);
  const start = useAppStore((s) => s.start);
  const stop = useAppStore((s) => s.stop);
  const toggleOverlay = useAppStore((s) => s.toggleOverlay);
  const copyTranscript = useAppStore((s) => s.copyTranscript);
  const openPermissions = useAppStore((s) => s.openPermissionSettings);
  const setView = useAppStore((s) => s.setView);
  const listRef = useRef<HTMLDivElement>(null);
  const [pairOpen, setPairOpen] = useState(false);
  // Follow the newest caption, but pause as soon as the user scrolls up (big-tech pattern:
  // never yank the list while someone is reading, offer 'Mới nhất' instead).
  const stickRef = useRef(true);
  const [stickToBottom, setStickToBottom] = useState(true);
  const t = (key: Parameters<typeof translate>[1]) => translate(settings.locale, key);

  useEffect(() => {
    const list = listRef.current;
    if (list !== null && stickRef.current) list.scrollTop = list.scrollHeight;
  }, [rows.length, interimText]);

  // Live mic meter: poll the bridge's real capture level while the mic is part of the session.
  useEffect(() => {
    if (!sessionActive || !settings.includeMicrophone) return;
    void refreshMicLevel();
    const timer = setInterval(() => void refreshMicLevel(), 300);
    return () => clearInterval(timer);
  }, [sessionActive, settings.includeMicrophone, refreshMicLevel]);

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
    const list = listRef.current;
    if (list !== null) list.scrollTop = list.scrollHeight;
  };

  const visible = rows.slice(-60);
  const permissionDenied = settings.includeSystem && health?.system_audio === 'denied' && capabilities.permissionPane;
  const install = installHintFor(host);
  // Friendly names instead of the raw bridge model ids ("sense-voice" → "SenseVoice").
  const modelLabel =
    health === null
      ? t('bridgeMissing')
      : (MODEL_LABELS[health.model_id] ?? health.model_id);
  // One primary choice, like a device picker in a big-tech call app: this machine, the phone,
  // or both. Which underlying bridge sources it maps to stays an implementation detail.
  const thisMachine = host === 'macos' ? 'Máy Mac' : 'Máy tính';
  // 'Mic' alone is ambiguous: the phone has a microphone too. This one is the computer's.
  const thisMic = host === 'macos' ? 'Mic máy Mac' : 'Mic máy tính';
  const sourceMode: 'mac' | 'phone' | 'both' =
    settings.includeSystem && settings.includePhone
      ? 'both'
      : settings.includePhone
        ? 'phone'
        : 'mac';
  const chooseSourceMode = (mode: 'mac' | 'phone' | 'both') => {
    if (mode === 'mac') setSettings({ includeSystem: true, includePhone: false });
    else if (mode === 'phone') setSettings({ includeSystem: false, includePhone: true });
    else setSettings({ includeSystem: true, includePhone: true });
  };

  return (
    <div className="view live-view">
      <header className="view-header">
        <div>
          <h1>{t('tabLive')}</h1>
          <p className="muted">
            {modelLabel}
          </p>
        </div>
        <div className="header-actions">
          <button className="button ghost" onClick={() => void toggleOverlay()}>
            {overlayVisible ? t('hideOverlay') : t('showOverlay')}
          </button>
          <button className="button ghost" onClick={() => void copyTranscript()} disabled={rows.length === 0}>
            {t('copyTranscript')}
          </button>
          <button
            className={`button ${sessionActive ? 'danger' : 'primary'}`}
            disabled={starting}
            onClick={() => void (sessionActive ? stop() : start())}
          >
            {starting
              ? t('startingCaptions')
              : sessionActive
                ? `■ ${t('stop')}`
                : `▶ ${t('start')}`}
          </button>
        </div>
      </header>

      {connection === 'offline' && (
        <div className="alert warning">
          <div>
            <strong>{t('bridgeMissing')}</strong>
            <p>{install.note}</p>
            {install.command !== null && <code>{install.command}</code>}
          </div>
          <div className="alert-actions">
            {install.command !== null && (
              <button className="button ghost" onClick={() => void writeTextToClipboard(install.command ?? '')}>
                Copy
              </button>
            )}
            <a className="button ghost" href={install.url} target="_blank" rel="noreferrer">
              {t('installBridge')}
            </a>
          </div>
        </div>
      )}

      {permissionDenied && (
        <div className="alert warning">
          <div>
            <strong>{t('permissionNeeded')}</strong>
            <p>System Settings → Privacy &amp; Security → Screen &amp; System Audio Recording → DuoSub Bridge</p>
          </div>
          <button className="button primary" onClick={() => void openPermissions()}>{t('openSettings')}</button>
        </div>
      )}

      {lastError !== '' && (
        <div className="alert error">
          <strong>{t('error')}</strong> {lastError}
        </div>
      )}

      {warnings.map((warning, index) => (
        <div className="alert info" key={`${warning}-${index}`}>{warning}</div>
      ))}

      <div className="source-bar">
        <span className="source-label">Nghe từ</span>
        <button
          className={`source-pill ${sourceMode === 'mac' ? 'on' : ''}`}
          onClick={() => chooseSourceMode('mac')}
          title="Âm thanh phát trên máy tính này (họp, video, trình duyệt)"
          aria-pressed={sourceMode === 'mac'}
        >
          <i className="source-dot" /> {thisMachine}
        </button>
        <button
          className={`source-pill ${sourceMode === 'phone' ? 'on' : ''}`}
          onClick={() => chooseSourceMode('phone')}
          title={
            sourceMode === 'phone' || sourceMode === 'both'
              ? phoneUsbAudio
                ? 'Đang lấy âm thanh điện thoại qua USB (loa điện thoại tắt)'
                : lastPhoneAt > 0
                  ? 'Điện thoại đang được nghe và đã gửi phụ đề trong phiên này'
                  : 'Âm thanh từ điện thoại (QR, Wi-Fi hoặc cáp USB)'
              : 'Âm thanh từ điện thoại (QR, Wi-Fi hoặc cáp USB)'
          }
          aria-pressed={sourceMode === 'phone'}
        >
          <i className="source-dot" /> Điện thoại
        </button>
        <button
          className={`source-pill ${sourceMode === 'both' ? 'on' : ''}`}
          onClick={() => chooseSourceMode('both')}
          title="Nghe đồng thời máy tính và điện thoại"
          aria-pressed={sourceMode === 'both'}
        >
          <i className="source-dot" /> Cả hai
        </button>
        <span className="source-sep" aria-hidden="true" />
        <button
          className={`source-pill ${settings.includeMicrophone ? 'on' : ''}`}
          onClick={() => toggleMicrophone()}
          title="Chỉ nghe micro của máy tính này (tắt máy và điện thoại). Bật lại nguồn khác nếu muốn kết hợp."
          aria-pressed={settings.includeMicrophone}
        >
          <i className="source-dot" /> {thisMic}
        </button>
        {settings.includeMicrophone && (
          <span
            className={`mic-meter ${micActive ? 'active' : ''}`}
            title={
              sessionActive
                ? 'Mức âm lượng micro máy Mac mà bridge đang thu'
                : 'Bấm Bắt đầu phụ đề để đo micro'
            }
          >
            <svg className="mic-icon" viewBox="0 0 24 24" aria-hidden="true">
              <rect x="9" y="3" width="6" height="11" rx="3" />
              <path d="M6 11a6 6 0 0 0 12 0M12 17v4" fill="none" stroke="currentColor" strokeWidth="2" />
            </svg>
            <span className="mic-track">
              <span className="mic-fill" style={{ width: `${Math.min(100, Math.round(micLevel * 140))}%` }} />
            </span>
            <small>{sessionActive ? (micActive ? 'đang thu' : 'chưa có tín hiệu') : 'bấm Bắt đầu'}</small>
          </span>
        )}
        <button
          className={`source-pill ${pairOpen ? 'open' : ''}`}
          onClick={() => setPairOpen((open) => !open)}
          title="QR, Wi-Fi hoặc cáp USB cho điện thoại"
          aria-expanded={pairOpen}
        >
          Ghép nối
        </button>
      </div>

      {pairOpen && (
        <div className="pair-popover">
          <div className="pair-popover-head">
            <strong>Ghép nối điện thoại</strong>
            <button className="button tiny ghost" onClick={() => setPairOpen(false)} aria-label="Đóng">×</button>
          </div>
          <PairPhonePanel />
        </div>
      )}

      <div className="caption-list" ref={listRef} onScroll={onListScroll}>
        {visible.length === 0 && interimText === '' ? (
          <div className="empty-state">
            <div className="empty-icon">◉</div>
            <h2>{t('captionEmpty')}</h2>
            <p>{t('captionPlaceholder')}</p>
            <button className="button ghost" onClick={() => setView('settings')}>{t('settingsTitle')}</button>
          </div>
        ) : (
          visible.map((row) => (
            <article className={`caption-row ${row.final ? 'final' : 'partial'}`} key={row.id}>
              <div className="caption-meta">
                <span className="caption-time">{formatTimestamp(row.t0Ms, '.')}</span>
                <SourceChip origin={row.origin ?? row.source} />
                {row.speaker !== undefined && <span className="badge">spk {row.speaker}</span>}
                {!row.final && <span className="badge live">partial</span>}
              </div>
              {settings.showSource && <div className="caption-source">{row.sourceText}</div>}
              <div className="caption-translated">
                {row.translatedText !== '' ? (
                  <>
                    {settings.showSource && <span className="arrow">→ </span>}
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
          ))
        )}
        {/* The live partial stays at the BOTTOM, where the eye already is: at the top it was
            pushed out of view as soon as the list scrolled. */}
        {interimText !== '' && (
          <article className="caption-row interim">
            <div className="caption-meta"><span className="badge live">partial</span></div>
            <div className="caption-source">{interimText}</div>
          </article>
        )}
        {!stickToBottom && (
          <button className="caption-jump" onClick={jumpToLatest}>↓ Mới nhất</button>
        )}
      </div>
      <footer className="view-footer">
        <span>{rows.length} {t('utterances')} · {health?.family ?? '—'}</span>
        <span>{health?.session?.segment_count ?? 0} {t('bridgeSegments')}</span>
      </footer>
    </div>
  );
}
