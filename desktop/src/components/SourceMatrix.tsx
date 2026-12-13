import { useState } from 'react';
import { PairPhonePanel } from './PairPhonePanel';
import { translate } from '../i18n';
import { useAppStore, type Settings } from '../store/useAppStore';
import { DESKTOP_SOURCES, type DesktopSource } from '../views/liveModel';

/** The setting each bridge signal maps to. One table, so pills and status never drift. */
const SETTING_FOR: Record<DesktopSource['id'], keyof Settings> = {
  system: 'includeSystem',
  microphone: 'includeMicrophone',
  phone: 'includePhone',
  'phone-mic': 'includePhoneMic',
};

/**
 * Layer 2 — source configuration, a device x signal matrix.
 *
 * Choosing a source is an intent to listen: the store starts (or restarts) the session for us,
 * so there is deliberately no second "Start" step here. This component only renders state and
 * reports intent; it holds no session logic.
 */
export function SourceMatrix() {
  const settings = useAppStore((s) => s.settings);
  const setSettings = useAppStore((s) => s.setSettings);
  const sessionActive = useAppStore((s) => s.sessionActive);
  const micLevel = useAppStore((s) => s.micLevel);
  const micActive = useAppStore((s) => s.micActive);
  const lastPhoneAt = useAppStore((s) => s.lastPhoneAt);
  const phoneUsbAudio = useAppStore((s) => s.phoneUsbAudio);
  const host = useAppStore((s) => s.host);
  const [pairOpen, setPairOpen] = useState(false);

  const t = (key: Parameters<typeof translate>[1]) => translate(settings.locale, key);
  const machineName = t(host === 'macos' ? 'deviceMac' : 'deviceComputer');
  const deviceName = (device: DesktopSource['device']) =>
    device === 'machine' ? machineName : t('devicePhone');

  const titleFor = (source: DesktopSource): string => {
    switch (source.id) {
      case 'system':
        return t('sourceSystem') + ' — ' + t('sourcesHint');
      case 'microphone':
        return t('sourceMic') + ' — ' + t('sourcesHint');
      case 'phone':
        return phoneUsbAudio
          ? t('sourcePhone') + ' — USB'
          : lastPhoneAt > 0
            ? t('sourcePhone') + ' — live'
            : t('sourcePhone') + ' — Wi-Fi / QR / USB';
      case 'phone-mic':
        return t('sourcePhoneMic') + ' — ' + t('sourcesHint');
    }
  };

  const micText = !sessionActive
    ? t('micIdle')
    : micActive
      ? t('micCapturing')
      : t('micNoSignal');

  const renderDevice = (device: DesktopSource['device']) => (
    <div className="source-device">
      <span className="device-name">{deviceName(device)}</span>
      {DESKTOP_SOURCES.filter((source) => source.device === device).map((source) => {
        const key = SETTING_FOR[source.id];
        const pressed = Boolean(settings[key]);
        return (
          <button
            key={source.id}
            className={`source-pill ${pressed ? 'on' : ''}`}
            onClick={() => setSettings({ [key]: !pressed } as Partial<Settings>)}
            title={titleFor(source)}
            aria-pressed={pressed}
          >
            <i className="source-dot" /> {t(source.pillKey)}
          </button>
        );
      })}
      {device === 'machine' && settings.includeMicrophone && (
        <span
          className={`mic-meter ${micActive && sessionActive ? 'active' : ''}`}
          title={`${t('sourceMic')} — ${micText}`}
        >
          <svg className="mic-icon" viewBox="0 0 24 24" aria-hidden="true">
            <rect x="9" y="3" width="6" height="11" rx="3" />
            <path d="M6 11a6 6 0 0 0 12 0M12 17v4" fill="none" stroke="currentColor" strokeWidth="2" />
          </svg>
          <span className="mic-track">
            <span className="mic-fill" style={{ width: `${Math.min(100, Math.round(micLevel * 140))}%` }} />
          </span>
          <small>{micText}</small>
        </span>
      )}
    </div>
  );

  return (
    <section className="control-card source-panel" aria-label={t('sourcesSection')}>
      <div className="control-head">
        <h2>{t('sourcesSection')}</h2>
        <small>{t('sourcesHint')}</small>
      </div>
      <div className="source-grid">
        {renderDevice('machine')}
        {renderDevice('phone')}
      </div>
      <button
        className={`source-pill pair-button ${pairOpen ? 'open' : ''}`}
        onClick={() => setPairOpen((open) => !open)}
        title="QR, Wi-Fi / USB"
        aria-expanded={pairOpen}
      >
        {t('pair')}
      </button>
      {pairOpen && (
        <div className="pair-popover">
          <div className="pair-popover-head">
            <strong>{t('pair')} — {t('devicePhone')}</strong>
            <button className="button tiny ghost" onClick={() => setPairOpen(false)} aria-label="Đóng">×</button>
          </div>
          <PairPhonePanel />
        </div>
      )}
    </section>
  );
}
