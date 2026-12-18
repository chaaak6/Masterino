import { describe, expect, it } from 'vitest';

import { quickChatBounds } from '../quickChat';

describe('quick chat positioning', () => {
  it('centers below the menu icon on a second display', () => {
    const area = { height: 900, width: 1450, x: -1450, y: -100 };
    expect(quickChatBounds(area, { x: -600, y: -133, width: 32, height: 33 })).toEqual({
      height: 520,
      width: 512,
      x: -840,
      y: -92,
    });
  });
  it('fits the available work area at either edge', () => {
    const area = { height: 410, width: 900, x: 100, y: 40 };
    for (const [x, expected] of [
      [100, 108],
      [990, 480],
    ]) {
      expect(quickChatBounds(area, { x, y: 0, width: 10, height: 40 })).toEqual({
        height: 394,
        width: 512,
        x: expected,
        y: 48,
      });
    }
  });
});
