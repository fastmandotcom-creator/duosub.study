// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { SourceMatrix } from './SourceMatrix';
import { useAppStore } from '../store/useAppStore';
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
  diarization: true,
  vad: 'silero',
  latest_seq: 0,
  platform: 'macos',
  arch: 'aarch64',
  capture_backend: 'ScreenCaptureKit',
  system_audio_supported: true,
  session: null,
};

const INITIAL_SETTINGS = useAppStore.getState().settings;

afterEach(() => {
  cleanup();
  useAppStore.setState({
    settings: INITIAL_SETTINGS,
    health: null,
    sessionActive: false,
    micActive: false,
    micLevel: 0,
  });
});

describe('SourceMatrix', () => {
  it('renders the computer sources with their pressed state', () => {
    useAppStore.setState({
      settings: { ...INITIAL_SETTINGS, includeSystem: true, includeMicrophone: false, locale: 'vi' },
    });
    render(<SourceMatrix />);

    expect(screen.getByRole('region', { name: 'Nguồn' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Âm thanh' }).getAttribute('aria-pressed')).toBe('true');
    expect(screen.getByRole('button', { name: 'Micro' }).getAttribute('aria-pressed')).toBe('false');
  });

  it('shows the mic meter only when the microphone source is on', () => {
    const { container } = render(<SourceMatrix />);
    expect(container.querySelector('.mic-meter')).toBeNull();

    cleanup();
    useAppStore.setState({
      settings: { ...INITIAL_SETTINGS, includeMicrophone: true, locale: 'vi' },
      sessionActive: true,
      micActive: true,
      micLevel: 0.4,
    });
    const view = render(<SourceMatrix />);
    const meter = view.container.querySelector('.mic-meter') as HTMLElement;
    expect(meter.className).toContain('active');
    expect(meter.textContent).toContain('đang thu');
  });

  it('reports the speaker-label capability from health, and nothing when unknown', () => {
    useAppStore.setState({ settings: { ...INITIAL_SETTINGS, locale: 'vi' }, health: HEALTH });
    const first = render(<SourceMatrix />);
    expect(screen.getByText(/Có nhãn người nói/)).toBeTruthy();
    first.unmount();

    useAppStore.setState({ health: { ...HEALTH, diarization: false } });
    const second = render(<SourceMatrix />);
    expect(screen.getByText(/không có nhãn người nói/)).toBeTruthy();
    second.unmount();

    // An older bridge omits the field: promise nothing.
    useAppStore.setState({ health: { ...HEALTH, diarization: undefined } });
    const third = render(<SourceMatrix />);
    expect(third.container.querySelector('.source-capability')).toBeNull();
  });
});
