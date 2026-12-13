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
  sources: ['system', 'phone'],
  supported_languages: ['auto', 'en', 'vi'],
  system_audio: 'granted',
  apple_speech_available: true,
  session: null,
};

function jsonResponse(body: unknown, status = 200): Response {
  return { ok: status < 400, status, statusText: '', text: async () => JSON.stringify(body) } as Response;
}

/**
 * A caption pushed by an external producer (the phone page / companion app) arrives on the
 * same `/events` stream as local ASR. `handleEvent` must treat it identically: no capture
 * session is required for it to become a CaptionRow.
 */
const phoneSegment = (patch: Partial<BridgeEvent> = {}): BridgeEvent =>
  ({
    seq: 42,
    ts: 1_700_000_000_000,
    kind: 'segment',
    session_id: 'phone',
    segment_id: 1_000_000,
    text: 'hello from the phone',
    final: true,
    source: 'phone',
    language: 'en-US',
    t0_ms: 0,
    t1_ms: 0,
    ...patch,
  }) as BridgeEvent;

describe('useAppStore external caption ingest', () => {
  beforeEach(() => {
    useAppStore.setState({ lastSeq: 0, rows: [], interimText: '', sessionActive: false, lastPhoneAt: 0 });
  });

  it('records when the phone producer last sent a caption', () => {
    useAppStore.getState().handleEvent(phoneSegment());
    expect(useAppStore.getState().lastPhoneAt).toBeGreaterThan(0);
  });

  it('turns a phone-sourced final segment into a caption row', () => {
    useAppStore.getState().handleEvent(phoneSegment());

    const row = useAppStore.getState().rows.at(-1);
    expect(row?.sourceText).toBe('hello from the phone');
    expect(row?.source).toBe('phone');
    expect(row?.sessionId).toBe('phone');
    expect(row?.final).toBe(true);
    expect(useAppStore.getState().lastSeq).toBe(42);
  });

  it('keeps partials in interimText and upserts one row on the final', () => {
    useAppStore.getState().handleEvent(phoneSegment({ seq: 1, final: false, text: 'hello' }));
    expect(useAppStore.getState().interimText).toBe('hello');
    expect(useAppStore.getState().rows).toHaveLength(0);

    useAppStore.getState().handleEvent(phoneSegment({ seq: 2, final: true }));
    const rows = useAppStore.getState().rows.filter((row) => row.id === 'phone:1000000');
    expect(rows).toHaveLength(1);
    expect(rows[0].sourceText).toBe('hello from the phone');
    expect(useAppStore.getState().interimText).toBe('');
  });

  it('ignores replayed events at or below the last seq', () => {
    useAppStore.getState().handleEvent(phoneSegment({ seq: 10 }));
    useAppStore.getState().handleEvent(phoneSegment({ seq: 10, text: 'duplicate' }));
    expect(useAppStore.getState().rows).toHaveLength(1);
    expect(useAppStore.getState().rows[0].sourceText).toBe('hello from the phone');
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
        language: 'auto',
        overlayEnabled: false,
        includeSystem: true,
        includePhone: true,
        includeMicrophone: false,
      },
      lastSeq: 0,
      rows: [],
      interimText: '',
      sessionActive: false,
      sessionId: '',
      lastPhoneAt: 0,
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
    useAppStore.getState().setSettings({ includePhone: false });
    await useAppStore.getState().start();
    expect(startBodies.at(-1)?.sources).toEqual(['system']);

    await useAppStore.getState().stop();
    useAppStore.getState().setSettings({ includeSystem: false, includePhone: true });
    await useAppStore.getState().start();
    expect(startBodies.at(-1)?.sources).toEqual(['phone']);
  });

  it('refuses to turn off the last audio source', () => {
    useAppStore.getState().setSettings({ includeSystem: false, includePhone: false, includeMicrophone: false });
    expect(useAppStore.getState().settings.includeSystem).toBe(true);
    expect(useAppStore.getState().lastError).toBe('Cần ít nhất một nguồn âm thanh.');
  });

  it('treats choosing the Mic as "only my microphone"', () => {
    useAppStore.getState().setSettings({ includeSystem: true, includePhone: true, includeMicrophone: false });
    useAppStore.getState().toggleMicrophone();
    let s = useAppStore.getState().settings;
    expect([s.includeSystem, s.includePhone, s.includeMicrophone]).toEqual([false, false, true]);

    // Turning it off again must never leave zero sources: the Mac audio comes back.
    useAppStore.getState().toggleMicrophone();
    s = useAppStore.getState().settings;
    expect([s.includeSystem, s.includePhone, s.includeMicrophone]).toEqual([true, false, false]);
  });

  it('never mixes the Mic with the Mac or phone sources', () => {
    // Mic on, then pick another source: the Mic gives way.
    useAppStore.getState().setSettings({ includeSystem: false, includePhone: false, includeMicrophone: true });
    useAppStore.getState().setSettings({ includeSystem: true });
    let s = useAppStore.getState().settings;
    expect([s.includeSystem, s.includePhone, s.includeMicrophone]).toEqual([true, false, false]);

    // Another source on, then pick the Mic: the others give way.
    useAppStore.getState().setSettings({ includePhone: true });
    useAppStore.getState().setSettings({ includeMicrophone: true });
    s = useAppStore.getState().settings;
    expect([s.includeSystem, s.includePhone, s.includeMicrophone]).toEqual([false, false, true]);
  });

  it('restarts a running session when a source is toggled', async () => {
    await useAppStore.getState().start();
    expect(startCalls).toBe(1);

    useAppStore.getState().setSettings({ includePhone: false });
    await vi.waitFor(() => expect(startCalls).toBe(2));
    expect(startBodies.at(-1)?.sources).toEqual(['system']);
  });
});
