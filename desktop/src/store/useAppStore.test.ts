import type { BridgeEvent } from '@duosub/caption-contract';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { useAppStore } from './useAppStore';

/** Minimal EventSource stand-in: tests drive events by hand. */
class FakeEventSource {
  static instances: FakeEventSource[] = [];
  onopen: (() => void) | null = null;
  onerror: (() => void) | null = null;
  closed = false;
  private readonly listeners = new Map<string, Array<(event: MessageEvent<string>) => void>>();

  constructor(readonly url: string) {
    FakeEventSource.instances.push(this);
  }

  addEventListener(name: string, handler: (event: MessageEvent<string>) => void): void {
    this.listeners.set(name, [...(this.listeners.get(name) ?? []), handler]);
  }

  emit(name: string, data: string): void {
    for (const handler of this.listeners.get(name) ?? []) handler({ data } as MessageEvent<string>);
  }

  close(): void {
    this.closed = true;
  }
}

const HEALTH = {
  ok: true,
  version: '0.5',
  family: 'apple-speech',
  model_id: 'apple-speech',
  model_ready: true,
  sources: ['system', 'microphone'],
  supported_languages: ['auto', 'en', 'vi'],
  system_audio: 'granted',
  apple_speech_available: true,
  session: null,
};

function jsonResponse(body: unknown, status = 200): Response {
  return { ok: status < 400, status, statusText: '', text: async () => JSON.stringify(body) } as Response;
}

/**
 * A caption pushed by an external producer (the bridge's web producer page, another client)
 * arrives on the same `/events` stream as local ASR. `handleEvent` must treat it identically:
 * no capture session is required for it to become a CaptionRow.
 */
const externalSegment = (patch: Partial<BridgeEvent> = {}): BridgeEvent =>
  ({
    seq: 42,
    ts: 1_700_000_000_000,
    kind: 'segment',
    session_id: 'external',
    segment_id: 1_000_000,
    text: 'hello from the extension',
    final: true,
    source: 'extension',
    language: 'en-US',
    t0_ms: 0,
    t1_ms: 0,
    ...patch,
  }) as BridgeEvent;

describe('useAppStore external caption ingest', () => {
  beforeEach(() => {
    useAppStore.setState({ lastSeq: 0, rows: [], interimText: '', sessionActive: false });
  });

  it('turns an externally produced final segment into a caption row', () => {
    useAppStore.getState().handleEvent(externalSegment());

    const row = useAppStore.getState().rows.at(-1);
    expect(row?.sourceText).toBe('hello from the extension');
    expect(row?.source).toBe('extension');
    expect(row?.sessionId).toBe('external');
    expect(row?.final).toBe(true);
    expect(useAppStore.getState().lastSeq).toBe(42);
  });

  it('keeps partials in interimText and upserts one row on the final', () => {
    useAppStore.getState().handleEvent(externalSegment({ seq: 1, final: false, text: 'hello' }));
    expect(useAppStore.getState().interimText).toBe('hello');
    expect(useAppStore.getState().rows).toHaveLength(0);

    useAppStore.getState().handleEvent(externalSegment({ seq: 2, final: true }));
    const rows = useAppStore.getState().rows.filter((row) => row.id === 'external:1000000');
    expect(rows).toHaveLength(1);
    expect(rows[0].sourceText).toBe('hello from the extension');
    expect(useAppStore.getState().interimText).toBe('');
  });

  it('ignores replayed events at or below the last seq', () => {
    useAppStore.getState().handleEvent(externalSegment({ seq: 10 }));
    useAppStore.getState().handleEvent(externalSegment({ seq: 10, text: 'duplicate' }));
    expect(useAppStore.getState().rows).toHaveLength(1);
    expect(useAppStore.getState().rows[0].sourceText).toBe('hello from the extension');
  });
});

/**
 * Toggling Wi-Fi restarts the bridge, which drops the session. The desktop must resume it by
 * itself: an end user should never have to press Stop then Start after the connection changes.
 */
describe('useAppStore session recovery after a bridge restart', () => {
  let startCalls = 0;
  let startBodies: Array<{ sources?: string[] }> = [];

  beforeEach(() => {
    FakeEventSource.instances = [];
    startCalls = 0;
    startBodies = [];
    vi.stubGlobal('EventSource', FakeEventSource);
    vi.stubGlobal(
      'fetch',
      vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
        const path = new URL(String(input)).pathname;
        if (path === '/health') return Promise.resolve(jsonResponse(HEALTH));
        if (path === '/sessions/start') {
          startCalls += 1;
          startBodies.push(init?.body ? JSON.parse(String(init.body)) : {});
          return Promise.resolve(
            jsonResponse({ started: true, sessionId: `session-${startCalls}`, warnings: [] }),
          );
        }
        if (path === '/models/select') {
          return Promise.resolve(
            jsonResponse({
              selected: true,
              family: 'whisper-medium',
              model_id: 'whisper-medium',
              supported_languages: HEALTH.supported_languages,
            }),
          );
        }
        return Promise.resolve(jsonResponse({ ok: true }));
      }),
    );
    useAppStore.setState({
      settings: {
        ...useAppStore.getState().settings,
        bridgeUrl: 'http://127.0.0.1:4499',
        bridgeToken: '',
        language: 'en',
        overlayEnabled: false,
        includeSystem: true,
        includeMicrophone: false,
      },
      lastSeq: 0,
      rows: [],
      interimText: '',
      sessionActive: false,
      sessionId: '',
    });
    // Opening a stream is what creates the EventSource the test drives.
    useAppStore.getState().setSettings({ bridgeUrl: 'http://127.0.0.1:4499' });
  });

  afterEach(async () => {
    await useAppStore.getState().stop();
    vi.unstubAllGlobals();
  });

  it('starts a new session when the bridge seq ring resets under a running session', async () => {
    await useAppStore.getState().start();
    expect(startCalls).toBe(1);
    expect(useAppStore.getState().sessionActive).toBe(true);

    const source = FakeEventSource.instances.at(-1);
    expect(source).toBeDefined();
    // Seen seq 5, then a fresh bridge process sends seq 1: the ring restarted.
    source!.emit('error', '{"seq":5,"ts":1,"kind":"error","message":"m"}');
    source!.emit('error', '{"seq":1,"ts":1,"kind":"error","message":"m"}');

    await vi.waitFor(() => expect(startCalls).toBe(2));
    expect(useAppStore.getState().sessionActive).toBe(true);
  });

  it('does not resurrect a session the user stopped', async () => {
    await useAppStore.getState().start();
    await useAppStore.getState().stop();

    const source = FakeEventSource.instances.at(-1);
    source!.emit('error', '{"seq":5,"ts":1,"kind":"error","message":"m"}');
    source!.emit('error', '{"seq":1,"ts":1,"kind":"error","message":"m"}');

    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(startCalls).toBe(1);
    expect(useAppStore.getState().sessionActive).toBe(false);
  });

  it('asks the bridge only for the sources the user selected', async () => {
    await useAppStore.getState().start();
    expect(startBodies.at(-1)?.sources).toEqual(['system']);

    await useAppStore.getState().stop();
    useAppStore.getState().setSettings({ includeSystem: false, includeMicrophone: true });
    await useAppStore.getState().start();
    expect(startBodies.at(-1)?.sources).toEqual(['microphone']);
  });

  it('turning off the last source stops listening instead of forcing another source on', async () => {
    await useAppStore.getState().start();
    expect(useAppStore.getState().sessionActive).toBe(true);

    useAppStore.getState().setSettings({ includeSystem: false, includeMicrophone: false });
    const settings = useAppStore.getState().settings;
    expect(settings.includeSystem).toBe(false);
    expect(settings.includeMicrophone).toBe(false);
    expect(useAppStore.getState().lastError).toBe('');
    await vi.waitFor(() => expect(useAppStore.getState().sessionActive).toBe(false));
    expect(startCalls).toBe(1);
  });

  it('never opens a session with zero sources', async () => {
    useAppStore.getState().setSettings({ includeSystem: false });
    // Let the bridgeUrl refresh kicked off in beforeEach settle first — a successful health
    // poll clears lastError, and that race is not what this test is about.
    await new Promise((resolve) => setTimeout(resolve, 20));
    await useAppStore.getState().start();
    expect(startCalls).toBe(0);
    expect(useAppStore.getState().lastError).toBe('Chọn ít nhất một nguồn âm thanh trước.');
    expect(useAppStore.getState().sessionActive).toBe(false);
  });

  it('sends exactly the signals selected in the matrix', async () => {
    useAppStore.getState().setSettings({ includeSystem: true, includeMicrophone: true });
    await useAppStore.getState().start();
    expect(startBodies.at(-1)?.sources).toEqual(['system', 'microphone']);
  });

  it('starts listening when a source is picked while idle', async () => {
    useAppStore.getState().setSettings({ includeMicrophone: true });
    await vi.waitFor(() => expect(startCalls).toBe(1));
    expect(startBodies.at(-1)?.sources).toContain('microphone');
  });

  it('restarts a running session when a source is toggled', async () => {
    await useAppStore.getState().start();
    expect(startCalls).toBe(1);

    useAppStore.getState().setSettings({ includeMicrophone: true });
    await vi.waitFor(() => expect(startCalls).toBe(2));
    expect(startBodies.at(-1)?.sources).toEqual(['system', 'microphone']);
  });

  it('restarts a running session when the ASR model changes, so the new model applies', async () => {
    await useAppStore.getState().start();
    expect(startCalls).toBe(1);

    await useAppStore.getState().selectFamily('sense-voice');

    // The bridge builds its engine at session start: without the restart the old family keeps
    // running (observed: SenseVoice selected but no speaker labels until a manual stop/start).
    expect(startCalls).toBe(2);
    expect(useAppStore.getState().sessionActive).toBe(true);
    expect(useAppStore.getState().settings.family).toBe('sense-voice');
  });

  it('does not start a session just because the model changed while idle', async () => {
    await useAppStore.getState().selectFamily('sense-voice');
    expect(startCalls).toBe(0);
  });

  it('resets an unsupported spoken language on a model change, with a visible notice', async () => {
    // The bridge reports ['auto','en','vi'] for the selected family in this harness: `ja`
    // cannot be transcribed, so keeping it would be an impossible pair.
    useAppStore.setState({ warnings: [] });
    useAppStore.getState().setSettings({ language: 'ja' });
    await useAppStore.getState().selectFamily('sense-voice');

    expect(useAppStore.getState().settings.language).toBe('auto');
    expect(useAppStore.getState().warnings.join(' ')).toContain('Tự nhận diện');
  });

  it('keeps the spoken language when the new model supports it', async () => {
    useAppStore.setState({ warnings: [] });
    useAppStore.getState().setSettings({ language: 'en' });
    await useAppStore.getState().selectFamily('sense-voice');

    expect(useAppStore.getState().settings.language).toBe('en');
    expect(useAppStore.getState().warnings).toEqual([]);
  });

  it('keeps the reset notice visible when the model switch restarts a running session', async () => {
    useAppStore.setState({ warnings: [] });
    await useAppStore.getState().start();
    expect(useAppStore.getState().sessionActive).toBe(true);

    useAppStore.getState().setSettings({ language: 'ja' });
    await useAppStore.getState().selectFamily('sense-voice');

    // start() clears warnings during the restart: the notice must be published AFTER it.
    expect(useAppStore.getState().settings.language).toBe('auto');
    expect(useAppStore.getState().warnings.join(' ')).toContain('Tự nhận diện');
  });

  it('keeps the transcript and clock through a source-toggle restart', async () => {
    await useAppStore.getState().start();
    useAppStore.getState().handleEvent(externalSegment({ seq: 1, final: true, text: 'first line' }));
    expect(useAppStore.getState().rows).toHaveLength(1);
    expect(useAppStore.getState().sessionStartedAt).toBeGreaterThan(0);

    useAppStore.getState().setSettings({ includeMicrophone: true });
    await vi.waitFor(() => expect(startCalls).toBe(2));
    const state = useAppStore.getState();
    expect(state.rows.at(-1)?.sourceText).toBe('first line');
    expect(state.sessionActive).toBe(true);
    expect(state.sessionStartedAt).toBeGreaterThan(0);
  });

  it('ignores a stop event from the previous session after a restart', () => {
    useAppStore.setState({ sessionActive: true, sessionId: 'new-session', lastSeq: 0 });
    const stopped = (seq: number, sessionId: string) =>
      ({ seq, ts: 1, kind: 'session_stopped', session_id: sessionId, segment_count: 2 }) as BridgeEvent;
    useAppStore.getState().handleEvent(stopped(1, 'old-session'));
    expect(useAppStore.getState().sessionActive).toBe(true);
    useAppStore.getState().handleEvent(stopped(2, 'new-session'));
    expect(useAppStore.getState().sessionActive).toBe(false);
  });

  it('adopts a session that already runs on the bridge instead of erroring (409)', async () => {
    const running = {
      ...HEALTH,
      session: { active: true, session_id: 'adopted-session', language: 'en', segment_count: 3, warnings: [] },
    };
    vi.stubGlobal(
      'fetch',
      vi.fn((input: RequestInfo | URL) => {
        const path = new URL(String(input)).pathname;
        if (path === '/health') return Promise.resolve(jsonResponse(running));
        if (path === '/sessions/start') {
          return Promise.resolve(jsonResponse({ error: 'a session is already running or starting' }, 409));
        }
        if (path === '/models/select') {
          return Promise.resolve(
            jsonResponse({
              selected: true,
              family: 'whisper-medium',
              model_id: 'whisper-medium',
              supported_languages: HEALTH.supported_languages,
            }),
          );
        }
        return Promise.resolve(jsonResponse({ ok: true }));
      }),
    );

    await useAppStore.getState().start();
    const state = useAppStore.getState();
    expect(state.lastError).toBe('');
    expect(state.sessionActive).toBe(true);
    expect(state.sessionId).toBe('adopted-session');
  });
});
