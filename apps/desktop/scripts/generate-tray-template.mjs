#!/usr/bin/env node
// Run with node apps/desktop/scripts/generate-tray-template.mjs.
// Optical-size tracing of public/brand/masterlion/logo-static.svg. Keep the
// helmet, inset ears, rounded diamond, brows and eyes on the same 36-unit grid.
import { writeFile } from 'node:fs/promises';

import sharp from 'sharp';

const windowsSizes = [16, 20, 24, 28, 32, 40, 48, 64, 256];
const resources = new URL('../resources/', import.meta.url);
const helmet = 'M1 18C1 8.4 8.7 2 18 2S35 8.4 35 18C35 27.5 27.5 34 18 34S1 27.5 1 18Z';
const ears =
  'M11.3 15.6C8.2 12.3 9.2 10.5 12.8 9Q16 7.9 17.4 11.9 M21.6 11.8Q23.4 7.3 27.1 9.7Q31.5 12.1 27.4 15.8';
const face =
  'M8 21Q8 18.9 11.6 15.5Q16 11.4 19.5 11.4Q23.6 11.4 27.6 15.6Q31 19 31 21C31 24.8 23.6 29 19.5 29S8 24.8 8 21Z';
const brows = 'M15.5 16.35L17.9 18 M24.3 16.35L21.9 18';
const smile = 'M15 24Q19.6 25.5 24 24';
const eyes =
  '<rect x="16" y="19" width="2.7" height="5" rx="1.35"/><rect x="21" y="19" width="2.7" height="5" rx="1.35"/>';

function artwork(size, template, test) {
  const badge = test ? '<circle cx="31" cy="29.5" r="6.3"/>' : '';
  const small = size < 24;
  const ink = template ? 'black' : '#233c43';
  const ivory = template ? 'white' : '#fffcf5';
  const seam = small
    ? ''
    : `<path d="M12 4.5C2 11 2 24 12 31.4" fill="none" stroke="${ink}" stroke-width="${template ? 1.4 : 1}"/>`;
  const eyePair = small
    ? '<rect x="15.85" y="18" width="3.6" height="6.1" rx="1.65"/><rect x="21.4" y="18" width="3.6" height="6.1" rx="1.65"/>'
    : eyes;
  const visor = template
    ? ''
    : `
    <path d="M2 22.2Q19 25.8 34 22.2C32.8 28.5 26.5 33.3 18 33.3S3.6 28.7 2 22.2" fill="#84e8f0" fill-opacity=".55"/>
    <path d="${smile}" fill="none" stroke="#cc9b10" stroke-width="1.2"/>`;
  const details = `
    <path d="${ears}" fill="${ivory}" stroke="${ink}" stroke-width="${small ? 1.85 : 1.35}"/>
    <path d="${face}" fill="${ivory}" stroke="${ink}" stroke-width="${small ? 1.85 : 1.5}"/>
    ${visor}
    <path d="${brows}" fill="none" stroke="${template ? 'black' : '#cc9b10'}" stroke-width="${small ? 2.15 : 1.75}"/>
    <g fill="${template ? 'black' : '#007553'}">${eyePair}</g>`;
  const border = template ? '' : `stroke="${ink}" stroke-width="${small ? 2.25 : 1.4}"`;
  const mark = `<path d="${helmet}" fill="${ivory}" ${border}/>${seam}${details}`;
  // macOS tints a black alpha mask. The test badge has a transparent gap on both platforms.
  return Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 36 36" stroke-linecap="round" stroke-linejoin="round">
      <mask id="mask">${template ? mark : '<rect width="36" height="36" fill="white"/>'}${badge}</mask>
      <g mask="url(#mask)">${template ? '<rect width="36" height="36"/>' : mark}</g>
      ${test ? `<circle cx="31" cy="29.5" r="4" fill="${template ? 'black' : '#007553'}"/>` : ''}
    </svg>`);
}

async function render(size, template, test) {
  return sharp(artwork(size, template, test))
    .png()
    .toBuffer();
}

// An ICO directory followed by lossless PNG frames for Windows display scales.
function ico(frames) {
  const directory = Buffer.alloc(6 + frames.length * 16);
  directory.writeUInt16LE(1, 2);
  directory.writeUInt16LE(frames.length, 4);
  let offset = directory.length;
  for (const [i, frame] of frames.entries()) {
    const entry = 6 + i * 16;
    const size = windowsSizes[i];
    // In an ICO directory a zero dimension encodes 256 pixels.
    directory[entry] = directory[entry + 1] = size % 256;
    directory.writeUInt16LE(1, entry + 4);
    directory.writeUInt16LE(32, entry + 6);
    directory.writeUInt32LE(frame.length, entry + 8);
    directory.writeUInt32LE(offset, entry + 12);
    offset += frame.length;
  }
  return Buffer.concat([directory, ...frames]);
}

for (const test of [false, true]) {
  const prefix = test ? 'trayTest' : 'tray';
  const save = (suffix, image) => writeFile(new URL(prefix + suffix, resources), image);
  await save('Template.png', await render(18, true, test));
  await save('Template@2x.png', await render(36, true, test));
  const frames = await Promise.all(windowsSizes.map((size) => render(size, false, test)));
  await save('.ico', ico(frames));
  if (!test) await save('.png', frames[windowsSizes.indexOf(32)]);
}
