import fs from 'node:fs';
import { writeRgbaPng } from '../src/utils/png.mjs';

function renderIcon(size) {
  const rgba = new Uint8Array(size * size * 4);
  const cx = size / 2;
  const cy = size / 2;
  const rOuter = size * 0.40;
  const rInner = size * 0.13;
  const rDot = size * 0.085;

  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const idx = (y * size + x) * 4;
      // Deep navy-cyan gradient background
      let r = Math.round(12 + (y / size) * 14);
      let g = Math.round(20 + (y / size) * 28);
      let b = Math.round(42 + (x / size) * 46);

      const dx = x - cx;
      const dy = y - cy;
      const dist = Math.hypot(dx, dy);

      if (dist <= rOuter) {
        if (Math.abs(dy) < size * 0.032 || (dist <= rInner && dist >= rDot)) {
          // Dark band & center ring
          r = 20; g = 26; b = 38;
        } else if (dist < rDot) {
          // Glowing cyan Co-op link core
          r = 56; g = 215; b = 248;
        } else if (dy < 0) {
          // Top half: Boundless electric crimson-blue
          r = 37; g = 99; b = 235;
        } else {
          // Bottom half: Crisp silver-white
          r = 238; g = 244; b = 252;
        }
      }

      rgba[idx] = r;
      rgba[idx + 1] = g;
      rgba[idx + 2] = b;
      rgba[idx + 3] = 255;
    }
  }
  return rgba;
}

fs.mkdirSync('ios-app/Resources', { recursive: true });
writeRgbaPng('ios-app/Resources/AppIcon60x60@2x.png', 120, 120, renderIcon(120), false);
writeRgbaPng('ios-app/Resources/AppIcon60x60@3x.png', 180, 180, renderIcon(180), false);
console.log('Generated iOS AppIcon PNGs (120x120, 180x180).');
