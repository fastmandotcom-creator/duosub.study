import { describe, expect, it } from 'vitest';

import { qrMatrix, qrSvg } from './qr';

const PAIR_URL = 'duosub://pair?url=http%3A%2F%2F192.168.1.20%3A4499';

describe('pairing QR', () => {
  it('encodes a scannable matrix with finder patterns in the corners', () => {
    const m = qrMatrix(PAIR_URL);
    expect(m.size).toBeGreaterThanOrEqual(21);
    expect(m.size % 4).toBe(1); // valid QR sizes are 21, 25, 29, ...
    for (const [row, col] of [
      [0, 0],
      [0, m.size - 7],
      [m.size - 7, 0],
    ]) {
      // Finder pattern: 7x7 dark ring, light inner ring, 3x3 dark core.
      expect(m.dark(row, col)).toBe(true);
      expect(m.dark(row + 1, col + 1)).toBe(false);
      expect(m.dark(row + 3, col + 3)).toBe(true);
    }
  });

  it('is deterministic and payload-dependent', () => {
    const a = qrMatrix(PAIR_URL);
    const b = qrMatrix(PAIR_URL);
    const c = qrMatrix('duosub://pair?url=http%3A%2F%2F10.0.0.2%3A4499');
    expect(a.size).toBe(b.size);
    let same = true;
    for (let r = 0; r < a.size && same; r += 1) {
      for (let c2 = 0; c2 < a.size && same; c2 += 1) {
        same = a.dark(r, c2) === b.dark(r, c2);
      }
    }
    expect(same).toBe(true);
    let differs = false;
    for (let r = 0; r < a.size && !differs; r += 1) {
      for (let c2 = 0; c2 < a.size && !differs; c2 += 1) {
        differs = a.dark(r, c2) !== c.dark(r, c2);
      }
    }
    expect(differs).toBe(true);
  });

  it('grows the version for a longer payload', () => {
    expect(qrMatrix('x'.repeat(300)).size).toBeGreaterThan(qrMatrix('x').size);
  });

  it('renders a standalone SVG with one rect per dark module', () => {
    const svg = qrSvg(PAIR_URL);
    const m = qrMatrix(PAIR_URL);
    let dark = 0;
    for (let r = 0; r < m.size; r += 1) {
      for (let c = 0; c < m.size; c += 1) {
        if (m.dark(r, c)) dark += 1;
      }
    }
    expect(svg.startsWith('<svg')).toBe(true);
    expect(svg.match(/<rect /g)).toHaveLength(dark + 1); // modules + the white background
  });
});
