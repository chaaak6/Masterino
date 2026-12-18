import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

const resource = (name: string) =>
  readFileSync(new URL('../../../../../resources/' + name, import.meta.url));

function checkPng(data: Buffer, size: number) {
  expect(data.toString('ascii', 1, 4)).toBe('PNG');
  expect(data.readUInt32BE(16)).toBe(size);
  expect(data.readUInt32BE(20)).toBe(size);
  expect(data[25]).toBe(6); // RGBA
}

describe.each(['tray', 'trayTest'])('%s assets', (prefix) => {
  it('ships both macOS template densities', () => {
    checkPng(resource(prefix + 'Template.png'), 18);
    checkPng(resource(prefix + 'Template@2x.png'), 36);
  });

  it('contains complete PNG frames for Windows display scales', () => {
    const ico = resource(prefix + '.ico');
    const sizes = [16, 20, 24, 28, 32, 40, 48, 64, 256];
    expect(ico.readUInt16LE(2)).toBe(1);
    expect(ico.readUInt16LE(4)).toBe(sizes.length);
    for (const [index, size] of sizes.entries()) {
      const entry = 6 + index * 16;
      expect(ico[entry] || 256).toBe(size);
      expect(ico[entry + 1] || 256).toBe(size);
      const length = ico.readUInt32LE(entry + 8);
      const offset = ico.readUInt32LE(entry + 12);
      const frame = ico.subarray(offset, offset + length);
      expect(frame.byteLength).toBe(length);
      checkPng(frame, size);
      if (prefix === 'tray' && size === 32) expect(frame).toEqual(resource('tray.png'));
    }
  });
});
