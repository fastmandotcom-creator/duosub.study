// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { StatusPill } from './StatusPill';
import { useAppStore } from '../store/useAppStore';
import type { BridgeConnectionState } from '../bridge/BridgeClient';
import type { HealthResponse } from '@duosub/caption-contract';

const HEALTH: HealthResponse = {
  ok: true,
  version: '0.1.0',
  family: 'sense-voice',
  model_id: 'sense-voice',
  model_ready: true,
  sources: ['microphone', 'system'],
  supported_languages: ['auto', 'en'],
  system_audio: 'granted',
  apple_speech_available: true,
  latest_seq: 0,
  platform: 'macos',
  arch: 'aarch64',
  capture_backend: 'ScreenCaptureKit',
  system_audio_supported: true,
  session: null,
};

function setState(patch: {
  connection?: BridgeConnectionState;
  health?: HealthResponse | null;
  sessionActive?: boolean;
  starting?: boolean;
}) {
  useAppStore.setState({
    connection: patch.connection ?? 'offline',
    health: patch.health ?? null,
    sessionActive: patch.sessionActive ?? false,
    starting: patch.starting ?? false,
  });
}

afterEach(() => {
  cleanup();
  setState({});
});

describe('StatusPill', () => {
  it.each([
    ['offline', {}, 'Ngoại tuyến'],
    ['checking', { connection: 'checking' as BridgeConnectionState }, 'Đang kiểm tra…'],
    ['reconnecting', { connection: 'reconnecting' as BridgeConnectionState }, 'Đang kết nối lại…'],
    ['error', { connection: 'error' as BridgeConnectionState }, 'Lỗi'],
    ['online without a session', { connection: 'online' as BridgeConnectionState, health: HEALTH }, 'Sẵn sàng — bật phụ đề'],
    ['starting', { starting: true }, 'Đang khởi động…'],
    [
      'live',
      { connection: 'online' as BridgeConnectionState, health: { ...HEALTH, session: { active: true, session_id: 's1', language: 'en', segment_count: 2, warnings: [] } }, sessionActive: true },
      'Trực tiếp',
    ],
  ])('shows %s', (_label, patch, expected) => {
    setState(patch);
    render(<StatusPill />);
    expect(screen.getByText(expected)).toBeTruthy();
  });

  it('shows the active model only in the full form, not the compact one', () => {
    setState({ connection: 'online', health: HEALTH });
    const full = render(<StatusPill />);
    expect(full.container.textContent).toContain('sense-voice');
    full.unmount();

    const compact = render(<StatusPill compact />);
    expect(compact.container.textContent).not.toContain('sense-voice');
  });
});
