import { describe, expect, it } from 'vitest';

import { phoneUsbAction, type PhoneUsbInputs } from './usbAudio';

const inputs = (patch: Partial<PhoneUsbInputs> = {}): PhoneUsbInputs => ({
  device: 'Nokia_C32',
  running: false,
  includePhone: true,
  sessionActive: true,
  busy: false,
  suppressedFor: null,
  ...patch,
});

describe('phoneUsbAction', () => {
  it('starts when a phone is plugged in and phone audio is wanted', () => {
    expect(phoneUsbAction(inputs())).toBe('start');
  });

  it('does nothing while scrcpy is already running', () => {
    expect(phoneUsbAction(inputs({ running: true }))).toBe('none');
  });

  it('never starts without a device', () => {
    expect(phoneUsbAction(inputs({ device: null }))).toBe('none');
  });

  it('stops the phone audio when the phone source is turned off', () => {
    expect(phoneUsbAction(inputs({ includePhone: false, running: true }))).toBe('stop');
    expect(phoneUsbAction(inputs({ includePhone: false, running: false }))).toBe('none');
  });

  it('stops the phone audio when captions stop', () => {
    expect(phoneUsbAction(inputs({ sessionActive: false, running: true }))).toBe('stop');
  });

  it('respects a manual stop until the cable is replugged', () => {
    expect(phoneUsbAction(inputs({ suppressedFor: 'Nokia_C32' }))).toBe('none');
    expect(phoneUsbAction(inputs({ suppressedFor: 'Other_Phone' }))).toBe('start');
  });

  it('waits while a start/stop is already in flight', () => {
    expect(phoneUsbAction(inputs({ busy: true }))).toBe('none');
  });
});
