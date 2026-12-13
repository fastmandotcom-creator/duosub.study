import { useEffect, useState } from 'react';

import { invokeOrError, invokeSafe, isTauri } from '../platform/tauri';
import { useAppStore } from '../store/useAppStore';
import { PairingQr } from './PairingQr';

/**
 * Phone pairing content shared by the Live view popover and Settings: an opt-in LAN
 * toggle plus the QR that opens the bridge's `/pair` page (a plain camera can scan http).
 * Also hosts the USB audio route for apps that refuse MediaProjection capture.
 */
export function PairPhonePanel() {
  const settings = useAppStore((s) => s.settings);
  const setPairingLan = useAppStore((s) => s.setPairingLan);
  const [lanIp, setLanIp] = useState<string | null>(null);
  const [phoneAudio, setPhoneAudio] = useState(false);
  const [phoneAudioBusy, setPhoneAudioBusy] = useState(false);
  const [phoneAudioError, setPhoneAudioError] = useState('');
  const [usbDevice, setUsbDevice] = useState<string | null>(null);

  useEffect(() => {
    if (!isTauri()) return;
    const check = () =>
      void invokeSafe<string | null>('phone_usb_device').then((device) => setUsbDevice(device ?? null));
    check();
    const timer = setInterval(check, 3000);
    return () => clearInterval(timer);
  }, []);

  useEffect(() => {
    void invokeSafe<string | null>('lan_ip').then((ip) => setLanIp(ip));
  }, []);

  useEffect(() => {
    void invokeSafe<boolean>('phone_audio_running').then((running) => setPhoneAudio(Boolean(running)));
  }, []);

  // scrcpy can stop on its own (unplugged cable, adb died): reflect that instead of lying.
  useEffect(() => {
    if (!phoneAudio) return;
    const timer = setInterval(() => {
      void invokeSafe<boolean>('phone_audio_running').then((running) => {
        if (!running) setPhoneAudio(false);
      });
    }, 2000);
    return () => clearInterval(timer);
  }, [phoneAudio]);

  async function togglePhoneAudio() {
    setPhoneAudioBusy(true);
    setPhoneAudioError('');
    try {
      if (phoneAudio) {
        await invokeSafe('stop_phone_audio');
        setPhoneAudio(false);
        return;
      }
      if (!useAppStore.getState().sessionActive) {
        // The audio is captioned by the normal system-audio session.
        await useAppStore.getState().start();
      }
      const { value, error } = await invokeOrError<string>('start_phone_audio');
      if (value === 'started' || value === 'running') {
        setPhoneAudio(true);
      } else {
        setPhoneAudioError(error || 'Không bật được. Kiểm tra scrcpy, adb và USB debugging.');
      }
    } finally {
      setPhoneAudioBusy(false);
    }
  }

  const port = (() => {
    try {
      return new URL(settings.bridgeUrl).port || '4499';
    } catch {
      return '4499';
    }
  })();
  const bridgeUrl = lanIp !== null ? `http://${lanIp}:${port}` : '';
  // A plain camera can only open http(s): the QR points at the bridge's pairing page, which
  // then offers the `duosub://pair` button.
  const pairUrl = bridgeUrl !== '' ? `${bridgeUrl}/pair` : '';

  return (
    <div className="pair-phone-panel">
      <small className="muted">
        “Mic” ở thanh nguồn là micro của máy tính này. Âm thanh điện thoại (kể cả micro điện thoại)
        đi qua nguồn “Điện thoại”.
      </small>
      <label className="pair-toggle">
        <input
          type="checkbox"
          checked={settings.pairingLan}
          onChange={(e) => void setPairingLan(e.target.checked)}
        />
        <span>Cho phép điện thoại kết nối qua Wi-Fi</span>
      </label>
      <small className="muted">Bridge mở cổng LAN (0.0.0.0) — chỉ bật trên mạng tin cậy.</small>

      {settings.pairingLan && pairUrl !== '' && (
        <div className="pairing-box">
          <PairingQr text={pairUrl} size={168} />
          <code>{bridgeUrl}</code>
          <small className="muted">
            Quét QR bằng camera điện thoại → trang ghép nối → mở app DuoSub (hoặc dán địa chỉ vào
            ô Bridge URL trong app).
          </small>
        </div>
      )}
      {settings.pairingLan && pairUrl === '' && (
        <div className="alert info">Không tìm thấy địa chỉ LAN của máy này.</div>
      )}
      {!settings.pairingLan && (
        <p className="muted">
          Hoặc dùng cáp USB: chạy <code>adb reverse tcp:4499 tcp:4499</code> và đặt Bridge URL trên
          điện thoại là <code>http://127.0.0.1:4499</code>.
        </p>
      )}

      {isTauri() && (
        <div className="pair-usb-audio">
          <small className="muted">
            {usbDevice !== null
              ? `● Điện thoại: ${usbDevice} đã kết nối USB`
              : '○ Chưa thấy điện thoại qua USB (cắm cáp + bật USB debugging)'}
          </small>
          <button type="button" onClick={() => void togglePhoneAudio()} disabled={phoneAudioBusy}>
            {phoneAudio
              ? 'Dừng âm thanh điện thoại qua USB'
              : 'Lấy âm thanh điện thoại qua USB (adb)'}
          </button>
          <small className="muted">
            Dành cho app chặn ghi âm thanh (Brave, Chrome…): phát toàn bộ âm thanh điện thoại trên
            Mac qua adb + scrcpy. Loa điện thoại sẽ tắt trong lúc lấy. Cần USB debugging.
          </small>
          {!settings.includeSystem && (
            <small className="muted">
              Đường USB được Mac thu như âm thanh hệ thống — bật “Hệ thống” ở thanh nguồn để nghe được.
            </small>
          )}
          {phoneAudioError !== '' && <div className="alert info">{phoneAudioError}</div>}
        </div>
      )}
    </div>
  );
}
