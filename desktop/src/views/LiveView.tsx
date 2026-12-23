import { CaptionPanel } from '../components/CaptionPanel';
import { SessionPanel } from '../components/SessionPanel';
import { SourceMatrix } from '../components/SourceMatrix';
import { translate } from '../i18n';
import { installHintFor } from '../bridge/install';
import { useAppStore } from '../store/useAppStore';
import { writeTextToClipboard } from '../platform/tauri';

const MODEL_LABELS: Record<string, string> = {
  'sense-voice': 'SenseVoice',
  'whisper-medium': 'Whisper medium',
  'whisper-large-v3': 'Whisper large-v3',
  'apple-speech': 'Apple Speech',
};

/**
 * Live screen = a thin composition of three independent layers:
 *   SessionPanel  — ONE switch for listening + an honest status line (lifecycle)
 *   SourceMatrix  — device x signal configuration; picking one starts listening
 *   CaptionPanel  — output only (floating window / clipboard / transcript)
 * Cross-cutting alerts sit between them so a bridge problem is visible without implying a
 * session state change. No layer reaches into another layer's state.
 */
export function LiveView() {
  const connection = useAppStore((s) => s.connection);
  const health = useAppStore((s) => s.health);
  const lastError = useAppStore((s) => s.lastError);
  const warnings = useAppStore((s) => s.warnings);
  const settings = useAppStore((s) => s.settings);
  const host = useAppStore((s) => s.host);
  const capabilities = useAppStore((s) => s.capabilities);
  const openPermissions = useAppStore((s) => s.openPermissionSettings);
  const retryBridge = useAppStore((s) => s.retryBridge);
  const t = (key: Parameters<typeof translate>[1]) => translate(settings.locale, key);

  const permissionDenied = settings.includeSystem && health?.system_audio === 'denied' && capabilities.permissionPane;
  const install = installHintFor(host);
  // The bridge is not answering. One fact, used by both the recovery alert and the
  // error line, so the same message is never shown twice.
  const bridgeUnreachable =
    health === null && (connection === 'offline' || connection === 'reconnecting');
  const modelLabel = health === null ? t('bridgeMissing') : (MODEL_LABELS[health.model_id] ?? health.model_id);

  return (
    <div className="view live-view">
      <div className="live-meta">
        <h1>{t('tabLive')}</h1>
        <span className="muted">{modelLabel}</span>
      </div>

      <SessionPanel />
      <SourceMatrix />

      {bridgeUnreachable && (
        // Reachable-bridge is the one fact this alert needs. A reconnecting stream with no
        // health is still "the bridge is not answering", so the install/retry path must show
        // instead of only the raw error line.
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
            <button className="button ghost" onClick={() => void retryBridge()}>
              {t('retry')}
            </button>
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

      {lastError !== '' && !bridgeUnreachable && (
        // While the bridge is unreachable the alert above already says it (and offers the
        // fix); repeating lastError underneath is noise, not information.
        <div className="alert error">
          <strong>{t('error')}</strong> {lastError}
        </div>
      )}

      {warnings.map((warning, index) => (
        <div className="alert info" key={`${warning}-${index}`}>{warning}</div>
      ))}

      <CaptionPanel />
    </div>
  );
}
