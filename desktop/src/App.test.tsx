// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// bootstrapApp starts the health poll and the SSE stream: not what this test is about.
vi.mock('./store/useAppStore', async (importOriginal) => {
  const mod = await importOriginal<typeof import('./store/useAppStore')>();
  return { ...mod, bootstrapApp: vi.fn() };
});

import App from './App';
import { useAppStore } from './store/useAppStore';

const INITIAL_SETTINGS = useAppStore.getState().settings;

beforeEach(() => {
  useAppStore.setState({ onboardingDone: false, view: 'live', settings: INITIAL_SETTINGS });
});

afterEach(() => {
  // No vitest globals here, so @testing-library cannot install its automatic cleanup.
  cleanup();
  useAppStore.setState({ onboardingDone: false, view: 'live', settings: INITIAL_SETTINGS });
});

describe('App onboarding', () => {
  it('walks the three steps and enters the app', () => {
    render(<App />);
    expect(screen.getByRole('heading', { level: 1, name: 'Chào mừng đến DuoSub' })).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Tiếp' }));
    expect(screen.getByText('Cấp một quyền macOS để bridge nghe được âm thanh hệ thống.')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Tiếp' }));
    expect(screen.getByText('Xong. Bật phụ đề từ thanh menu hoặc ⌥⇧C.')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Bắt đầu dùng DuoSub' }));
    // Onboarding is done: the compact shell with every tab is what the user lands on.
    const tabs = within(screen.getByRole('navigation'));
    for (const tab of ['Trực tiếp', 'Lịch sử', 'Cài đặt', 'Chẩn đoán']) {
      expect(tabs.getByRole('button', { name: tab })).toBeTruthy();
    }
  });

  it('renders the onboarding in English when the interface language is English', () => {
    useAppStore.setState({ settings: { ...INITIAL_SETTINGS, locale: 'en' } });
    render(<App />);

    expect(screen.getByRole('heading', { level: 1, name: 'Welcome to DuoSub' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Continue' })).toBeTruthy();
  });
});
