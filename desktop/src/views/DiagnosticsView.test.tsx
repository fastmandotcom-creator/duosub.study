// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { DiagnosticsView } from './DiagnosticsView';
import { useAppStore } from '../store/useAppStore';
import type { HealthResponse } from '@duosub/caption-contract';

const HEALTH: HealthResponse = {
  ok: true,
  version: '0.1.0',
  family: 'sense-voice',
  model_id: 'sense-voice',
  model_ready: true,
  sources: ['microphone', 'system'],
  supported_languages: ['auto', 'en', 'vi'],
  system_audio: 'granted',
  apple_speech_available: true,
  diarization: true,
  vad: 'silero',
  latest_seq: 0,
  platform: 'macos',
  arch: 'aarch64',
  capture_backend: 'ScreenCaptureKit',
  system_audio_supported: true,
  session: null,
};

afterEach(() => {
  cleanup();
  useAppStore.setState({ health: null, connection: 'offline', lastError: '' });
});

describe('DiagnosticsView', () => {
  it('renders a ready-to-copy report of the current state', () => {
    useAppStore.setState({ health: null, connection: 'offline', lastError: '' });
    render(<DiagnosticsView />);

    expect(screen.getByRole('heading', { level: 1, name: 'Chẩn đoán' })).toBeTruthy();
    const report = (screen.getByRole('textbox') as HTMLTextAreaElement).value;
    expect(report).toContain('DuoSub Desktop — diagnostics');
    expect(report).toContain('http://127.0.0.1:4499');
    expect(report).toContain('connection               offline');
    expect(screen.getByRole('button', { name: 'Sao chép báo cáo' })).toBeTruthy();
  });

  it('reflects the live health of the bridge', () => {
    useAppStore.setState({ health: HEALTH, connection: 'online', lastError: '' });
    render(<DiagnosticsView />);

    const report = (screen.getByRole('textbox') as HTMLTextAreaElement).value;
    expect(report).toContain('family                   sense-voice');
    expect(report).toContain('vad                      silero');
    expect(report).toContain('diarization              true');
  });
});
