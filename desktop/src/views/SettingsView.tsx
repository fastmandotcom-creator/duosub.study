import { useEffect, useState, type ReactNode } from 'react';
import { useAppStore } from '../store/useAppStore';
import { translate } from '../i18n';
import type { TranslationProvider } from '../translation/types';
import { OS_LABEL } from '../platform/os';
import { SOURCE_LANGUAGES, supportedLanguagesFor } from '../platform/asrLanguageRegistry';
import { invokeSafe, isTauri } from '../platform/tauri';

// Model names stay as they are (brand names); only the hint is localized.
const FAMILIES = [
  { id: 'apple-speech', label: 'Apple Speech (on-device)', hintKey: 'familyAppleHint' },
  { id: 'sense-voice', label: 'SenseVoice (fast)', hintKey: 'familySenseHint' },
  { id: 'whisper-medium', label: 'Whisper medium', hintKey: 'familyWhisperMediumHint' },
  { id: 'whisper-large-v3', label: 'Whisper large-v3', hintKey: 'familyWhisperLargeHint' },
  { id: 'auto', label: 'Auto (SenseVoice)', hintKey: 'familyAutoHint' },
] as const;

function Section({ title, children, subtitle }: { title: string; children: ReactNode; subtitle?: string }) {
  return (
    <section className="settings-section">
      <div className="section-head">
        <h2>{title}</h2>
        {subtitle !== undefined && <p className="muted">{subtitle}</p>}
      </div>
      <div className="section-body">{children}</div>
    </section>
  );
}

function Toggle({ checked, onChange, label, hint }: { checked: boolean; onChange: (value: boolean) => void; label: string; hint?: string }) {
  return (
    <label className="toggle-row">
      <input type="checkbox" checked={checked} onChange={(e) => onChange(e.target.checked)} />
      <span className="toggle-track"><span className="toggle-knob" /></span>
      <span>
        <strong>{label}</strong>
        {hint !== undefined && <small>{hint}</small>}
      </span>
    </label>
  );
}

export function SettingsView() {
  const settings = useAppStore((s) => s.settings);
  const setSettings = useAppStore((s) => s.setSettings);
  const health = useAppStore((s) => s.health);
  const host = useAppStore((s) => s.host);
  const capabilities = useAppStore((s) => s.capabilities);
  const vocabulary = useAppStore((s) => s.vocabulary);
  const addVocabulary = useAppStore((s) => s.addVocabulary);
  const updateVocabulary = useAppStore((s) => s.updateVocabulary);
  const deleteVocabulary = useAppStore((s) => s.deleteVocabulary);
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const micDeviceName = useAppStore((s) => s.micDeviceName);
  const micDevices = useAppStore((s) => s.micDevices);
  const [micVolume, setMicVolume] = useState<number | null>(null);
  useEffect(() => {
    if (!isTauri()) return;
    void invokeSafe<number>('mic_volume').then((volume) => setMicVolume(volume ?? null));
  }, []);
  const t = (key: Parameters<typeof translate>[1]) => translate(settings.locale, key);

  const family = FAMILIES.find((item) => item.id === settings.family) ?? FAMILIES[0];
  const appleUnsupported = settings.family === 'apple-speech' && health?.apple_speech_available === false;
  // The languages the SELECTED family can actually transcribe (bridge report first, the
  // declared registry when the bridge is offline). null = unknown: disable nothing.
  const supported = supportedLanguagesFor(settings.family, health);
  const languageBlocked =
    supported !== null && settings.language !== 'auto' && !supported.has(settings.language);

  return (
    <div className="view settings-view">
      <header className="view-header">
        <div>
          <h1>{t('settingsTitle')}</h1>
          <p className="muted">{t('settingsSavedHint')}</p>
        </div>
      </header>

      <Section
        title={t('captionSource')}
        subtitle={`${OS_LABEL[host]} · ${health?.capture_backend ?? t('bridgeNotConnected')} · ${capabilities.systemAudioCapture ? t('systemCaptureAvailable') : t('systemCaptureMissing')}`}
      >
        {!capabilities.systemAudioCapture && <div className="alert info">{t('linuxMicOnlyNote')}</div>}
        <div className="field-grid">
          <label className="field">
            <span>{t('sourceLanguage')}</span>
            <select value={settings.language} onChange={(e) => setSettings({ language: e.target.value })}>
              <option value="auto">{t('autoDetect')}</option>
              {SOURCE_LANGUAGES.map((item) => {
                // Disabled, never removed: a language that silently disappears reads as
                // "the app does not support my language".
                const blocked = supported !== null && !supported.has(item.code);
                return (
                  <option key={item.code} value={item.code} disabled={blocked}>
                    {blocked ? `${item.label} · ${t('languageNeedsWhisper')}` : item.label}
                  </option>
                );
              })}
            </select>
            <small>{t('languageNote')}</small>
          </label>
          <label className="field">
            <span>{t('modelFamily')}</span>
            <select value={settings.family} onChange={(e) => void useAppStore.getState().selectFamily(e.target.value)}>
              {FAMILIES.map((item) => (
                <option
                  key={item.id}
                  value={item.id}
                  disabled={item.id === 'apple-speech' && !capabilities.appleSpeech}
                >
                  {item.label}
                </option>
              ))}
            </select>
            <small>{t(family.hintKey)}</small>
          </label>
        </div>
        {appleUnsupported && <div className="alert info">{t('appleSpeechUnsupported')}</div>}
        {languageBlocked && (
          <div className="alert info">
            {t('languageUnsupported')}{' '}
            <button
              type="button"
              className="button tiny"
              onClick={() => void useAppStore.getState().selectFamily('whisper-medium')}
            >
              {t('switchToWhisper')}
            </button>
          </div>
        )}
        <label className="field narrow">
          <span>{t('bridgeUrl')}</span>
          <input value={settings.bridgeUrl} onChange={(e) => setSettings({ bridgeUrl: e.target.value })} />
        </label>
      </Section>

      <Section title={t('translator')} subtitle={t('translationPrivacyHint')}>
        <div className="field-grid">
          <label className="field">
            <span>{t('translator')}</span>
            <select
              value={settings.translationProvider}
              onChange={(e) => setSettings({ translationProvider: e.target.value as TranslationProvider })}
            >
              <option value="google">Google Translate · free (cached)</option>
              <option value="gemini">Gemini · text streaming</option>
              <option value="openai">OpenAI · text streaming</option>
              <option value="none">{t('noTranslation')}</option>
            </select>
          </label>
          <label className="field">
            <span>{t('targetLanguage')}</span>
            <select value={settings.targetLanguage} onChange={(e) => setSettings({ targetLanguage: e.target.value })}>
              <option value="vi">Tiếng Việt</option>
              <option value="en">English</option>
              <option value="ja">日本語</option>
              <option value="zh">中文</option>
              <option value="ko">한국어</option>
            </select>
          </label>
          {settings.translationProvider !== 'none' && settings.translationProvider !== 'google' && (
            <>
              <label className="field">
                <span>{t('apiKey')}</span>
                <input
                  type="password"
                  value={settings.apiKeys[settings.translationProvider] ?? ''}
                  onChange={(e) =>
                    setSettings({ apiKeys: { ...settings.apiKeys, [settings.translationProvider]: e.target.value } })
                  }
                />
              </label>
              <label className="field">
                <span>{t('modelId')}</span>
                <input
                  placeholder={settings.translationProvider === 'gemini' ? 'gemini-2.5-flash-lite' : 'gpt-4o-mini'}
                  value={settings.models[settings.translationProvider] ?? ''}
                  onChange={(e) =>
                    setSettings({ models: { ...settings.models, [settings.translationProvider]: e.target.value } })
                  }
                />
              </label>
            </>
          )}
        </div>
      </Section>

      <Section title={t('outputHotkeysSection')}>
        <Toggle
          checked={settings.showSource}
          onChange={(showSource) => setSettings({ showSource })}
          label={t('showSource')}
          hint={t('showSourceHint')}
        />
        <Toggle
          checked={settings.overlayEnabled}
          onChange={(overlayEnabled) => setSettings({ overlayEnabled })}
          label={t('overlay')}
          hint={t('overlayHint')}
        />
        <Toggle
          checked={settings.includeSourceInExport}
          onChange={(includeSourceInExport) => setSettings({ includeSourceInExport })}
          label={t('includeSource')}
        />
        <Toggle
          checked={settings.hotkeysEnabled}
          onChange={(hotkeysEnabled) => setSettings({ hotkeysEnabled })}
          label={t('globalHotkeys')}
          hint={t('hotkeysHint')}
        />
        <Toggle
          checked={settings.autostart}
          onChange={(autostart) => setSettings({ autostart })}
          label={t('autostart')}
        />
        <Toggle
          checked={settings.includeMicrophone}
          onChange={(includeMicrophone) => setSettings({ includeMicrophone })}
          label={t('includeMicrophone')}
          hint={t('includeMicHint')}
        />
        {settings.includeMicrophone && (
          <div className="field-grid mic-fields">
            <label className="field">
              <span>{t('micDevice')}</span>
              <select
                value={settings.micDevice}
                onFocus={() => void useAppStore.getState().loadMicDevices()}
                onChange={(e) => setSettings({ micDevice: e.target.value })}
              >
                <option value="">
                  {t('systemDefault')}
                  {micDeviceName !== '' ? ` (${micDeviceName})` : ''}
                </option>
                {micDevices.map((device) => (
                  <option key={device} value={device}>{device}</option>
                ))}
              </select>
              <small>{t('micDeviceChangeHint')}</small>
            </label>
            {micVolume !== null && (
              <label className="field">
                <span>{t('micVolume')} ({micVolume}%)</span>
                <input
                  type="range"
                  min={0}
                  max={100}
                  value={micVolume}
                  onChange={(e) => {
                    const volume = Number(e.target.value);
                    setMicVolume(volume);
                    void invokeSafe('set_mic_volume', { volume });
                  }}
                />
                <small>{t('micVolumeHint')}</small>
              </label>
            )}
          </div>
        )}
        <Toggle
          checked={settings.fallbackToMicrophone}
          onChange={(fallbackToMicrophone) => setSettings({ fallbackToMicrophone })}
          label={t('fallbackToMicrophone')}
          hint={t('fallbackMicHint')}
        />
        <Toggle
          checked={settings.keepHistory}
          onChange={(keepHistory) => setSettings({ keepHistory })}
          label={t('keepHistory')}
          hint={t('keepHistoryHint')}
        />
        <label className="field narrow">
          <span>{t('fontSize')}: {settings.fontSize}px</span>
          <input
            type="range"
            min={12}
            max={32}
            value={settings.fontSize}
            onChange={(e) => setSettings({ fontSize: Number(e.target.value) })}
          />
        </label>
        <label className="field narrow">
          <span>{t('locale')}</span>
          <select value={settings.locale} onChange={(e) => setSettings({ locale: e.target.value as 'en' | 'vi' })}>
            <option value="vi">Tiếng Việt</option>
            <option value="en">English</option>
          </select>
        </label>
      </Section>

      <Section title={t('vocabulary')} subtitle={t('vocabHint')}>
        <div className="vocab-add">
          <input
            placeholder={t('vocabOriginalPlaceholder')}
            value={from}
            onChange={(e) => setFrom(e.target.value)}
          />
          <input
            placeholder={t('vocabReplacementPlaceholder')}
            value={to}
            onChange={(e) => setTo(e.target.value)}
          />
          <button
            className="button primary"
            onClick={() => {
              if (from.trim() === '' || to.trim() === '') return;
              addVocabulary({ from: from.trim(), to: to.trim(), enabled: true });
              setFrom('');
              setTo('');
            }}
          >
            + {t('add')}
          </button>
        </div>
        <div className="vocab-list">
          {vocabulary.length === 0 ? <p className="muted">{t('vocabEmpty')}</p> : vocabulary.map((entry) => (
            <div className="vocab-row" key={entry.id}>
              <input
                type="checkbox"
                checked={entry.enabled}
                onChange={(e) => updateVocabulary(entry.id, { enabled: e.target.checked })}
              />
              <span>{entry.from}</span>
              <span className="muted">→</span>
              <span>{entry.to}</span>
              <button className="button tiny ghost" onClick={() => deleteVocabulary(entry.id)}>×</button>
            </div>
          ))}
        </div>
      </Section>
    </div>
  );
}
