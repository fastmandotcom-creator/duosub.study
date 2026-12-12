import { useEffect, useState } from 'react';

import { invokeSafe } from '../platform/tauri';
import { useAppStore } from '../store/useAppStore';
import { PairingQr } from './PairingQr';

/**
 * Phone pairing content shared by the Live view popover and Settings: an opt-in LAN
 * toggle plus the QR the phone's camera turns into a `duosub://pair` deep link.
 */
export function PairPhonePanel() {
  const settings = useAppStore((s) => s.settings);
  const setPairingLan = useAppStore((s) => s.setPairingLan);
  const [lanIp, setLanIp] = useState<string | null>(null);

  useEffect(() => {
    void invokeSafe<string | null>('lan_ip').then((ip) => setLanIp(ip));
  }, []);

  const port = (() => {
    try {
      return new URL(settings.bridgeUrl).port || '4499';
    } catch {
      return '4499';
    }
  })();
  const pairUrl =
    lanIp !== null ? `duosub://pair?url=${encodeURIComponent(`http://${lanIp}:${port}`)}` : '';

  return (
    <div className="pair-phone-panel">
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
          <code>{pairUrl}</code>
          <small className="muted">Quét QR bằng camera điện thoại → app DuoSub tự điền địa chỉ.</small>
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
    </div>
  );
}
