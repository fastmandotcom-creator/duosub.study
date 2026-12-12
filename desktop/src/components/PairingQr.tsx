import { useMemo, type ReactElement } from 'react';

import { qrMatrix } from './qr';

/** Renders a QR code as crisp SVG (one unit per module, scaled by the caller). */
export function PairingQr({ text, size = 200 }: { text: string; size?: number }) {
  const matrix = useMemo(() => qrMatrix(text), [text]);
  const modules: ReactElement[] = [];
  for (let row = 0; row < matrix.size; row += 1) {
    for (let col = 0; col < matrix.size; col += 1) {
      if (matrix.dark(row, col)) {
        modules.push(<rect key={`${row}-${col}`} x={col} y={row} width={1} height={1} />);
      }
    }
  }
  return (
    <svg
      className="pairing-qr"
      width={size}
      height={size}
      viewBox={`0 0 ${matrix.size} ${matrix.size}`}
      role="img"
      aria-label={text}
      shapeRendering="crispEdges"
    >
      <rect width={matrix.size} height={matrix.size} fill="#fff" />
      <g fill="#080a0f">{modules}</g>
    </svg>
  );
}
