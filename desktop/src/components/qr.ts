import qrcode from 'qrcode-generator';

export interface QrMatrix {
  size: number;
  dark: (row: number, col: number) => boolean;
}

/** Byte-mode QR with error correction M; the version is auto-detected from the payload. */
export function qrMatrix(text: string): QrMatrix {
  const qr = qrcode(0, 'M') as unknown as {
    addData(data: string): void;
    make(): void;
    getModuleCount(): number;
    isDark(row: number, col: number): boolean;
  };
  qr.addData(text);
  qr.make();
  const size = qr.getModuleCount();
  return { size, dark: (row, col) => qr.isDark(row, col) };
}

/** The QR as a standalone SVG string (used by the UI and by verification tooling). */
export function qrSvg(text: string, size = 220): string {
  const matrix = qrMatrix(text);
  let modules = '';
  for (let row = 0; row < matrix.size; row += 1) {
    for (let col = 0; col < matrix.size; col += 1) {
      if (matrix.dark(row, col)) {
        modules += `<rect x="${col}" y="${row}" width="1" height="1"/>`;
      }
    }
  }
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" ` +
    `viewBox="0 0 ${matrix.size} ${matrix.size}" shape-rendering="crispEdges">` +
    `<rect width="${matrix.size}" height="${matrix.size}" fill="#fff"/>` +
    `<g fill="#080a0f">${modules}</g></svg>`
  );
}
