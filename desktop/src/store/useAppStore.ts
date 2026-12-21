import { create } from 'zustand';
import { createJSONStorage, persist } from 'zustand/middleware';
import type { BridgeEvent, HealthResponse, StartResult } from '@duosub/caption-contract';
import { BridgeClient, BridgeCallError, type BridgeConnectionState } from '../bridge/BridgeClient';
import {
  applySegment,
  setTranslation,
  type CaptionRow,
  type TranslationState,
} from '../caption/captionEngine';
import { emitSafe, invokeOrError, invokeSafe, isTauri } from '../platform/tauri';
import { translate, type Locale } from '../i18n';
import { capabilitiesFor, defaultFamilyFor, detectHostOS, type HostCapabilities, type HostOS } from '../platform/os';
import { phoneUsbAction } from '../phone/usbAudio';
import { CloudTranslator, NoopTranslator } from '../translation/cloudTranslator';
import { GoogleTranslator } from '../translation/googleTranslator';
import { resolveTranslationProvider } from '../translation/policy';
import { TranslationPipeline } from '../translation/pipeline';
import type { Translator, TranslationProvider } from '../translation/types';
import { applyVocabulary, type VocabularyEntry } from '../vocabulary/vocabulary';

export interface Settings {
  bridgeUrl: string;
  bridgeToken: string;
  language: string;
  family: string;
  targetLanguage: string;
  translationProvider: TranslationProvider;
  apiKeys: Partial<Record<TranslationProvider, string>>;
  models: Partial<Record<TranslationProvider, string>>;
  overlayEnabled: boolean;
  autostart: boolean;
  hotkeysEnabled: boolean;
  locale: Locale;
  showSource: boolean;
  includeSourceInExport: boolean;
  fontSize: number;
  /** Off by default: large saved transcripts were the main source of UI lag. */
  keepHistory: boolean;
  /** Include your own voice. Off by default: this system listens to the meeting/system audio. */
  includeMicrophone: boolean;
  /** Listen to this machine's own audio (meetings, videos, browser). On by default. */
  includeSystem: boolean;
  /** Accept audio pushed by the phone companion. On by default; free when no phone connects. */
  includePhone: boolean;
  /** Accept the phone's microphone (call mode) as its own signal. */
  includePhoneMic: boolean;
  /** Input device for the microphone source. Empty = the system default. */
  micDevice: string;
  /** Fall back to microphone-only when system audio is temporarily unavailable. Opt-in. */
  fallbackToMicrophone: boolean;
  /** Bind the bridge to 0.0.0.0 so a phone on the same Wi-Fi can pair over the LAN. */
  pairingLan: boolean;
}

export interface SessionRecord {
  id: string;
  startedAt: number;
  endedAt: number;
  language: string;
  family: string;
  rows: CaptionRow[];
}

export type AppView = 'live' | 'history' | 'settings' | 'diagnostics';

export interface AppState {
  settings: Settings;
  onboardingDone: boolean;
  view: AppView;
  connection: BridgeConnectionState;
  health: HealthResponse | null;
  lastSeq: number;
  rows: CaptionRow[];
  /** Live in-progress utterance — UI-only, never persisted, replaced on each partial. */
  interimText: string;
  sessionId: string;
  sessionActive: boolean;
  /** Wall-clock ms when the current session started — drives the honest elapsed clock in the UI. */
  sessionStartedAt: number;
  starting: boolean;
  lastError: string;
  warnings: string[];
  vocabulary: VocabularyEntry[];
  sessions: SessionRecord[];
  overlayVisible: boolean;
  /** Wall-clock ms of the last caption that arrived from the phone producer (0 = never). */
  lastPhoneAt: number;
  /** USB phone serial currently visible to adb, or null. */
  phoneUsbDevice: string | null;
  /** scrcpy is forwarding the phone's audio into this machine. */
  phoneUsbAudio: boolean;
  phoneUsbBusy: boolean;
  phoneUsbError: string;
  /** Live peak (0..1) of the microphone the bridge is capturing. */
  micLevel: number;
  /** True while fresh mic frames arrive, so the UI can show "đang thu". */
  micActive: boolean;
  /** Input device the bridge actually opened. */
  micDeviceName: string;
  /** Input devices the bridge can open (loaded on demand). */
  micDevices: string[];
  version: string;
  host: HostOS;
  capabilities: HostCapabilities;

  init: () => void;
  setView: (view: AppView) => void;
  setSettings: (patch: Partial<Settings>) => void;
  setPairingLan: (enabled: boolean) => Promise<void>;
  finishOnboarding: () => void;
  refreshHealth: () => Promise<void>;
  start: () => Promise<void>;
  stop: () => Promise<void>;
  selectFamily: (family: string) => Promise<void>;
  handleEvent: (event: BridgeEvent) => void;
  setTranslation: (id: string, text: string, state: TranslationState) => void;
  openPermissionSettings: () => Promise<void>;
  setOverlayVisible: (visible: boolean) => Promise<void>;
  toggleOverlay: () => Promise<void>;
  refreshPhoneUsb: () => Promise<void>;
  togglePhoneUsb: () => Promise<void>;
  refreshMicLevel: () => Promise<void>;
  loadMicDevices: () => Promise<void>;
  addVocabulary: (entry: Omit<VocabularyEntry, 'id'>) => void;
  updateVocabulary: (id: string, patch: Partial<VocabularyEntry>) => void;
  deleteVocabulary: (id: string) => void;
  clearSession: () => void;
  clearHistory: () => void;
  copyTranscript: () => Promise<void>;
  checkForUpdates: () => Promise<string>;
}

export const DEFAULT_SETTINGS: Settings = {
  bridgeUrl: 'http://127.0.0.1:4499',
  bridgeToken: '',
  language: 'auto',
  family: 'apple-speech',
  targetLanguage: 'vi',
  // Translation is OPT-IN. The app's job is to show captions captured on this machine; cloud
  // translation only happens when the user explicitly enables it with their own API key.
  translationProvider: 'google',
  apiKeys: { gemini: '', openai: '' },
  models: { gemini: '', openai: '' },
  overlayEnabled: true,
  autostart: false,
  hotkeysEnabled: true,
  locale: 'vi',
  showSource: true,
  includeSourceInExport: true,
  fontSize: 18,
  keepHistory: false,
  includeMicrophone: false,
  includeSystem: true,
  includePhone: true,
  includePhoneMic: false,
  micDevice: '',
  fallbackToMicrophone: false,
  pairingLan: false,
};

const APP_VERSION = '1.3.36';
const STREAM_KEY = 'duosub.desktop.v1';

/** Before the native shell answers, the UA is the only host hint available. */
const INITIAL_HOST = detectHostOS(null, typeof navigator === 'undefined' ? '' : navigator.userAgent);
const BASE_SETTINGS: Settings = {
  ...DEFAULT_SETTINGS,
  family: defaultFamilyFor(
    INITIAL_HOST,
    typeof navigator === 'undefined' ? 'en' : navigator.language,
  ),
  // Default: the bridge listens to the meeting/system audio. Microphone is opt-in.
};

let client = new BridgeClient(DEFAULT_SETTINGS.bridgeUrl, DEFAULT_SETTINGS.bridgeToken);
let unsubscribeStream: (() => void) | null = null;
let healthTimer: ReturnType<typeof setInterval> | null = null;
let pipeline: TranslationPipeline | null = null;
let currentTranslator: Translator | null = null;
let bridgeSpawnAttempted = false;
let leaseTimer: ReturnType<typeof setInterval> | null = null;
/**
 * The user wants captions running. Set on a successful start, cleared by stop() or a bridge
 * `session_stopped`. A bridge restart (Wi-Fi/host toggle, update, crash) must not look like a
 * user stop: it keeps this flag so the session is resumed automatically.
 */
let desiredSession = false;
/** Bounded retries for an automatic resume; a permanently broken start must not loop forever. */
let resumeAttempts = 0;
const MAX_RESUME_ATTEMPTS = 3;
/** Consecutive health polls that report no session while the UI still shows one. */
let sessionMissingStreak = 0;
/** Polls adb/scrcpy so USB phone audio can start and stop by itself. */
let phoneUsbTimer: ReturnType<typeof setInterval> | null = null;
/** Device the user stopped by hand: no auto-start again until it is unplugged. */
let phoneUsbSuppressedFor: string | null = null;
/** Ticks without a caption session; USB audio stops only after a short grace period so a
 * source toggle (which restarts the session) does not mute/unmute the phone. */
let phoneUsbIdleTicks = 0;
/** A source change restarts the session: keep the caption window on screen during the swap. */
let restartInProgress = false;


const enabledSourceCount = (settings: Settings): number =>
  Number(settings.includeSystem) +
  Number(settings.includePhone) +
  Number(settings.includePhoneMic) +
  Number(settings.includeMicrophone);

function buildTranslator(settings: Settings): Translator | null {
  if (settings.translationProvider === 'none') return new NoopTranslator();
  if (settings.translationProvider === 'google') return new GoogleTranslator();
  const key = (settings.apiKeys[settings.translationProvider] ?? '').trim();
  if (key === '') return null;
  return new CloudTranslator({
    provider: settings.translationProvider,
    apiKey: key,
    model: (settings.models[settings.translationProvider] ?? '').trim() || undefined,
  });
}

function mapWarning(code: string, locale: Locale): string {
  switch (code) {
    case 'microphone-unavailable':
      return translate(locale, 'micUnavailable');
    default:
      return code;
  }
}

const id = (): string => `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;

export const useAppStore = create<AppState>()(
  persist(
    (set, get) => {
      const emitCaption = () => {
        const state = get();
        void emitSafe('duosub:caption', {
          rows: state.rows.slice(-2),
          visible: state.overlayVisible,
          showSource: state.settings.showSource,
          fontSize: state.settings.fontSize,
        });
      };

      const startPhoneUsb = async (): Promise<void> => {
        set({ phoneUsbBusy: true, phoneUsbError: '' });
        try {
          if (!get().sessionActive) await get().start();
          const { value, error } = await invokeOrError<string>('start_phone_audio');
          if (value === 'started' || value === 'running') {
            set({ phoneUsbAudio: true });
          } else {
            set({
              phoneUsbError:
                error || 'Không bật được âm thanh USB. Kiểm tra scrcpy, adb và USB debugging.',
            });
          }
        } finally {
          set({ phoneUsbBusy: false });
        }
      };

      const stopPhoneUsb = async (): Promise<void> => {
        set({ phoneUsbBusy: true });
        try {
          await invokeSafe('stop_phone_audio');
          set({ phoneUsbAudio: false });
        } finally {
          set({ phoneUsbBusy: false });
        }
      };

      const resumeSession = () => {
        if (!desiredSession || get().starting || get().sessionActive) return;
        if (resumeAttempts >= MAX_RESUME_ATTEMPTS) {
          desiredSession = false;
          set({ lastError: translate(get().settings.locale, 'resumeFailed') });
          return;
        }
        resumeAttempts += 1;
        void get().start();
      };

      const restartStream = () => {
        unsubscribeStream?.();
        unsubscribeStream = null;
        const state = get();
        client = new BridgeClient(state.settings.bridgeUrl, state.settings.bridgeToken);
        // A fresh viewer must not replay the bridge's ring: that floods stale captions into the
        // queue and the browser's storage. Start at the newest seq instead. The session behind a
        // new bridge process is gone, so show the honest idle state; refreshHealth/resumeSession
        // brings it back if the user had captions running.
        set({ lastSeq: 0, rows: [], interimText: '', sessionId: '', sessionActive: false, sessionStartedAt: 0 });
        unsubscribeStream = client.subscribe({
          onEvent: (event) => get().handleEvent(event),
          onState: (connection) => set({ connection }),
          fresh: true,
          getSince: () => get().lastSeq,
          onReset: () => {
            // New bridge process: its seq starts at 0 and the old utterances no longer exist.
            pipeline?.cancelAll();
            set({ lastSeq: 0, rows: [], interimText: '', sessionId: '', sessionActive: false, sessionStartedAt: 0, warnings: [] });
            // The restart was not a user stop: keep captions running without a manual Stop/Start.
            resumeSession();
          },
        });
      };

      const reconfigurePipeline = () => {
        const state = get();
        currentTranslator = buildTranslator(state.settings);
        pipeline?.configure(currentTranslator, state.settings.targetLanguage);
        if (currentTranslator === null) {
          set({
            rows: state.rows.map((row) =>
              row.translationState === 'pending' || row.translationState === 'streaming'
                ? { ...row, translationState: 'error' as const }
                : row,
            ),
          });
        }
      };

      return {
        settings: BASE_SETTINGS,
        onboardingDone: false,
        view: 'live',
        connection: 'offline',
        health: null,
        lastSeq: 0,
        rows: [],
        interimText: '',
        sessionId: '',
        sessionActive: false,
        sessionStartedAt: 0,
        starting: false,
        lastError: '',
        warnings: [],
        vocabulary: [],
        sessions: [],
        overlayVisible: false,
        lastPhoneAt: 0,
        phoneUsbDevice: null,
        phoneUsbAudio: false,
        phoneUsbBusy: false,
        phoneUsbError: '',
        micLevel: 0,
        micActive: false,
        micDeviceName: '',
        micDevices: [],
        version: APP_VERSION,
        host: INITIAL_HOST,
        capabilities: capabilitiesFor(INITIAL_HOST),

        init: () => {
          // Idempotent: HMR can leave module-level timers alive while a fresh React tree calls
          // init() again. Sessions are never started here — only the user's Start button does.
          if (pipeline !== null) return;
          // Bound persisted data even if the user enabled history at some point in the past.
          set({
            sessions: get().settings.keepHistory
              ? get().sessions.slice(0, 3).map((session) => ({
                  ...session,
                  rows: session.rows.slice(-40),
                }))
              : [],
          });
          void invokeSafe<{ os: string }>('host_info').then((info) => {
            if (info?.os === undefined) return;
            const host = detectHostOS(info.os);
            if (host !== get().host) set({ host, capabilities: capabilitiesFor(host) });
          });
          pipeline = new TranslationPipeline(currentTranslator, get().settings.targetLanguage, {
            onUpdate: (rowId, text, state) => get().setTranslation(rowId, text, state),
            debounceMs: 350,
          });
          reconfigurePipeline();
          restartStream();
          void get().refreshHealth();
          // SSE onopen already flips the pill to online; health only needs a slow safety poll.
          healthTimer = setInterval(() => void get().refreshHealth(), 10_000);
          // USB audio follows the cable and the session: plugged in → forwarded, no taps.
          phoneUsbTimer = setInterval(() => void get().refreshPhoneUsb(), 3000);
          // Mirrored from the native side: tray / hotkeys ask the webview to change state.
          void import('../platform/tauri').then(({ listenSafe }) => {
            void listenSafe< string>('duosub:toggle-overlay', () => void get().toggleOverlay());
            void listenSafe<string>('duosub:start-stop', () => {
              if (get().sessionActive) void get().stop();
              else void get().start();
            });
            void listenSafe<string>('duosub:copy-transcript', () => void get().copyTranscript());
            // The caption window's language picker asks the owner of the settings to change.
            void listenSafe<string>('duosub:target-language', (language) => {
              if (typeof language === 'string' && language !== '') get().setSettings({ targetLanguage: language });
            });
            // Quick controls in the caption window: font size and the original line.
            void listenSafe<number>('duosub:font-size', (size) => {
              if (typeof size === 'number' && Number.isFinite(size)) {
                get().setSettings({ fontSize: Math.min(32, Math.max(12, Math.round(size))) });
              }
            });
            void listenSafe<boolean>('duosub:show-source', (show) => {
              if (typeof show === 'boolean') get().setSettings({ showSource: show });
            });
          });
        },

        setView: (view) => set({ view }),

        setSettings: (patch) => {
          const before = get().settings;
          const settings = { ...before, ...patch };
          const enabled = enabledSourceCount(settings);
          // Zero selected sources is a legitimate state: "I am not listening to anything".
          // Never silently force another source on — that was the old behaviour and it made
          // turning the mic off look like it switched the audio on. We simply never START
          // with an empty list, so an empty config is safe to keep in the UI.
          set({ settings, lastError: '' });
          const sourcesChanged =
            settings.includeSystem !== before.includeSystem ||
            settings.includePhone !== before.includePhone ||
            settings.includePhoneMic !== before.includePhoneMic ||
            settings.includeMicrophone !== before.includeMicrophone ||
            settings.fallbackToMicrophone !== before.fallbackToMicrophone;
          if (sourcesChanged && get().sessionActive) {
            if (enabled === 0) {
              // The user removed the last thing we were listening to: that IS the intent to
              // stop. No fallback source, no error banner — the master switch reads off.
              void get().stop();
            } else {
              // The bridge only reads `sources` at session start; restart so flipping the
              // toggle takes effect immediately instead of keeping the old stream.
              restartInProgress = true;
              void get()
                .stop()
                .then(() => get().start())
                .finally(() => {
                  restartInProgress = false;
                });
            }
          } else if (sourcesChanged && enabled > enabledSourceCount(before)) {
            // Picking a source while idle IS the intent to listen: start right away so the mic
            // meter and captions respond to the click instead of silently doing nothing.
            void get().start();
          }
          // Turning the phone back on is a fresh intent: allow USB audio to start again.
          if (patch.includePhone === true && before.includePhone === false) phoneUsbSuppressedFor = null;
          if (
            patch.bridgeUrl !== undefined ||
            patch.bridgeToken !== undefined
          ) {
            restartStream();
            void get().refreshHealth();
          }
          if (
            patch.translationProvider !== undefined ||
            patch.targetLanguage !== undefined ||
            patch.apiKeys !== undefined ||
            patch.models !== undefined
          ) {
            reconfigurePipeline();
          }
          if (patch.targetLanguage !== undefined && patch.targetLanguage !== before.targetLanguage) {
            void emitSafe('duosub:target-language-changed', patch.targetLanguage);
          }
          if (patch.autostart !== undefined) {
            void invokeSafe('set_autostart', { enabled: patch.autostart });
          }
          if (patch.hotkeysEnabled !== undefined) {
            void invokeSafe('set_hotkeys', { enabled: patch.hotkeysEnabled });
          }
          if (patch.overlayEnabled !== undefined && patch.overlayEnabled === false) {
            void get().setOverlayVisible(false);
          }
        },

        setPairingLan: async (enabled) => {
          const wasActive = desiredSession;
          get().setSettings({ pairingLan: enabled });
          const restarted = await invokeSafe<string>('restart_bridge', {
            host: enabled ? '0.0.0.0' : null,
          });
          if (restarted === null) {
            set({
              lastError:
                'Không đổi được chế độ Wi-Fi: bridge đang chạy độc lập. Thoát nó rồi thử lại.',
            });
            return;
          }
          // The bridge restart dropped the session. Wait for the new process before
          // re-subscribing, then bring the captions back right away: this window is open now,
          // so don't depend on the slow health timer (hidden webviews may throttle it).
          for (let attempt = 0; attempt < 4; attempt += 1) {
            await new Promise((resolve) => setTimeout(resolve, 700));
            try {
              await client.health();
              break;
            } catch {
              // still booting
            }
          }
          restartStream();
          await get().refreshHealth();
          if (wasActive && get().connection === 'online') resumeSession();
        },

        finishOnboarding: () => {
          set({ onboardingDone: true });
          if (get().settings.autostart) void invokeSafe('set_autostart', { enabled: true });
          if (get().settings.hotkeysEnabled) void invokeSafe('set_hotkeys', { enabled: true });
        },

        refreshHealth: async () => {
          try {
            const health = await client.health();
            const host = detectHostOS(health.platform);
            set({
              health,
              connection: 'online',
              lastError: '',
              ...(host !== get().host ? { host, capabilities: capabilitiesFor(host) } : {}),
            });
            // A restarted bridge has neither our session nor our lease. If the user had captions
            // running, bring them back instead of waiting for a manual Stop/Start. When the UI still
            // thinks the session is alive, require two polls: one stale response can race a start.
            if (desiredSession && health.session === null) {
              if (get().sessionActive && !get().starting) {
                sessionMissingStreak += 1;
                if (sessionMissingStreak >= 2) {
                  set({ sessionActive: false, sessionId: '', sessionStartedAt: 0 });
                  resumeSession();
                }
              } else if (!get().starting) {
                sessionMissingStreak = 0;
                resumeSession();
              }
            } else {
              sessionMissingStreak = 0;
            }
            return;
          } catch (error) {
            // First offline tick: ask the native shell to spawn the bundled/local bridge once.
            if (!bridgeSpawnAttempted) {
              bridgeSpawnAttempted = true;
              const started = await invokeSafe<string>('start_bridge', {
                host: get().settings.pairingLan ? '0.0.0.0' : null,
              });
              if (started !== null) {
                await new Promise((resolve) => setTimeout(resolve, 700));
                try {
                  const health = await client.health();
                  set({ health, connection: 'online', lastError: '' });
                  return;
                } catch {
                  // fall through to the offline banner
                }
              }
            }
            set({
              health: null,
              connection: error instanceof BridgeCallError ? 'offline' : 'error',
            });
          }
        },

        start: async () => {
          const state = get();
          set({ lastError: '', warnings: [], starting: true });
          // Only the sources the user picked. Never send an empty list: the bridge reads that
          // as "everything available". Check before any bridge call so a zero-source state is
          // a clean no-op with an honest message, never an accidental capture.
          const requestedSources: string[] = [];
          if (state.settings.includeSystem) requestedSources.push('system');
          if (state.settings.includePhone) requestedSources.push('phone');
          if (state.settings.includePhoneMic) requestedSources.push('phone-mic');
          if (state.settings.includeMicrophone) requestedSources.push('microphone');
          if (requestedSources.length === 0) {
            set({ lastError: translate(state.settings.locale, 'pickOneSource'), starting: false });
            return;
          }
          try {
            let health: HealthResponse;
            try {
              health = await client.health();
            } catch {
              throw new BridgeCallError(translate(state.settings.locale, 'bridgeMissing'));
            }
            if (state.settings.includeSystem && health.system_audio === 'denied') {
              throw new BridgeCallError(translate(state.settings.locale, 'permissionNeeded'));
            }
            if (!(await client.claimOwner())) {
              throw new BridgeCallError('Bridge đang được điều khiển bởi client khác. Hãy dừng caption bên kia trước.');
            }
            set({ health });

            let family = state.settings.family;
            const routed =
              family === 'apple-speech' &&
              (!state.capabilities.appleSpeech ||
                health.apple_speech_available === false ||
                (state.settings.language !== 'auto' &&
                  !health.supported_languages.includes(state.settings.language)));
            if (routed) family = 'whisper-medium';

            if (health.family !== family) {
              const supported = await client.selectModel(family);
              set({
                health: { ...health, family, supported_languages: supported },
              });
            }
            if (routed) {
              set({ warnings: [translate(state.settings.locale, 'familyAutoRouted')] });
            }

            let result: StartResult;
            try {
              result = await client.startSession({
                language: state.settings.language,
                sources: requestedSources,
                mode: 'asr',
                micDevice: state.settings.micDevice,
              });
            } catch (error) {
              const message = error instanceof Error ? error.message : String(error);
              // Microphone fallback is strictly opt-in: this tool's job is to caption system audio.
              if (
                state.settings.fallbackToMicrophone &&
                /system audio capture failed|no display/i.test(message)
              ) {
                result = await client.startSession({
                  language: state.settings.language,
                  sources: ['microphone'],
                  mode: 'asr',
                });
                set({ warnings: [...get().warnings, 'Chỉ dùng micro — âm thanh hệ thống chưa sẵn.'] });
              } else {
                throw error;
              }
            }
            // A source toggle restarts the bridge session. Keep the transcript the user is
            // reading (and the live partial) across that swap — only a fresh session clears it.
            const keepTranscript = restartInProgress;
            const confirmedHealth = get().health ?? health;
            set({
              ...(keepTranscript ? {} : { rows: [], interimText: '', lastSeq: 0, lastPhoneAt: 0 }),
              // Reflect the new session in health right away: the 10s poll must not be the
              // reason the status pill / status line claims "off" while we are listening.
              health: {
                ...confirmedHealth,
                session: {
                  active: true,
                  session_id: result.sessionId,
                  language: state.settings.language,
                  segment_count: 0,
                  warnings: result.warnings,
                },
              },
              sessionId: result.sessionId,
              sessionActive: true,
              sessionStartedAt: Date.now(),
              warnings: [
                ...get().warnings,
                ...result.warnings.map((code) => mapWarning(code, state.settings.locale)),
              ],
            });
            // Remember the user's intent so a bridge restart resumes this session automatically.
            desiredSession = true;
            resumeAttempts = 0;
            sessionMissingStreak = 0;
            if (leaseTimer !== null) clearInterval(leaseTimer);
            leaseTimer = setInterval(() => {
              void client.heartbeatOwner().then((alive) => {
                if (!alive) {
                  set({ lastError: 'Mất quyền điều khiển bridge — client khác đã chiếm lease.' });
                  void get().stop();
                }
              });
            }, 10_000);
            if (get().settings.overlayEnabled) await get().setOverlayVisible(true);
          } catch (error) {
            // 409 = the bridge already runs a session (started from the tray, another client,
            // or before a UI state loss). Adopt it instead of showing a dead-end error.
            if (error instanceof BridgeCallError && error.status === 409) {
              try {
                const health = await client.health();
                const running = health.session;
                if (running?.active === true) {
                  desiredSession = true;
                  set({
                    health,
                    connection: 'online',
                    lastError: '',
                    sessionActive: true,
                    sessionId: running.session_id ?? '',
                    sessionStartedAt: Date.now(),
                  });
                  return;
                }
              } catch {
                // fall through to the normal error path
              }
            }
            const message = error instanceof Error ? error.message : String(error);
            set({ lastError: message, connection: 'error' });
            // Retries are handled by the health poll's self-heal path (every 15s, no upper limit).
          } finally {
            set({ starting: false });
          }
        },

        stop: async () => {
          const state = get();
          const restarting = restartInProgress;
          // An explicit stop ends the intent: nothing may resurrect this session afterwards.
          desiredSession = false;
          resumeAttempts = 0;
          sessionMissingStreak = 0;
          // History is opt-in and intentionally tiny: long transcripts in localStorage were the
          // main source of UI lag on this machine.
          if (!restarting && state.settings.keepHistory && state.sessionId !== '' && state.rows.length > 0) {
            const record: SessionRecord = {
              id: state.sessionId,
              startedAt: Date.now() - (state.rows.at(-1)?.t1Ms ?? 0),
              endedAt: Date.now(),
              language: state.settings.language,
              family: state.settings.family,
              rows: state.rows.slice(-40),
            };
            set({ sessions: [record, ...state.sessions].slice(0, 3) });
          }
          if (leaseTimer !== null) clearInterval(leaseTimer);
          leaseTimer = null;
          try {
            await client.stopSession();
          } catch (error) {
            set({ lastError: error instanceof Error ? error.message : String(error) });
          }
          await client.releaseOwner();
          // A source-toggle restart is one continuous listening experience: do not let the
          // master switch flash to "off" for the few hundred ms between stop and start.
          if (!restarting) set({ sessionActive: false, sessionId: '', sessionStartedAt: 0 });
          if (!restarting) await get().setOverlayVisible(false);
        },

        selectFamily: async (family) => {
          try {
            const supported = await client.selectModel(family);
            const health = get().health;
            set({
              settings: { ...get().settings, family },
              health: health === null ? null : { ...health, family, supported_languages: supported },
              lastError: '',
            });
          } catch (error) {
            set({ lastError: error instanceof Error ? error.message : String(error) });
          }
        },

        handleEvent: (event) => {
          if (event.seq <= get().lastSeq) return;
          set({ lastSeq: Math.max(get().lastSeq, event.seq) });
          switch (event.kind) {
            case 'segment': {
              const state = get();
              if (event.origin === 'phone' || event.source === 'phone') {
                set({ lastPhoneAt: Date.now() });
              }
              const text = applyVocabulary(event.text, state.vocabulary);
              if (event.final !== true) {
                // Partial revisions of the same utterance are a UI concern only. Keep ONE live
                // string instead of writing every revision into the caption list / storage.
                set({ interimText: text });
                void emitSafe('duosub:caption', {
                  rows: [{ translatedText: text, sourceText: text, final: false }],
                  visible: state.overlayVisible,
                  showSource: state.settings.showSource,
                  fontSize: state.settings.fontSize,
                });
                break;
              }
              const rows = applySegment(state.rows, event, event.seq, () => text);
              set({ rows, interimText: '' });
              const changed = rows.find((row) => row.seq === event.seq);
              if (changed !== undefined) {
                if (state.settings.translationProvider !== 'none') pipeline?.schedule(changed);
                emitCaption();
              }
              break;
            }
            case 'session_started':
              // NEVER trust replayed session_started frames from the bridge's ring: they describe
              // OLD sessions and would make a stopped session look alive, disabling auto-recovery.
              // Only our own successful start() call sets sessionActive=true.
              break;
            case 'session_stopped': {
              // The old session's stop event is stale during a source-toggle restart: the new
              // session is already being started and must not be hidden by the old one's death.
              if (restartInProgress) break;
              const current = get().sessionId;
              // A source toggle restarts the session; the stop of the PREVIOUS one can arrive
              // after the new one started and used to clear the fresh session's state.
              if (current !== '' && event.session_id !== current) break;
              desiredSession = false;
              set({ sessionActive: false, sessionId: '' });
              // A stop that did not come from our own Stop button (another client, bridge error)
              // must not leave stale captions floating on screen.
              void get().setOverlayVisible(false);
              break;
            }
            case 'error':
              set({ lastError: event.message });
              break;
            case 'pcm_frame':
              // Cloud-live capture path is handled by the optional cloud STT stage, not by the
              // on-device caption list. Ignored here on purpose.
              break;
          }
        },

        setTranslation: (rowId, text, state) => {
          set({ rows: setTranslation(get().rows, rowId, text, state) });
          emitCaption();
        },

        openPermissionSettings: async () => {
          try {
            await client.openPermissionSettings();
          } catch (error) {
            set({ lastError: error instanceof Error ? error.message : String(error) });
          }
        },

        setOverlayVisible: async (visible) => {
          set({ overlayVisible: visible });
          await invokeSafe('show_overlay', { visible });
          void emitSafe('duosub:overlay-visibility', { visible });
        },

        toggleOverlay: async () => {
          await get().setOverlayVisible(!get().overlayVisible);
        },

        refreshPhoneUsb: async () => {
          if (!isTauri()) return;
          const device = (await invokeSafe<string | null>('phone_usb_device')) ?? null;
          const running = Boolean(await invokeSafe<boolean>('phone_audio_running'));
          // Unplugging starts a new cable session: a manual stop only lasts until then.
          if (device === null) phoneUsbSuppressedFor = null;
          phoneUsbIdleTicks = get().sessionActive ? 0 : phoneUsbIdleTicks + 1;
          set({ phoneUsbDevice: device, phoneUsbAudio: running });
          const action = phoneUsbAction({
            device,
            running,
            includePhone: get().settings.includePhone,
            // Short grace period: a source toggle restarts the session for a moment.
            sessionActive: get().sessionActive || phoneUsbIdleTicks < 2,
            busy: get().phoneUsbBusy,
            suppressedFor: phoneUsbSuppressedFor,
          });
          if (action === 'start') await startPhoneUsb();
          else if (action === 'stop') await stopPhoneUsb();
        },

        togglePhoneUsb: async () => {
          if (get().phoneUsbAudio) {
            phoneUsbSuppressedFor = get().phoneUsbDevice;
            await stopPhoneUsb();
          } else {
            await startPhoneUsb();
          }
        },

        refreshMicLevel: async () => {
          try {
            const { device, level, active } = await client.micLevel();
            set({ micDeviceName: device, micLevel: level, micActive: active });
          } catch {
            set({ micLevel: 0, micActive: false });
          }
        },

        loadMicDevices: async () => {
          try {
            set({ micDevices: await client.micDevices() });
          } catch {
            set({ micDevices: [] });
          }
        },


        addVocabulary: (entry) => {
          set({ vocabulary: [...get().vocabulary, { ...entry, id: id() }] });
        },

        updateVocabulary: (entryId, patch) => {
          set({ vocabulary: get().vocabulary.map((item) => (item.id === entryId ? { ...item, ...patch } : item)) });
        },

        deleteVocabulary: (entryId) => {
          set({ vocabulary: get().vocabulary.filter((item) => item.id !== entryId) });
        },

        clearSession: () => {
          pipeline?.cancelAll();
          desiredSession = false;
          set({ rows: [], interimText: '', sessionId: '', sessionActive: false, sessionStartedAt: 0 });
          void get().setOverlayVisible(false);
        },

        clearHistory: () => set({ sessions: [] }),

        copyTranscript: async () => {
          const text = get()
            .rows.map((row) => (row.translatedText !== '' ? row.translatedText : row.sourceText))
            .join('\n');
          if (text === '') return;
          const { writeTextToClipboard } = await import('../platform/tauri');
          await writeTextToClipboard(text);
        },

        checkForUpdates: async () => {
          const result = await invokeSafe<string | null>('check_updates');
          return result ?? 'Không thể kiểm tra cập nhật trong chế độ dev.';
        },
      };
    },
    {
      name: STREAM_KEY,
      storage: createJSONStorage(() => localStorage),
      // v2: Google Translate became the default, so an install that never
      // deliberately picked another provider moves over once.
      version: 2,
      migrate: (persisted, version) => {
        const saved = persisted as Partial<AppState> | undefined;
        if (version < 2 && saved?.settings?.translationProvider === 'none') {
          return {
            ...saved,
            settings: { ...saved.settings, translationProvider: 'google' },
          } as Partial<AppState> as never;
        }
        return persisted as never;
      },
      partialize: (state) => ({
        settings: state.settings,
        onboardingDone: state.onboardingDone,
        vocabulary: state.vocabulary,
        sessions: state.sessions,
      }),
      merge: (persisted, current) => {
        const saved = (persisted ?? {}) as Partial<AppState>;
        return {
          ...current,
          ...saved,
          settings: {
            ...BASE_SETTINGS,
            ...saved.settings,
            // Old persisted experiments must not silently change the caption engine or startup.
                      includeMicrophone: saved.settings?.includeMicrophone ?? false,
            // No API key persisted → never silently attempt a cloud translation.
            translationProvider: resolveTranslationProvider(
              saved.settings?.translationProvider ?? BASE_SETTINGS.translationProvider,
              saved.settings?.apiKeys,
            ),
            apiKeys: { ...DEFAULT_SETTINGS.apiKeys, ...saved.settings?.apiKeys },
            models: { ...DEFAULT_SETTINGS.models, ...saved.settings?.models },
          },
        };
      },
    },
  ),
);

/** Called once after rehydration so the pipeline sees the persisted translator/key. */
export function bootstrapApp(): void {
  useAppStore.getState().init();
}

/** Stops every background loop. Used in tests and when the webview is torn down. */
export function disposeApp(): void {
  if (healthTimer !== null) clearInterval(healthTimer);
  if (phoneUsbTimer !== null) clearInterval(phoneUsbTimer);
  phoneUsbTimer = null;
  unsubscribeStream?.();
  unsubscribeStream = null;
  if (leaseTimer !== null) clearInterval(leaseTimer);
  leaseTimer = null;
  pipeline?.cancelAll();
  void client.releaseOwner();
  healthTimer = null;
}
