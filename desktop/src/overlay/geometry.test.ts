import { describe, expect, it } from 'vitest';

import { clampGeometry, MIN_HEIGHT, MIN_WIDTH } from './geometry';

const screen = { width: 1920, height: 1080 };

describe('caption window geometry', () => {
  it('keeps a valid saved geometry', () => {
    expect(clampGeometry({ x: 300, y: 640, width: 460, height: 96 }, screen)).toEqual({
      x: 300,
      y: 640,
      width: 460,
      height: 96,
    });
  });

  it('enforces the minimum size', () => {
    const g = clampGeometry({ width: 10, height: 5 }, screen);
    expect(g.width).toBe(MIN_WIDTH);
    expect(g.height).toBe(MIN_HEIGHT);
  });

  it('pulls an off-screen window back into reach', () => {
    const g = clampGeometry({ x: -500, y: 5000, width: 460, height: 96 }, screen);
    expect(g.x).toBe(0);
    expect(g.y).toBeLessThanOrEqual(screen.height - 40);
  });

  it('centers by default', () => {
    const g = clampGeometry({}, screen);
    expect(g.width).toBe(460);
    expect(g.x).toBe(Math.round((screen.width - 460) / 2));
    expect(g.y).toBe(screen.height - 96 - 80);
  });

  it('never exceeds the screen size', () => {
    const g = clampGeometry({ width: 9999, height: 9999 }, { width: 800, height: 600 });
    expect(g.width).toBe(800);
    expect(g.height).toBe(600);
  });
});
