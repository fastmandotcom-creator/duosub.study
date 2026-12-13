/** What the phone-USB reconciler should do on this tick. */
export type PhoneUsbAction = 'start' | 'stop' | 'none';

export interface PhoneUsbInputs {
  /** Serial of the USB phone, or null when no usable device is attached. */
  device: string | null;
  /** scrcpy is currently forwarding the phone's audio. */
  running: boolean;
  /** The user wants phone audio at all ("Điện thoại" is on). */
  includePhone: boolean;
  /** Captions are running, so the forwarded audio is actually being heard. */
  sessionActive: boolean;
  /** A start/stop call is already in flight. */
  busy: boolean;
  /** Device for which the user pressed "stop": never auto-start it again until replugged. */
  suppressedFor: string | null;
}

/**
 * USB phone audio is a convenience, never a trap:
 * - it starts by itself when a phone is plugged in while the user wants phone audio and
 *   captions are running (zero taps on either device);
 * - it stops as soon as phone audio is no longer wanted or captions stop, so the phone's
 *   speaker is never left muted behind the user's back;
 * - a manual stop wins until the cable is replugged.
 */
export function phoneUsbAction(inputs: PhoneUsbInputs): PhoneUsbAction {
  if (inputs.busy) return 'none';
  if (!inputs.includePhone || !inputs.sessionActive) return inputs.running ? 'stop' : 'none';
  if (inputs.device !== null && !inputs.running && inputs.suppressedFor !== inputs.device) {
    return 'start';
  }
  return 'none';
}
