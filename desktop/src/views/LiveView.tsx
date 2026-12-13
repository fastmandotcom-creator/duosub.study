import { useEffect, useRef, useState } from 'react';
import { useAppStore } from '../store/useAppStore';
import { translate } from '../i18n';
import { PairPhonePanel } from '../components/PairPhonePanel';
import { SourceChip } from '../components/SourceChip';
import { StatusPill } from '../components/StatusPill';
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
  const t = (key: Parameters<typeof translate>[1]) => translate(settings.locale, key);

  useEffect(() => {
    const list = listRef.current;
    if (list !== null) list.scrollTop = list.scrollHeight;
  }, [rows.length]);

  const visible = rows.slice(-60);
  const permissionDenied = settings.includeSystem && health?.system_audio === 'denied' && capabilities.permissionPane;
  const install = installHintFor(host);
  // Friendly names instead of the raw bridge model ids ("sense-voice" → "SenseVoice").
  const modelLabel =
    health === null
      ? t('bridgeMissing')
      : (MODEL_LABELS[health.model_id] ?? health.model_id);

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
          <StatusPill />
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
        <button
          className={`source-pill ${settings.includeSystem ? 'on' : ''}`}
          onClick={() => setSettings({ includeSystem: !settings.includeSystem })}
          title={
            settings.includeSystem
              ? 'Đang nghe âm thanh phát trên máy này (họp, video, trình duyệt)'
              : 'Bật để nghe âm thanh phát trên máy này'
          }
          aria-pressed={settings.includeSystem}
        >
          <i className="source-dot" /> Hệ thống
        </button>
        <button
          className={`source-pill ${settings.includeMicrophone ? 'on' : ''}`}
          onClick={() => setSettings({ includeMicrophone: !settings.includeMicrophone })}
          title="Bật/tắt micro của bạn (khởi động lại phiên nếu đang chạy)"
          aria-pressed={settings.includeMicrophone}
        >
          <i className="source-dot" /> Mic
        </button>
        <button
          className={`source-pill ${settings.includePhone ? 'on' : ''} ${pairOpen ? 'open' : ''}`}
          onClick={() => {
            const next = !settings.includePhone;
            setSettings({ includePhone: next });
            // Turning the phone on is also the moment the user needs QR / USB / Wi-Fi.
            setPairOpen(next);
          }}
          title={
            settings.includePhone
              ? lastPhoneAt > 0
                ? 'Điện thoại đang được nghe và đã gửi phụ đề trong phiên này'
                : 'Đang nghe điện thoại — bấm để tắt và xem lại tuỳ chọn ghép nối'
              : 'Bật để nghe âm thanh từ điện thoại (QR, Wi-Fi hoặc cáp USB)'
          }
          aria-pressed={settings.includePhone}
          aria-expanded={pairOpen && settings.includePhone}
        >
          <i className="source-dot" /> Điện thoại
        </button>
      </div>

      {pairOpen && settings.includePhone && (
        <div className="pair-popover">
          <div className="pair-popover-head">
            <strong>Ghép nối điện thoại</strong>
            <button className="button tiny ghost" onClick={() => setPairOpen(false)} aria-label="Đóng">×</button>
          </div>
          <PairPhonePanel />
        </div>
      )}

      <div className="caption-list" ref={listRef}>
        {interimText !== '' && (
          <article className="caption-row interim">
            <div className="caption-meta"><span className="badge live">partial</span></div>
            <div className="caption-source">{interimText}</div>
          </article>
        )}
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
      </div>
      <footer className="view-footer">
        <span>{rows.length} utterances · {health?.family ?? '—'}</span>
        <span>{health?.session?.segment_count ?? 0} segments reported by bridge</span>
      </footer>
    </div>
  );
}
