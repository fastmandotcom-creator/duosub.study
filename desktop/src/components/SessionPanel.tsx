import { useEffect, useState } from 'react';
import { translate } from '../i18n';
import { useAppStore } from '../store/useAppStore';
import { enabledSources, formatElapsed } from '../views/liveModel';

/**
 * Layer 1 — session lifecycle.
 *
 * One switch, one honest status line. It never owns source configuration (that is the source
 * matrix) and never owns rendering (that is the caption panel). The status is derived from the
 * bridge's own session state plus the sources the user actually selected, so it cannot claim
 * "listening" while the bridge is idle.
 */
export function SessionPanel() {
  const sessionActive = useAppStore((s) => s.sessionActive);
  const sessionStartedAt = useAppStore((s) => s.sessionStartedAt);
  const starting = useAppStore((s) => s.starting);
  const health = useAppStore((s) => s.health);
  const connection = useAppStore((s) => s.connection);
  const settings = useAppStore((s) => s.settings);
  const start = useAppStore((s) => s.start);
  const stop = useAppStore((s) => s.stop);

  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!sessionActive) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [sessionActive, sessionStartedAt]);

  const t = (key: Parameters<typeof translate>[1]) => translate(settings.locale, key);
  const live = sessionActive && health?.session?.active === true;
  const names = enabledSources(settings).map((source) => t(source.labelKey));
  const noSources = names.length === 0;
  // No health while the stream is down = the bridge is not answering. Starting would
  // only reproduce the same error, so the switch waits for the recovery path instead.
  const bridgeDown = health === null && (connection === 'offline' || connection === 'reconnecting');
  const status = starting
    ? t('startingCaptions')
    : live
      ? `${t('listening')}: ${names.join(' · ')} · ${formatElapsed(now - sessionStartedAt)}`
      : bridgeDown
        ? t('bridgeMissing')
        : noSources
          ? t('noSourcesHint')
          : t('idleStatus');

  return (
    <section className="control-card session-panel" aria-label={t('sessionSection')}>
      <div className="control-head">
        <h2>{t('sessionSection')}</h2>
        <span className={`session-state ${live ? 'live' : starting ? 'busy' : ''}`}>
          <i className="state-dot" />
          {status}
        </span>
      </div>
      <div className="session-body">
        <button
          className={`button master-toggle ${sessionActive ? 'danger' : 'primary'}`}
          // With no source selected there is nothing to listen to; the toggle is disabled so it
          // cannot silently pick a source behind the user's back. Picking a pill enables it.
          // A dead bridge disables it too: the click could only fail.
          disabled={starting || (!sessionActive && (noSources || bridgeDown))}
          title={
            !sessionActive && bridgeDown
              ? t('bridgeMissingHint')
              : !sessionActive && noSources
                ? t('pickOneSource')
                : undefined
          }
          aria-pressed={sessionActive}
          onClick={() => void (sessionActive ? stop() : start())}
        >
          {starting ? t('startingCaptions') : sessionActive ? `■ ${t('stop')}` : `▶ ${t('start')}`}
        </button>
        <small className="session-hint">
          {sessionActive
            ? t('sessionHintOn')
            : bridgeDown
              ? t('bridgeMissingHint')
              : noSources
                ? t('noSourcesHint')
                : t('sessionHintOff')}
        </small>
      </div>
    </section>
  );
}
