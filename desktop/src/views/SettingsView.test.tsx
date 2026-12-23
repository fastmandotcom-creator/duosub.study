// @vitest-environment jsdom
import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { SettingsView } from './SettingsView';
import { useAppStore } from '../store/useAppStore';

const INITIAL_SETTINGS = useAppStore.getState().settings;

afterEach(() => {
  cleanup();
  useAppStore.setState({ settings: INITIAL_SETTINGS });
});

describe('SettingsView', () => {
  it('renders every section of the settings surface', () => {
    render(<SettingsView />);

    expect(screen.getByRole('heading', { level: 1, name: 'Cài đặt' })).toBeTruthy();
    for (const section of ['Nguồn phụ đề', 'Dịch thuật', 'Đầu ra & phím tắt', 'Từ vựng tuỳ chỉnh']) {
      expect(screen.getByRole('heading', { level: 2, name: section })).toBeTruthy();
    }
    // The toggles keep their labels even without a bridge.
    expect(screen.getByText('Hiện câu gốc')).toBeTruthy();
    expect(screen.getByText('Phím tắt toàn cục')).toBeTruthy();
  });

  it('follows an interface-language change', () => {
    render(<SettingsView />);
    expect(screen.getByRole('heading', { level: 1, name: 'Cài đặt' })).toBeTruthy();

    act(() => {
      useAppStore.setState({ settings: { ...useAppStore.getState().settings, locale: 'en' } });
    });

    expect(screen.getByRole('heading', { level: 1, name: 'Settings' })).toBeTruthy();
    expect(screen.getByText('Output & hotkeys')).toBeTruthy();
  });
});
