export interface CaptionGeometry {
  x: number;
  y: number;
  width: number;
  height: number;
}

export const MIN_WIDTH = 320;
export const MIN_HEIGHT = 80;

/**
 * Keeps a saved caption-window geometry usable: never smaller than the minimum, and never
 * fully off-screen (a display change or unplugged monitor must not hide the captions).
 */
export function clampGeometry(
  geometry: Partial<CaptionGeometry>,
  screen: { width: number; height: number },
): CaptionGeometry {
  const width = clamp(Math.round(geometry.width ?? 460), MIN_WIDTH, Math.max(MIN_WIDTH, screen.width));
  const height = clamp(Math.round(geometry.height ?? 96), MIN_HEIGHT, Math.max(MIN_HEIGHT, screen.height));
  // Allow the window to hang off the right/bottom edge, but keep a grabbable strip on screen.
  const x = clamp(Math.round(geometry.x ?? Math.round((screen.width - width) / 2)), 0, Math.max(0, screen.width - 80));
  const y = clamp(Math.round(geometry.y ?? Math.round(screen.height - height - 80)), 0, Math.max(0, screen.height - 40));
  return { x, y, width, height };
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), max);
}
