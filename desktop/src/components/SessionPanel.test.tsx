// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { SessionPanel } from './SessionPanel';
import { useAppStore } from '../store/useAppStore';
import type { HealthResponse } from '@duosub/caption-contract';

const HEALTH: HealthResponse = {
  ok: true,
  version: '0.1.0',
  family: 'apple-speech',
  model_id: 'apple-speech',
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

afterEach(() => {
  // No vitest globals here, so @testing-library cannot install its automatic cleanup.
  cleanup();
  useAppStore.setState({ health: null, connection: 'offline', sessionActive: false, starting: false });
});

describe('SessionPanel bridge-down state', () => {
  it('disables the switch and explains that the bridge is not answering', () => {
    useAppStore.setState({ health: null, connection: 'reconnecting', sessionActive: false, starting: false });
    render(<SessionPanel />);

    const button = screen.getByRole('button', { name: /Bật phụ đề/ });
    // A click could only reproduce the same failure: the recovery path lives in the alert.
    expect(button.matches(':disabled')).toBe(true);
    expect(button.getAttribute('title')).toBe('Cài bridge một lần; sau đó ứng dụng sẽ tự khởi động nó.');
    expect(screen.getByText('DuoSub Bridge chưa chạy')).toBeTruthy();
  });

  it('enables the switch once the bridge answers', () => {
    useAppStore.setState({ health: HEALTH, connection: 'online', sessionActive: false, starting: false });
    render(<SessionPanel />);

    expect(screen.getByRole('button', { name: /Bật phụ đề/ }).matches(':disabled')).toBe(false);
  });
});
