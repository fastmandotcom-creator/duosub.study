import { translate } from '../i18n';
import { useAppStore, type Settings } from '../store/useAppStore';
import { DESKTOP_SOURCES, type DesktopSource } from '../views/liveModel';

/** The setting each bridge signal maps to. One table, so pills and status never drift. */
const SETTING_FOR: Record<DesktopSource['id'], keyof Settings> = {
  system: 'includeSystem',
  microphone: 'includeMicrophone',
};

/**
 * Layer 2 — source configuration for this computer.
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
  const host = useAppStore((s) => s.host);
  const health = useAppStore((s) => s.health);

  const t = (key: Parameters<typeof translate>[1]) => translate(settings.locale, key);
  const machineName = t(host === 'macos' ? 'deviceMac' : 'deviceComputer');

  const titleFor = (source: DesktopSource): string => {
    switch (source.id) {
      case 'system':
        return t('sourceSystem') + ' — ' + t('sourcesHint');
      case 'microphone':
        return t('sourceMic') + ' — ' + t('sourcesHint');
    }
  };

  const micText = !sessionActive
    ? t('micIdle')
    : micActive
      ? t('micCapturing')
      : t('micNoSignal');

  return (
    <section className="control-card source-panel" aria-label={t('sourcesSection')}>
      <div className="control-head">
        <h2>{t('sourcesSection')}</h2>
        <small>{t('sourcesHint')}</small>
      </div>
      {health?.diarization !== undefined && (
        <small className="source-capability">
          {health.diarization ? t('speakerLabelsOn') : t('speakerLabelsOff')}
        </small>
      )}
      <div className="source-grid">
        <div className="source-device">
          <span className="device-name">{machineName}</span>
          {DESKTOP_SOURCES.map((source) => {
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
          {settings.includeMicrophone && (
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
      </div>
    </section>
  );
}
