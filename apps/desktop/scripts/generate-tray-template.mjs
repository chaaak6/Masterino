#!/usr/bin/env node
// Draw the lion at menu-bar scale. Render each density directly from the paths
// so macOS can tint a clean alpha mask without resampling the full app icon.
import { fileURLToPath } from 'node:url';

import sharp from 'sharp';

const resources = new URL('../resources/', import.meta.url);

function lion(size, test) {
  const face = `
    <path fill-rule="evenodd" d="
      M3.2 7.4 C.1 4.6 3.6 .6 6.4 3.2 Q9 2.2 11.6 3.2
      C14.4 .6 17.9 4.6 14.8 7.4
      Q17 10.3 15.1 12.6 Q13.8 14.2 11.9 14.1
      Q9 17.1 6.1 14.1 Q4.2 14.2 2.9 12.6 Q1 10.3 3.2 7.4 Z
      M4.7 8.4 Q3.9 5.6 6.6 5.4 Q9 6.6 11.4 5.4
      Q14.1 5.6 13.3 8.4 C16.1 11.3 12.2 14.4 9 12
      C5.8 14.4 1.9 11.3 4.7 8.4 Z"/>
    <rect x="6" y="7.5" width="1.65" height="3.2" rx=".825"/>
    <rect x="10.35" y="7.5" width="1.65" height="3.2" rx=".825"/>
    <path d="M7.8 11 Q9 10.4 10.2 11 L9 12.4 Z"/> `;

  // The development badge has a transparent moat, including on dark menu bars.
  return Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 18 18">
    <mask id="badge"><rect width="18" height="18" fill="white"/><circle cx="14.5" cy="14" r="3.25"/></mask>
    ${test ? `<g mask="url(#badge)">${face}</g><circle cx="14.5" cy="14" r="2"/>` : face}
  </svg>`);
}

for (const test of [false, true]) {
  for (const scale of [1, 2]) {
    const name = `tray${test ? 'Test' : ''}Template${scale === 2 ? '@2x' : ''}.png`;
    await sharp(lion(18 * scale, test))
      .png()
      .toFile(fileURLToPath(new URL(name, resources)));
  }
}
